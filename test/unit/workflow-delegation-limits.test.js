import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { normalizeWorkflowRunInput } from '../../src/iso/workflow-board.js';
import { deterministicPlan, recordedSpend, rootConvergenceLimits, skipsPlanning } from '../../src/node/workflow-delegation.js';
import { chatDelegationRefusal } from '../../src/node/proxy/chat-delegation-limits.js';
import { prepareDelegateTaskCall } from '../../src/node/proxy/chat-delegate-routing.js';
import { handleConsultationTool } from '../../src/node/proxy/consultation-tools.js';
import { previewPolicy, validatePolicyDocument } from '../../src/node/resource-policy/policy-editor.js';

const POLICY_LIMITS = {
  maxDepth: 6,
  maxChildren: 64,
  maxRuns: 128,
  maxRetries: 3,
  maxConsultations: 3,
  maxSpendUsd: null,
  skipPlanning: ['low'],
};

function withRouting(policy, run) {
  let previous = process.env.AGENT_POOL_MODEL_ROUTING;
  process.env.AGENT_POOL_MODEL_ROUTING = JSON.stringify(policy);
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.AGENT_POOL_MODEL_ROUTING;
    else process.env.AGENT_POOL_MODEL_ROUTING = previous;
  }
}

describe('delegation limits of the board', () => {
  it('caps each root dimension at the lower of the board and the policy', () => {
    assert.deepEqual(rootConvergenceLimits({ depth: 6, fanout: 64, runCount: 128 }, {
      ...POLICY_LIMITS,
      maxRuns: 20,
    }), {
      depth: 6,
      fanout: 64,
      runCount: 20,
    });
    assert.deepEqual(rootConvergenceLimits({ depth: 2 }, POLICY_LIMITS), {
      depth: 2,
      fanout: 64,
      runCount: 128,
    });
    assert.equal(rootConvergenceLimits({ depth: 0 }, POLICY_LIMITS).depth, 6, 'an invalid board value never lifts the cap');
  });

  it('counts recorded spend and the runs without a reported cost', () => {
    assert.deepEqual(recordedSpend([{ cost: 0.25 }, { cost: null }, { cost: 0.5 }]), {
      costUsd: 0.75,
      unknownRuns: 1,
    });
  });

  it('skips planning only for the complexity levels of the policy and plans from the task', () => {
    assert.equal(skipsPlanning({ complexity: 'low' }, POLICY_LIMITS), true);
    assert.equal(skipsPlanning({ complexity: 'normal' }, POLICY_LIMITS), false);
    assert.equal(skipsPlanning({ complexity: null }, POLICY_LIMITS), false);
    let plan = deterministicPlan({ title: 'Rename', body: 'Rename the flag.', complexity: 'low', acceptanceCriteria: ['Tests pass'] }, 5);
    assert.equal(plan.source, 'deterministic');
    assert.equal(plan.runId, null);
    assert.equal(plan.text, 'Rename\nRename the flag.\nAcceptance criteria:\n- Tests pass');
  });

  describe('on a board', () => {
    let tmpDir;
    let sg;
    let service;
    let board;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-delegation-limits-'));
      sg = new StateGraph({
        snapshotPath: path.join(tmpDir, 'state.json'),
        walPath: path.join(tmpDir, 'state.wal'),
        chatsDir: path.join(tmpDir, 'chats'),
      });
      let clock = 1_000;
      let idSeq = 0;
      service = createWorkflowBoardService({
        stateGraph: sg,
        now: () => clock++,
        makeId: prefix => `${prefix}-${++idSeq}`,
        projectRoot: tmpDir,
        defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
      });
      board = service.ensureBoard();
      service.createOrUpdateCard({
        id: 'root',
        title: 'Root',
        columnId: 'ready',
        projectId: 'site',
        owner: 'orchestrator',
        acceptanceCriteria: ['Done'],
        actor: 'test',
      });
      for (let [id, cost] of [['run-a', 0.4], ['run-b', 0.2]]) {
        sg.commit([{
          op: 'set',
          path: `workflowRuns/${id}`,
          value: normalizeWorkflowRunInput({ id, boardId: board.id, cardId: 'root', status: 'completed', taskIds: [`task-${id}`], cost }, { id, now: 1 }),
        }], 'test');
      }
    });

    afterEach(async () => {
      await sg.flushChatWrites();
      sg.flush();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('refuses admission under a root past the policy spend or run limit, and admits within it', () => {
      let card = service.getCard('root');
      let within = withRouting({}, () => service.perRootConvergenceAvailable(board, card));
      assert.equal(within.ok, true);
      let spent = withRouting({ delegation: { maxSpendUsd: 0.5 } }, () => service.perRootConvergenceAvailable(board, card));
      assert.equal(spent.ok, false);
      assert.deepEqual(spent.breaches.map(breach => breach.dimension), ['spendUsd']);
      assert.match(spent.reason, /API-equivalent estimate \$0\.6000 of \$0\.5/);
      let runs = withRouting({ delegation: { maxRuns: 2 } }, () => service.perRootConvergenceAvailable(board, card));
      assert.equal(runs.ok, false);
      assert.equal(runs.limits.runCount, 2);
      let project = withRouting({ projects: { site: { delegation: { maxRuns: 2 } } } }, () => service.perRootConvergenceAvailable(board, card));
      assert.equal(project.limits.runCount, 2, 'a project lowers the limit for its cards');
    });
  });
});

