import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createGroup } from '../../packages/agent-pool-mcp/src/tools/groups.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { normalizeWorkflowRunInput } from '../../src/iso/workflow-board.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { handleWorkflowBoardTool } from '../../src/node/proxy/workflow-board-tools.js';
import { orchestratorTurnBlock } from '../../src/node/project-orchestrators.js';
import { humanPrincipal } from '../../src/node/server/principal.js';

function makeLedgerProxy(delegations = []) {
  let taskSeq = 0;
  return {
    requestFromChild: async (server, _method, payload) => {
      if (server === 'project-graph') {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, skeleton: {}, files: [] }) }] };
      }
      if (server !== 'agent-pool' || payload?.name === 'release_slot') {
        return { content: [{ type: 'text', text: 'ok' }] };
      }
      if (payload?.name === 'delegate_task') delegations.push(payload.arguments);
      taskSeq += 1;
      return { content: [{ type: 'text', text: `Started task ${String(taskSeq).padStart(8, '0')}-0000-4000-8000-000000000000` }] };
    },
    chatWsServer: { taskChatMap: new Map() },
  };
}

describe('stage role admission', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-role-admission-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    now = 1000;
    idSeq = 0;
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeService(delegations = []) {
    let service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: makeLedgerProxy(delegations),
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
    service.updateWorkflowBoard({
      patch: { automation: { globalParallelLimit: 999 } },
      actor: 'test',
      reason: 'test: ledger is the capacity authority',
    });
    service.updateWorkflowColumn({
      columnId: 'in-progress',
      patch: { automation: { parallelLimit: 999 } },
      actor: 'test',
      reason: 'test: ledger is the capacity authority',
    });
    return service;
  }

  function makeExecuteCard(service, title, roleChoice = null) {
    let card = service.createOrUpdateCard({
      title,
      body: 'Execute stage work item.',
      columnId: 'in-progress',
      projectId: `project-${title}`,
      domain: 'backend',
      owner: 'backend-engineer',
      assignedAgent: 'backend-engineer',
      resourceGroup: 'impl',
      acceptanceCriteria: ['Admitted by the scheduler'],
      actor: 'test',
    }).card;
    if (roleChoice) {
      service.updateWorkItem({ cardId: card.id, patch: { metadata: { roleChoice } } }, {});
    }
    return card.id;
  }

  function queueEntriesFor(cardId) {
    return Object.values(sg.get('workflowQueueEntries') || {}).filter(entry => entry.cardId === cardId);
  }

  it('refuses an orchestrator choice outside the stage pool: the card gets a named rework failure and later entries still admit', async () => {
    let service = makeService();
    let board = service.ensureBoard();
    let refusedId = makeExecuteCard(service, 'out-of-pool', { execute: { agent: 'qa-engineer', reason: 'test-only change' } });
    let laterId = makeExecuteCard(service, 'later');
    service.enqueueWorkItem(board, service.getCard(refusedId), {});
    service.enqueueWorkItem(board, service.getCard(laterId), {});

    let drain = await service.drainWorkflowQueue(board.id, {});

    let refused = service.getCard(refusedId);
    assert.equal(refused.lifecycle, 'idle');
    assert.equal(refused.metadata.escalation.lastEscalation.kind, 'rework');
    assert.match(refused.metadata.escalation.lastEscalation.detail, /role_not_in_pool/);
    assert.deepEqual(queueEntriesFor(refusedId), []);
    let failure = drain.skipped.find(item => item.cardId === refusedId);
    assert.equal(failure.failed, true);
    assert.equal(failure.reason, 'role_not_in_pool');
    assert.equal(service.getCard(laterId).lifecycle, 'running');
  });

  it('the orchestrator executor choice wins over the assigned agent and the run records orchestrator as its source', async () => {
    let service = makeService();
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'chosen', { execute: { agent: 'ui-engineer', reason: 'CSS-only change' } });
    service.enqueueWorkItem(board, service.getCard(cardId), {});

    let drain = await service.drainWorkflowQueue(board.id, {});

    let admitted = drain.admitted.find(item => item.cardId === cardId);
    assert.equal(admitted.agent, 'ui-engineer');
    assert.equal(admitted.result.run.roleRouting.source, 'orchestrator');
    assert.equal(admitted.result.run.roleRouting.agent, 'ui-engineer');
  });

  it('allows only a reasoned execute choice within the card group and delivers it to the pool', async () => {
    let requests = [];
    let service = makeService(requests);
    let cardId = makeExecuteCard(service, 'model-choice', { execute: { agent: 'ui-engineer', reason: 'Layout' } });
    let profile = { provider: 'codex', model: 'fixture', reasoningEffort: 'low' };
    let base = { ...profile, model: 'other' };
    createGroup(tmpDir, {
      name: 'impl',
      roles: { execute: base, 'in-progress': { profiles: [profile] } },
    });
    let choose = execute => service.updateWorkItem({ cardId, patch: { metadata: { modelChoice: { execute } } } }, {});
    let choice = { ...profile, reason: 'Small layout change' };
    assert.throws(() => choose(profile), /reason/);
    assert.throws(() => choose({ ...base, reason: 'Wrong column' }), /group/);
    assert.throws(() => choose({ ...choice, reasoningEffort: 'high' }), /group/);
    assert.throws(() => choose({ ...choice, model: 'outside' }), /group/);
    choose(choice);
    let card = service.getCard(cardId);
    assert.equal(card.metadata.roleChoice.execute.agent, 'ui-engineer');
    let board = service.ensureBoard();
    service.enqueueWorkItem(board, card, {});
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(requests[0].resource_group_role, 'in-progress');
    assert.deepEqual(requests[0].resource_group_choice, choice);
  });

  it('a role choice patch keeps the card escalation, skill selections and subscription', () => {
    let service = makeService();
    let cardId = makeExecuteCard(service, 'keeps-metadata');
    let escalation = { lastEscalation: { kind: 'rework', detail: 'Audit finding: the empty state is missing.' } };
    let skillSelections = { selected: ['code-style'] };
    let subscription = { kind: 'orchestrator-return' };
    sg.merge(`workflowCards/${cardId}`, {
      metadata: { ...service.getCard(cardId).metadata, escalation, skillSelections, subscription },
    });

    service.updateWorkItem({
      cardId,
      patch: { metadata: { roleChoice: { execute: { agent: 'ui-engineer', reason: 'CSS-only change' } } } },
    }, {});

    let metadata = service.getCard(cardId).metadata;
    assert.deepEqual(metadata.escalation, escalation);
    assert.deepEqual(metadata.skillSelections, skillSelections);
    assert.deepEqual(metadata.subscription, subscription);
    assert.equal(metadata.roleChoice.execute.agent, 'ui-engineer');
  });

  it('a rework resumes the previous executor session and sends a delta brief with the rework trigger', async () => {
    let delegations = [];
    let service = makeService(delegations);
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'reworked');
    service.enqueueWorkItem(board, service.getCard(cardId), {});
    let first = await service.drainWorkflowQueue(board.id, {});
    let firstRunId = first.admitted.find(item => item.cardId === cardId).result.run.id;
    let chatId = service.getCard(cardId).entityRefs.chatId;
    sg.updateChatSession(chatId, 'session-first');
    let auditChat = sg.createChat({ name: 'audit' }, 'test');
    sg.appendChatMessage(auditChat.id, {
      role: 'agent',
      taskId: 'audit-task',
      text: 'Audit finding: the empty state is missing.\nCOMPLETION_PROOF: FAIL',
    });
    sg.commit([{
      op: 'set',
      path: 'workflowRuns/run-audit',
      value: normalizeWorkflowRunInput({
        id: 'run-audit',
        boardId: board.id,
        cardId,
        status: 'completed',
        taskIds: ['audit-task'],
        chatId: auditChat.id,
        startedAt: 5000,
        roleRouting: { stage: 'audit', agent: 'code-reviewer', source: 'fallback', reason: 'test' },
      }, { id: 'run-audit', now: 5000 }),
    }], 'test');
    sg.merge(`workflowRuns/${firstRunId}`, { status: 'completed' });
    let returned = service.getCard(cardId);
    sg.merge(`workflowCards/${cardId}`, {
      lifecycle: 'idle',
      metadata: {
        ...returned.metadata,
        escalation: { lastEscalation: { kind: 'rework', detail: 'Admission of card reworked.' } },
      },
    });
    assert.equal(delegations[0].session_id, undefined);

    service.enqueueWorkItem(board, service.getCard(cardId), {});
    await service.drainWorkflowQueue(board.id, {});

    let rework = delegations[1];
    assert.equal(rework.session_id, 'session-first');
    assert.deepEqual(sg.get(`runPreparations/${chatId}`).triggers, ['rework']);
    assert.match(rework.prompt, /Audit finding: the empty state is missing\./);
    assert.doesNotMatch(rework.prompt, /Execute stage work item\./);
  });

  it('an orchestrator update_item with the role choice under patch.metadata is stored and routes the next stage', async () => {
    let service = makeService();
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'tool-shaped');

    let result = await handleWorkflowBoardTool({}, 'workflow_board', {
      action: 'update_item',
      boardId: board.id,
      cardId,
      patch: { metadata: { roleChoice: { execute: { agent: 'ui-engineer', reason: 'CSS-only change' } } } },
    }, 'orchestrator', { workflowService: service });

    assert.equal(JSON.parse(result.content[0].text).ok, true);
    assert.equal(service.getCard(cardId).metadata.roleChoice.execute.agent, 'ui-engineer');
    service.enqueueWorkItem(board, service.getCard(cardId), {});
    let drain = await service.drainWorkflowQueue(board.id, {});
    let admitted = drain.admitted.find(item => item.cardId === cardId);
    assert.equal(admitted.agent, 'ui-engineer');
    assert.equal(admitted.result.run.roleRouting.source, 'orchestrator');
  });

  it('an update_item that puts the role choice at the top level is refused with the patch path and stores nothing', async () => {
    let service = makeService();
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'top-level-metadata');

    let result = await handleWorkflowBoardTool({}, 'workflow_board', {
      action: 'update_item',
      boardId: board.id,
      cardId,
      metadata: { roleChoice: { execute: { agent: 'ui-engineer', reason: 'CSS-only change' } } },
    }, 'orchestrator', { workflowService: service });

    let payload = JSON.parse(result.content[0].text);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /patch\.metadata\.roleChoice/);
    assert.equal(service.getCard(cardId).metadata.roleChoice, undefined);
  });

  it('the orchestrator turn tells the orchestrator the role choice shape the board stores', () => {
    let block = orchestratorTurnBlock({ projectId: 'project-x', cwd: '/tmp/project-x' });

    assert.match(block, /`workflow_board` `update_item` with `patch: \{ metadata: \{ roleChoice: \{ execute: \{ agent, reason \}, audit: \{ agent, reason \} \} \} \}`/);
    assert.doesNotMatch(block, /update_item` with `metadata:/);
  });
});
