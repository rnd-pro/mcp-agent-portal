// Recording improvement proposals from running turns: only a verified MAIN or project orchestrator turn may do it,
// only while the owner's trial switch is on, and no call starts, wakes or queues a run.
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { withProposalActions } from '../../src/node/improvement-proposals/proposal-tool.js';
import { prepareOrchestratorTurn } from '../../src/node/orchestration/turn-context.js';
import { browserPath } from '../../src/node/proxy/browser-state.js';
import { handlePortalOrchestratorTool } from '../../src/node/proxy/portal-orchestrator-tools.js';
import { WORKFLOW_BOARD_TOOLS } from '../../src/node/proxy/workflow-board-tools.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { proposalLists } from '../../web/panels/WorkflowBoard/improvement-proposals-view-model.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';

let owner = { principal: humanPrincipal({ label: 'local-human' }) };
let content = (values = {}) => ({
  kind: 'problem',
  finding: 'The export job drops the last row.',
  proposedChange: 'Flush the writer before closing the file.',
  expectedBenefit: 'Complete exports.',
  acceptanceCriteria: ['An export of 100 rows has 100 rows.'],
  evidence: [{ type: 'commit', ref: 'abcdef1' }],
  ...values,
});

describe('recording improvement proposals from running turns', () => {
  let configDir;
  let configPath;
  let previousConfigPath;
  let harness;
  let callers;

  let trial = recording => fs.writeFileSync(configPath, JSON.stringify({
    agentPortal: recording ? { improvementProposals: { recording } } : {},
  }));
  let items = () => harness.service.improvementProposals.list(owner).items;
  let counters = () => harness.service.improvementProposals.list(owner).counters;
  let started = () => ({
    delegations: harness.pool.calls.length,
    runs: Object.keys(harness.sg.get('workflowRuns') ?? {}),
    tasks: Object.keys(harness.sg.get('tasks') ?? {}),
    queue: Object.keys(harness.sg.get('workflowQueueEntries') ?? {}),
    inboxes: harness.sg.get('orchestratorInboxes') ?? {},
  });

  // The call as the hub makes it: the verified binding comes beside the arguments.
  async function call(caller, action, proposal, extra = {}) {
    let result = await handlePortalOrchestratorTool({
      ...harness.pool.proxy,
      workflowBoardService: harness.service,
    }, 'workflow_board', {
      action,
      proposal,
      ...extra,
    }, 'mcp-http', {
      stateGraph: harness.sg,
      context: caller,
    });
    return JSON.parse(result.content[0].text);
  }

  function runningTurn(taskId, slug, chat) {
    harness.sg.commit([{ op: 'set', path: `tasks/${taskId}`, value: { status: 'running', chatId: chat, agentSlug: slug } }], 'test');
    return {
      verifiedSlug: slug,
      verifiedTaskId: taskId,
    };
  }

  before(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proposal-trial-'));
    configPath = path.join(configDir, 'agent-portal.json');
    previousConfigPath = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_CONFIG_PATH = configPath;
  });

  after(() => {
    if (previousConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = previousConfigPath;
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    trial(true);
    harness = createBoardHarness();
    let { sg, service, dir } = harness;
    for (let id of ['shop', 'docs']) {
      let cwd = path.join(dir, id);
      fs.mkdirSync(cwd);
      sg.commit([{ op: 'set', path: `projects/${id}`, value: { name: id, path: cwd } }], 'test');
    }
    harness.readyCard('shop-work', { projectId: 'shop', cwd: path.join(dir, 'shop') });
    await service.orchestrateWorkItem({ cardId: 'shop-work', force: true });
    let run = harness.runOf('shop-work');
    callers = {
      // The turn the board started itself, with the task record the board wrote.
      shop: {
        verifiedSlug: 'orchestrator',
        verifiedTaskId: run.taskIds[0],
      },
      main: runningTurn('main-task', 'orchestrator', service.orchestration.ensureMain().chatId),
    };
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  it('refuses every action and hides the tool and the prompt text while the trial is off', async () => {
    let recorded = await call(callers.shop, 'record_proposal', content());
    assert.equal(recorded.ok, true, recorded.message);
    trial(false);
    let turn = (agentSlug, chatId) => {
      let args = { prompt: 'Next.', agent_slug: agentSlug };
      prepareOrchestratorTurn({ stateGraph: harness.sg, orchestration: harness.service.orchestration, args, chatId });
      return args.system_prompt ?? '';
    };
    let shopChat = harness.sg.get(`tasks/${callers.shop.verifiedTaskId}`).chatId;
    let mainChat = harness.service.orchestration.main().chatId;
    for (let action of ['list_proposals', 'record_proposal', 'revise_proposal']) {
      for (let caller of Object.values(callers)) {
        let result = await call(caller, action, content({ finding: 'Another.' }));
        assert.equal(result.error, 'recording_off');
        assert.match(result.message, /switched off/);
      }
    }
    assert.equal(items().length, 1);
    assert.equal(withProposalActions(WORKFLOW_BOARD_TOOLS), WORKFLOW_BOARD_TOOLS);
    let off = [turn('orchestrator', shopChat), turn('orchestrator', mainChat)];
    assert.equal(off[0], '');
    assert.doesNotMatch(off[1], /proposal/i);

    // The owner decides either way.
    let decided = harness.service.improvementProposals.decide({ id: recorded.item.id, revision: 1, decision: 'defer' }, owner);
    assert.equal(decided.ok, true);

    trial(true);
    let on = [turn('orchestrator', shopChat), turn('orchestrator', mainChat)];
    assert.match(on[0], /^Improvement proposals \(trial\)/);
    assert.ok(on[1].startsWith(off[1]) && /reflection/.test(on[1]));
    assert.equal(turn('executor', shopChat), '');
    assert.ok(withProposalActions(WORKFLOW_BOARD_TOOLS)[0].inputSchema.properties.action.enum.includes('record_proposal'));
    assert.ok(!WORKFLOW_BOARD_TOOLS[0].inputSchema.properties.proposal);
  });

  it('lets a project orchestrator list, record and revise the items of its own project only', async () => {
    let own = await call(callers.shop, 'record_proposal', content());
    assert.equal(own.item.projectId, 'shop');
    let foreign = await call(callers.main, 'record_proposal', content({ projectId: 'docs' }));
    assert.equal(foreign.ok, true, foreign.message);
    assert.deepEqual((await call(callers.shop, 'list_proposals')).items.map(item => item.id), [own.item.id]);
    assert.equal((await call(callers.main, 'list_proposals')).items.length, 2);
    let before = items();
    let refused = [
      ['record_proposal', content({ projectId: 'docs', finding: 'Other.' })],
      ['record_proposal', content({ projectId: 'unknown', finding: 'Other.' })],
      ['record_proposal', { itemId: foreign.item.id, evidence: [{ type: 'commit', ref: 'abcdef2' }] }],
      ['revise_proposal', { itemId: foreign.item.id, revision: 1, proposedChange: 'Mine.' }],
      ['revise_proposal', { itemId: own.item.id, revision: 1, projectId: 'docs' }],
    ];
    for (let [action, proposal] of refused) {
      assert.equal((await call(callers.shop, action, proposal)).error, 'wrong_project', JSON.stringify(proposal));
    }
    assert.deepEqual(items(), before);
    let revised = await call(callers.shop, 'revise_proposal', { itemId: own.item.id, revision: 1, proposedChange: 'Close the file last.' });
    assert.equal(revised.item.revision, 2);
    assert.equal(items().find(item => item.id === own.item.id).history.at(-1).taskId, callers.shop.verifiedTaskId);
  });

  it('refuses other roles and unverified sessions, whatever their arguments or the chat say', async () => {
    let { sg, service } = harness;
    let mainChat = service.orchestration.main().chatId;
    let chatOf = (agent, parentChatId) => sg.createChat({ name: agent, agent, parentChatId, adapter: 'pool' }, 'test').id;
    let executor = runningTurn('executor-task', 'executor', chatOf('executor', mainChat));
    // An agent can name any chat's pending task through update_chat: that must not make it MAIN.
    await handlePortalOrchestratorTool(harness.pool.proxy, 'update_chat', {
      chatId: mainChat,
      pendingTaskId: 'helper-task',
    }, 'mcp-http', { stateGraph: sg });
    let refused = {
      executor,
      auditor: runningTurn('auditor-task', 'code-reviewer', chatOf('code-reviewer', mainChat)),
      consultant: runningTurn('consultant-task', 'consultant', mainChat),
      executorInMainChat: runningTurn('executor-main', 'executor', mainChat),
      helper: runningTurn('helper-task', 'orchestrator', chatOf('orchestrator', mainChat)),
    };
    let claims = { actor: 'MAIN', agent_slug: 'orchestrator', verifiedSlug: 'orchestrator', chatId: mainChat };
    for (let [name, caller] of Object.entries(refused)) {
      for (let action of ['list_proposals', 'record_proposal', 'revise_proposal']) {
        assert.equal((await call(caller, action, content({ projectId: 'shop' }), claims)).error, 'role_not_allowed', `${name} ${action}`);
      }
    }
    for (let caller of [{}, { verifiedSlug: 'orchestrator' }, { verifiedTaskId: 'main-task' }]) {
      assert.equal((await call(caller, 'record_proposal', content(), claims)).error, 'caller_unverified');
    }
    sg.merge('tasks/main-task', { completedAt: 5 }, 'test');
    assert.equal((await call(callers.main, 'record_proposal', content())).error, 'turn_ended');
    assert.deepEqual(items(), []);
  });

  it('gives agents no way to decide', async () => {
    let { item } = await call(callers.shop, 'record_proposal', content());
    for (let action of ['approve_proposal', 'decide_proposal', 'approve', 'reject_proposal']) {
      assert.match(JSON.stringify(await call(callers.main, action, { itemId: item.id, revision: 1 })), /Unknown workflow_board action/);
    }
    await call(callers.main, 'revise_proposal', { itemId: item.id, revision: 1, state: 'approved', tasks: [{}], finding: 'New text.' });
    let stored = items()[0];
    assert.deepEqual([stored.state, stored.tasks, stored.finding], ['open', [], 'New text.']);
  });

  it('starts, wakes and queues nothing, also in the next board passes', async () => {
    let before = started();
    let { item } = await call(callers.shop, 'record_proposal', content());
    await call(callers.main, 'record_proposal', { itemId: item.id, evidence: [{ type: 'commit', ref: 'abcdef2' }] });
    await call(callers.shop, 'revise_proposal', { itemId: item.id, revision: 1, expectedBenefit: 'No lost rows.' });
    await call(callers.shop, 'list_proposals');
    await call(callers.shop, 'record_proposal', content({ evidence: [] }));
    assert.deepEqual(started(), before);
    await harness.service.improvementProposals.reconcile();
    harness.service.orchestration.consolidatePending();
    assert.deepEqual(started(), before);
    assert.equal(counters().startedByAgentCalls, 0);
    assert.equal(counters().runsOfDiscussionCard, 0);
  });

  it('takes the reflection notes of a registered project as evidence from MAIN only', async () => {
    let evidence = [{ type: 'reflection', ref: 'shop' }];
    assert.equal((await call(callers.shop, 'record_proposal', content({ evidence }))).error, 'invalid_source');
    assert.equal((await call(callers.main, 'record_proposal', content({ projectId: 'shop', evidence: [{ type: 'reflection', ref: 'nowhere' }] }))).error, 'invalid_source');
    let result = await call(callers.main, 'record_proposal', content({ projectId: 'shop', evidence }));
    assert.equal(result.ok, true, result.message);
  });

  it('shows a finding that recurs after completion without reopening it', async () => {
    let proposals = harness.service.improvementProposals;
    let { item } = await call(callers.shop, 'record_proposal', content());
    let [approved] = (await proposals.approve({ items: [{ id: item.id, revision: 1 }] }, owner)).results;
    harness.sg.merge(`workflowCards/${approved.taskCardId}`, { columnId: 'done' }, 'test');
    assert.equal(items()[0].state, 'done');
    let shown = () => proposalLists(items(), { selection: new Map(), notices: new Map() }).current[0];
    assert.equal(shown().recurrenceText, '');
    let again = await call(callers.shop, 'record_proposal', content({ evidence: [{ type: 'commit', ref: 'abcdef3' }] }));
    assert.equal(again.item.state, 'done');
    assert.match(shown().recurrenceText, /after completion/);
    assert.equal(shown().canReopen, true);
  });

  it('counts what the trial needs', async () => {
    let first = (await call(callers.shop, 'record_proposal', content())).item;
    let second = (await call(callers.main, 'record_proposal', content({ projectId: 'docs' }))).item;
    await call(callers.shop, 'record_proposal', content({ evidence: [{ type: 'commit', ref: 'abcdef2' }] }));
    await call(callers.shop, 'record_proposal', content({ projectId: 'docs', finding: 'Other.' }));
    await call({}, 'record_proposal', content());
    let proposals = harness.service.improvementProposals;
    await proposals.approve({ items: [{ id: first.id, revision: 1 }] }, owner);
    proposals.decide({ id: second.id, revision: 1, decision: 'reject' }, owner);
    assert.deepEqual(counters(), {
      since: 0,
      recorded: 2,
      duplicatesMerged: 1,
      revised: 0,
      decisions: {
        approved: 1,
        deferred: 0,
        rejected: 1,
        reopened: 0,
      },
      tasksCreated: 1,
      agentCalls: 5,
      refusals: {
        wrong_project: 1,
        caller_unverified: 1,
      },
      startedByAgentCalls: 0,
      runsOfDiscussionCard: 0,
    });
    assert.equal(proposals.list(owner, { since: Date.now() + 1000 }).counters.agentCalls, 0);
    assert.equal(browserPath('improvementProposalCalls'), false);
  });
});