describe('delegation limits of chats', () => {
  let tmpDir;
  let sg;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-delegation-limits-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function chain(length) {
    let ids = [];
    let parentChatId = null;
    for (let index = 0; index < length; index += 1) {
      parentChatId = sg.createChat({ name: `level ${index}`, parentChatId }, 'test').id;
      ids.push(parentChatId);
    }
    return ids;
  }

  it('refuses a child below maxDepth, a parent at maxChildren and a delegation back up its own lineage', () => {
    let limits = {
      ...POLICY_LIMITS,
      maxDepth: 2,
      maxChildren: 2,
    };
    let [root, child, grandchild] = chain(3);
    assert.equal(chatDelegationRefusal(sg, { parentChatId: root, chatId: null }, limits), null);
    assert.equal(chatDelegationRefusal(sg, { parentChatId: grandchild, chatId: null }, limits).reason, 'delegation_depth');
    sg.createChat({ name: 'second', parentChatId: root }, 'test');
    assert.equal(chatDelegationRefusal(sg, { parentChatId: root, chatId: null }, limits).reason, 'delegation_children');
    assert.equal(chatDelegationRefusal(sg, { parentChatId: grandchild, chatId: root }, limits).reason, 'delegation_cycle');
    assert.equal(chatDelegationRefusal(sg, { parentChatId: child, chatId: child }, limits).reason, 'delegation_cycle');
    assert.equal(chatDelegationRefusal(sg, { parentChatId: root, chatId: grandchild }, limits), null, 'sending work down is no cycle');
  });

  it('does not count the chats the board runs for its cards', () => {
    let limits = {
      ...POLICY_LIMITS,
      maxChildren: 1,
    };
    let [root] = chain(1);
    let stageChat = sg.createChat({ name: 'Workflow: card', parentChatId: root }, 'test');
    sg.commit([{ op: 'set', path: 'workflowCards/card', value: { id: 'card', entityRefs: { chatId: stageChat.id } } }], 'test');
    assert.equal(chatDelegationRefusal(sg, { parentChatId: root, chatId: null }, limits), null);
  });

  it('refuses the delegation before any chat is created, with the limit on the refused route', async () => {
    let lineage = chain(7);
    let before = sg.listChats().length;
    let prepared = await withRouting({}, () => prepareDelegateTaskCall({}, 'delegate_task', {
      parent_chat_id: lineage.at(-1),
      prompt: 'One level too deep',
    }, { stateGraph: sg, source: 'test' }));
    assert.equal(sg.listChats().length, before);
    assert.equal(prepared.args.route.refused, true);
    assert.equal(prepared.args.route.kind, 'delegation_limit');
    assert.equal(prepared.args.route.reason, 'delegation_depth');
    assert.equal(prepared.createdChat, null);
  });
});

describe('consultation through the Portal', () => {
  function poolStub(calls) {
    return {
      requestFromChild: async (server, method, payload, timeoutMs) => {
        calls.push({ server, method, payload, timeoutMs });
        return { content: [{ type: 'text', text: 'Verdict: AGREE' }] };
      },
    };
  }

  it('asks the peer as a child of the verified run and returns the verdict to it', async () => {
    let calls = [];
    let result = await handleConsultationTool(poolStub(calls), 'request_consultation', {
      context: 'A queue',
      proposal: 'Use one lock',
      projectId: 'site',
    }, {
      source: 'mcp-http',
      context: { verifiedTaskId: 'task-1' },
      resolve: request => ({ stage: request.stage, projectId: request.projectId, limits: { softSeconds: 300, hardSeconds: 600 } }),
    });
    assert.equal(result.content[0].text, 'Verdict: AGREE');
    let [call] = calls;
    assert.equal(call.payload.name, 'consult_peer');
    assert.equal(call.payload.arguments.parent_task_id, 'task-1');
    assert.equal(call.payload.arguments.project_id, 'site');
    assert.equal(call.payload.arguments.wait, true);
    assert.equal(call.payload.arguments.route.stage, 'consult');
    assert.equal(call.timeoutMs, 3_090_000, 'the answer is awaited within the run ceiling (hard limit times the multiplier, 2 by default), its margin and a wait for capacity');
  });

  it('refuses a hub caller without a verified run and a refused consult route', async () => {
    let calls = [];
    let anonymous = await handleConsultationTool(poolStub(calls), 'request_consultation', {
      context: 'c',
      proposal: 'p',
    }, { source: 'mcp-http', context: {} });
    assert.equal(anonymous.isError, true);
    assert.equal(anonymous.structuredContent.reason, 'no_initiator');
    let refused = await handleConsultationTool(poolStub(calls), 'request_consultation', {
      context: 'c',
      proposal: 'p',
    }, {
      source: 'mcp',
      resolve: () => ({ refused: true, message: 'No agent provider is enabled on this installation.' }),
    });
    assert.equal(refused.isError, true);
    assert.equal(calls.length, 0);
  });

  it('forwards the requested mode, resources and review inputs to the peer, which resolves and enforces them', async () => {
    let calls = [];
    await handleConsultationTool(poolStub(calls), 'request_consultation', {
      context: 'c',
      proposal: 'p',
      mode: 'review',
      resources: [
        'projectFiles',
        'git',
      ],
      acceptance: 'criterion one',
      artifacts: 'src/a.js at abc123',
    }, {
      source: 'mcp-http',
      context: { verifiedTaskId: 'task-1' },
      resolve: request => ({ stage: request.stage, limits: { softSeconds: 300, hardSeconds: 600 } }),
    });
    let args = calls[0].payload.arguments;
    assert.equal(args.mode, 'review');
    assert.deepEqual(args.resources, [
      'projectFiles',
      'git',
    ]);
    assert.equal(args.acceptance, 'criterion one');
    assert.equal(args.artifacts, 'src/a.js at abc123');
  });
});

describe('consultation modes in the resource editor', () => {
  it('previews the mode and allowed resources an initiator gets, and validates the fields', () => {
    let preview = previewPolicy({ projectId: 'site', role: 'auditor' }, {
      modelRouting: {
        consultations: {
          mode: 'investigative',
          resources: [
            'projectFiles',
            'git',
            'projectGraph',
          ],
          roles: { auditor: { mode: 'review' } },
        },
        projects: {
          site: {
            consultations: {
              resources: ['git'],
              stages: { execute: { modes: ['advisory'] } },
            },
          },
        },
      },
    });
    let rows = Object.fromEntries(preview.rows.map(row => [row.stage, row.consultation]));
    assert.equal(rows.audit.mode, 'review');
    assert.equal(rows.audit.sources.mode, 'role');
    assert.deepEqual(rows.audit.resources, ['git']);
    assert.equal(rows.audit.sources.resources, 'project');
    assert.equal(rows.execute.mode, 'advisory');
    assert.deepEqual(rows.execute.modes, ['advisory']);
    let errors = validatePolicyDocument({
      modelRouting: {
        consultations: { mode: 'execute', resources: ['shell'] },
        projects: { site: { consultations: { stages: { audit: { modes: 'review' } } } } },
      },
    });
    assert.ok(errors.includes('modelRouting.consultations.mode: must be one of advisory, investigative, review'));
    assert.ok(errors.some(error => error.startsWith('modelRouting.consultations.resources:')));
    assert.ok(errors.some(error => error.startsWith('modelRouting.projects.site.consultations.stages.audit.modes:')));
  });
});

describe('delegation limits in the resource editor', () => {
  it('previews every bound with its enforcement and validates the limits', () => {
    let preview = previewPolicy({ projectId: 'site' }, {
      modelRouting: {
        delegation: { maxSpendUsd: 5 },
        projects: { site: { delegation: { maxDepth: 3 } } },
      },
    });
    let rows = Object.fromEntries(preview.delegation.map(row => [row.key, row]));
    assert.equal(rows['delegation.maxDepth'].value, 3);
    assert.equal(rows['delegation.maxDepth'].source, 'project');
    assert.equal(rows['delegation.maxSpendUsd'].value, 5);
    assert.equal(rows['delegation.maxSpendUsd'].enforcement, 'launch_only');
    assert.equal(rows['run.usage'].enforcement, 'measured');
    assert.equal(rows['nativeSubagents.maxPerRun'].enforcement, 'enforced');
    let errors = validatePolicyDocument({
      modelRouting: {
        delegation: { maxDepth: 0, maxSpendUsd: -1, skipPlanning: 'low' },
      },
    });
    assert.ok(errors.some(error => error.includes('delegation.maxDepth')));
    assert.ok(errors.some(error => error.includes('delegation.maxSpendUsd')));
    assert.ok(errors.some(error => error.includes('delegation.skipPlanning')));
  });
});
