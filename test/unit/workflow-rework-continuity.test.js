import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { normalizeWorkflowRunInput } from '../../src/iso/workflow-board.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';
import { workAnswerBlock } from '../../src/node/workflow-stage-roles.js';

const BOARD_ID = 'agent-workflow-default';
const ROUTED_MODEL = 'claude-haiku-5-5';

function makeTaskRouter(stateGraph) {
  return new TaskRouter({
    stateGraph,
    chatWsServer: { taskChatMap: new Map(), chatSubscriptions: new Map() },
    broadcastMonitor() {},
  });
}

function makeLedgerProxy(delegations = [], { failDelegate = null, runtimeTasks = null } = {}) {
  let taskSeq = 0;
  return {
    requestFromChild: async (server, _method, payload) => {
      if (server === 'project-graph') {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, skeleton: {}, files: [] }) }] };
      }
      if (server !== 'agent-pool' || payload?.name === 'release_slot') {
        return { content: [{ type: 'text', text: 'ok' }] };
      }
      if (payload?.name === 'list_tasks' && runtimeTasks) {
        return { content: [{ type: 'text', text: JSON.stringify({ tasks: runtimeTasks }) }] };
      }
      if (payload?.name === 'delegate_task') {
        delegations.push(payload.arguments);
        if (failDelegate) throw failDelegate;
      }
      taskSeq += 1;
      let taskId = `${String(taskSeq).padStart(8, '0')}-0000-4000-8000-000000000000`;
      let text = `Started task ${taskId}`;
      if (payload?.name !== 'delegate_task') return { content: [{ type: 'text', text }] };
      return { content: [{ type: 'text', text }], structuredContent: { routing: { model: ROUTED_MODEL } } };
    },
    chatWsServer: { taskChatMap: new Map() },
  };
}

describe('rework continuity, findings and timeout chat', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-rework-continuity-'));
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

  function makeService(proxyManager) {
    let service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager,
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

  function makeExecuteCard(service, title, extra = {}) {
    return service.createOrUpdateCard({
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
      ...extra,
    }).card.id;
  }

  function addAuditRun(cardId, { id, startedAt, report, verdict = 'FAIL' }) {
    let chat = sg.createChat({ name: `audit ${id}` }, 'test');
    let taskId = `${id}-task`;
    sg.appendChatMessage(chat.id, { role: 'agent', taskId, text: `${report}\nCOMPLETION_PROOF: ${verdict}` });
    let run = normalizeWorkflowRunInput({
      id,
      boardId: BOARD_ID,
      cardId,
      status: 'completed',
      taskIds: [taskId],
      chatId: chat.id,
      startedAt,
      roleRouting: { stage: 'audit', agent: 'code-reviewer', source: 'fallback', reason: 'test' },
    }, { id, now: startedAt });
    sg.commit([{ op: 'set', path: `workflowRuns/${id}`, value: run }], 'test');
  }

  async function runFirstExecute(service, cardId) {
    let board = service.ensureBoard();
    service.enqueueWorkItem(board, service.getCard(cardId), {});
    let drain = await service.drainWorkflowQueue(board.id, {});
    return drain.admitted.find(item => item.cardId === cardId).result.run.id;
  }

  function sendToRework(service, cardId, firstRunId, lastEscalation, status = 'completed') {
    sg.merge(`workflowRuns/${firstRunId}`, { status });
    let card = service.getCard(cardId);
    sg.merge(`workflowCards/${cardId}`, {
      lifecycle: 'idle',
      metadata: { ...card.metadata, escalation: { lastEscalation } },
    });
  }

  it('a compatible rework resumes the recorded session and its prompt carries the newest audit report', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'resume-report');
    let firstRunId = await runFirstExecute(service, cardId);
    let chatId = service.getCard(cardId).entityRefs.chatId;
    sg.updateChatSession(chatId, 'session-first');
    addAuditRun(cardId, { id: 'run-audit-1', startedAt: 5000, report: 'FAIL: the empty state is missing.' });
    sendToRework(service, cardId, firstRunId, { kind: 'rework', detail: 'Admission of card resume-report.' });

    service.enqueueWorkItem(board, service.getCard(cardId), {});
    await service.drainWorkflowQueue(board.id, {});

    let rework = delegations[1];
    assert.equal(rework.session_id, 'session-first');
    assert.match(rework.prompt, /FAIL: the empty state is missing\./);
    assert.doesNotMatch(rework.prompt, /Admission of card/);
    assert.doesNotMatch(rework.prompt, /Execute stage work item\./);
  });

  it('returns a complete research replacement after review, including evidence beyond the preview', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'research', {
      kind: 'research',
      approvalMode: 'plan',
      acceptanceCriteria: ['Explain cancellation', 'Count traffic', 'Verify the cache'],
    });
    let firstId = await runFirstExecute(service, cardId);
    let first = sg.get(`workflowRuns/${firstId}`);
    let chatId = service.getCard(cardId).entityRefs.chatId;
    sg.updateChatSession(chatId, 'research-session');
    sg.appendChatMessage(chatId, { role: 'agent', taskId: first.taskIds[0], text: 'Old research answer' });
    addAuditRun(cardId, { id: 'first-audit', startedAt: now++, report: 'Missing client version' });
    sendToRework(service, cardId, firstId, { kind: 'rework', detail: 'Revise' });

    let secondId = await runFirstExecute(service, cardId);
    let rework = delegations.at(-1);
    assert.equal(rework.session_id, 'research-session');
    for (let prompt of [rework.prompt, rework.fallback_prompt]) {
      assert.match(prompt, /self-contained replacement/);
      assert.match(prompt, /Missing client version/);
      for (let criterion of service.getCard(cardId).acceptanceCriteria) assert.ok(prompt.includes(criterion));
    }
    assert.doesNotMatch(rework.prompt, /Old research answer/);
    assert.match(rework.fallback_prompt, /Old research answer/);

    let second = sg.get(`workflowRuns/${secondId}`);
    let text = 'Cancellation and socket loss differ. ' + 'data '.repeat(850) + 'Traffic totals. Confirm client version.';
    sg.appendChatMessage(second.sessionChatId, { role: 'agent', taskId: second.taskIds[0], text });
    let task = { id: second.taskIds[0], status: 'completed', completedAt: now++ };
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, new Map([[task.id, task]]));
    assert.equal(sg.get(`workflowRuns/${secondId}`).status, 'completed');
    sg.merge(`workflowCards/${cardId}`, { assignedAgent: 'code-reviewer' });
    let tr = await service.requestWorkflowTransition({
      cardId, fromColumnId: 'in-progress', toColumnId: 'quality-audit', actor: 'human', reason: 'Review the revision',
    });
    assert.equal(tr.status, 'accepted');
    assert.equal(delegations.length, 3);
    let audit = delegations.at(-1);
    assert.equal(audit.stage, 'audit');
    assert.ok(audit.prompt.includes(text));
    assert.ok(audit.prompt.includes(secondId));
    assert.doesNotMatch(audit.prompt, /Old research answer|Missing client version/);
  });

  it('points a long preview at just the final answer in the original chat', () => {
    let chat = sg.createChat({ name: 'research' });
    let text = 'A'.repeat(16_000) + 'correction';
    sg.appendChatMessage(chat.id, { role: 'user', text: 'brief' });
    sg.appendChatMessage(chat.id, { role: 'agent', taskId: 'work', text });
    sg.appendChatMessage(chat.id, { role: 'agent', taskId: 'later', text: 'unrelated' });
    let block = workAnswerBlock('run', { text, chatId: chat.id, taskId: 'work', offset: 1 });
    assert.match(block, /Preview only/);
    let pointer = JSON.parse(block.match(/get_chat_messages (\{[^\n]+?\})/)[1]);
    let page = sg.getChatMessagePage(pointer.chatId, pointer);
    assert.deepEqual(page.messages.map(m => m.text), [text]);
    assert.doesNotMatch(block, /correction/);
  });

  it('the rework delta carries the findings of the newest audit run, not an earlier one', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'newest-audit');
    let firstRunId = await runFirstExecute(service, cardId);
    sg.updateChatSession(service.getCard(cardId).entityRefs.chatId, 'session-first');
    addAuditRun(cardId, { id: 'run-audit-1', startedAt: 5000, report: 'FAIL: audit one finding.' });
    addAuditRun(cardId, { id: 'run-audit-2', startedAt: 6000, report: 'FAIL: audit two finding, the copy is still wrong.' });
    sendToRework(service, cardId, firstRunId, { kind: 'rework', detail: 'audit one finding' });

    service.enqueueWorkItem(board, service.getCard(cardId), {});
    await service.drainWorkflowQueue(board.id, {});

    let rework = delegations[1];
    assert.match(rework.prompt, /audit two finding, the copy is still wrong\./);
    assert.doesNotMatch(rework.prompt, /audit one finding/);
  });

  it('a passing audit report is never the rework finding, and it supersedes an older FAIL', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'passing-report');
    let firstRunId = await runFirstExecute(service, cardId);
    sg.updateChatSession(service.getCard(cardId).entityRefs.chatId, 'session-first');
    addAuditRun(cardId, { id: 'run-audit-1', startedAt: 5000, report: 'FAIL: audit one finding.' });
    addAuditRun(cardId, { id: 'run-audit-2', startedAt: 6000, report: 'All criteria are met.', verdict: 'PASS' });
    sendToRework(service, cardId, firstRunId, { kind: 'rework', detail: 'Audit finding.' });

    service.enqueueWorkItem(board, service.getCard(cardId), {});
    await service.drainWorkflowQueue(board.id, {});

    let rework = delegations[1];
    assert.doesNotMatch(rework.prompt, /FAIL: audit one finding\./);
    assert.doesNotMatch(rework.prompt, /All criteria are met\./);
  });

  it('a rework resumes an executor that the delegate timeout marked as an error after its work finished', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'timed-out-finished');
    let firstRunId = await runFirstExecute(service, cardId);
    let first = sg.get(`workflowRuns/${firstRunId}`);
    sg.updateChatSession(first.sessionChatId, 'session-first');
    sg.appendChatMessage(first.sessionChatId, { role: 'agent', taskId: first.taskIds[0], text: 'Implemented the empty state.' });
    addAuditRun(cardId, { id: 'run-audit-1', startedAt: 5000, report: 'FAIL: the empty state is missing.' });
    sendToRework(service, cardId, firstRunId, { kind: 'rework', detail: 'Audit finding.' }, 'error');

    service.enqueueWorkItem(board, service.getCard(cardId), {});
    await service.drainWorkflowQueue(board.id, {});

    let rework = delegations[1];
    assert.equal(rework.session_id, 'session-first');
    assert.match(rework.prompt, /FAIL: the empty state is missing\./);
  });

  it('a rework resumes an executor the run limit stopped, and the delta says what remains', async () => {
    let delegations = [];
    let runtimeTasks = [];
    let service = makeService(makeLedgerProxy(delegations, { runtimeTasks }));
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'run-limit-stop', {
      acceptanceCriteria: ['Empty state is shown', 'Tests pass'],
    });
    let firstRunId = await runFirstExecute(service, cardId);
    let first = sg.get(`workflowRuns/${firstRunId}`);
    sg.updateChatSession(first.sessionChatId, 'session-stopped');
    runtimeTasks.push({
      id: first.taskIds[0],
      status: 'error',
      stopped: { reason: 'inactivity', limitSeconds: 1200, elapsedSeconds: 1500 },
    });
    sendToRework(service, cardId, firstRunId, { kind: 'rework', detail: 'Run limit.' }, 'error');

    service.enqueueWorkItem(board, service.getCard(cardId), {});
    let drain = await service.drainWorkflowQueue(board.id, {});

    let rework = delegations[1];
    assert.equal(rework.session_id, 'session-stopped');
    assert.match(rework.prompt, /Stopped: the previous run ended at its run limit \(no output for 1200 s\) before it finished\./);
    assert.match(rework.prompt, /Still to do, checked against the worktree:\n- Empty state is shown\n- Tests pass/);
    let reworkRun = drain.admitted.find(item => item.cardId === cardId).result.run;
    assert.deepEqual(sg.get(`workflowRuns/${reworkRun.id}`).sessionContinuity, {
      resume: true,
      reason: 'compatible',
    });
  });

  it('a follow-up execute resumes the session an interrupted run was launched with', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'interrupted-session');
    let firstRunId = await runFirstExecute(service, cardId);
    let first = sg.get(`workflowRuns/${firstRunId}`);
    let router = makeTaskRouter(sg);
    router.route({
      params: {
        taskId: first.taskIds[0],
        type: 'session',
        data: { sessionId: 'session-assigned', meta: { chatId: first.sessionChatId } },
      },
    });
    sendToRework(service, cardId, firstRunId, { kind: 'rework', detail: 'Run interrupted by a restart.' });

    service.enqueueWorkItem(board, service.getCard(cardId), {});
    let drain = await service.drainWorkflowQueue(board.id, {});

    assert.equal(delegations[1].session_id, 'session-assigned');
    let followUp = drain.admitted.find(item => item.cardId === cardId).result.run;
    assert.deepEqual(sg.get(`workflowRuns/${followUp.id}`).sessionContinuity, {
      resume: true,
      reason: 'compatible',
    });
  });

  it('a follow-up execute starts fresh when the interrupted run was never assigned a session', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'unassigned-session');
    let firstRunId = await runFirstExecute(service, cardId);
    sendToRework(service, cardId, firstRunId, { kind: 'rework', detail: 'Run interrupted by a restart.' });

    service.enqueueWorkItem(board, service.getCard(cardId), {});
    let drain = await service.drainWorkflowQueue(board.id, {});

    assert.equal(delegations[1].session_id, undefined);
    let followUp = drain.admitted.find(item => item.cardId === cardId).result.run;
    assert.deepEqual(sg.get(`workflowRuns/${followUp.id}`).sessionContinuity, {
      resume: false,
      reason: 'no_previous_session',
    });
  });

  it('a rework resumes a stopped executor after its task is purged, because the run keeps the stop', async () => {
    let delegations = [];
    let runtimeTasks = [];
    let service = makeService(makeLedgerProxy(delegations, { runtimeTasks }));
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'purged-stop', { acceptanceCriteria: ['Empty state is shown'] });
    let firstRunId = await runFirstExecute(service, cardId);
    let first = sg.get(`workflowRuns/${firstRunId}`);
    sg.updateChatSession(first.sessionChatId, 'session-stopped');
    let stoppedTask = {
      id: first.taskIds[0],
      status: 'error',
      stopped: { reason: 'inactivity', limitSeconds: 1200, elapsedSeconds: 1500 },
    };
    runtimeTasks.push(stoppedTask);
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, new Map([[stoppedTask.id, stoppedTask]]));
    assert.equal(sg.get(`workflowRuns/${firstRunId}`).status, 'error');
    assert.deepEqual(sg.get(`workflowRuns/${firstRunId}`).stopped, {
      reason: 'inactivity',
      limitSeconds: 1200,
      elapsedSeconds: 1500,
    });
    runtimeTasks.length = 0;
    assert.equal(service.getCard(cardId).columnId, 'in-progress');
    sg.merge(`workflowCards/${cardId}`, { columnId: 'in-progress' });
    addAuditRun(cardId, { id: 'run-audit-1', startedAt: 5000, report: 'FAIL: the empty state is missing.' });
    sendToRework(service, cardId, firstRunId, { kind: 'rework', detail: 'Audit finding.' }, 'error');

    service.enqueueWorkItem(board, service.getCard(cardId), {});
    await service.drainWorkflowQueue(board.id, {});

    let rework = delegations[1];
    assert.equal(rework.session_id, 'session-stopped');
    assert.match(rework.prompt, /Stopped: the previous run ended at its run limit \(no output for 1200 s\)/);
  });

  it('a stop first seen after its run is already an error is recorded on the run before the task is purged', async () => {
    let delegations = [];
    let runtimeTasks = [];
    let service = makeService(makeLedgerProxy(delegations, { runtimeTasks }));
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'terminal-stop', { acceptanceCriteria: ['Empty state is shown'] });
    let firstRunId = await runFirstExecute(service, cardId);
    let first = sg.get(`workflowRuns/${firstRunId}`);
    sg.updateChatSession(first.sessionChatId, 'session-stopped');
    sendToRework(service, cardId, firstRunId, { kind: 'rework', detail: 'Run limit.' }, 'error');
    let stoppedTask = {
      id: first.taskIds[0],
      status: 'error',
      stopped: { reason: 'inactivity', limitSeconds: 1200, elapsedSeconds: 1500 },
    };
    runtimeTasks.push(stoppedTask);
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, new Map([[stoppedTask.id, stoppedTask]]));
    assert.deepEqual(sg.get(`workflowRuns/${firstRunId}`).stopped, {
      reason: 'inactivity',
      limitSeconds: 1200,
      elapsedSeconds: 1500,
    });
    runtimeTasks.length = 0;
    sg.merge(`workflowCards/${cardId}`, { columnId: 'in-progress' });
    addAuditRun(cardId, { id: 'run-audit-1', startedAt: 5000, report: 'FAIL: the empty state is missing.' });
    sendToRework(service, cardId, firstRunId, { kind: 'rework', detail: 'Audit finding.' }, 'error');

    service.enqueueWorkItem(board, service.getCard(cardId), {});
    await service.drainWorkflowQueue(board.id, {});

    let rework = delegations[1];
    assert.equal(rework.session_id, 'session-stopped');
    assert.match(rework.prompt, /Stopped: the previous run ended at its run limit \(no output for 1200 s\)/);
  });

  it('an incompatible rework of a stopped executor starts fresh and records the reason', async () => {
    let delegations = [];
    let runtimeTasks = [];
    let service = makeService(makeLedgerProxy(delegations, { runtimeTasks }));
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'stopped-incompatible', { model: 'gpt-5-mini', resourceGroup: null });
    let firstRunId = await runFirstExecute(service, cardId);
    let first = sg.get(`workflowRuns/${firstRunId}`);
    sg.updateChatSession(first.sessionChatId, 'session-stopped');
    runtimeTasks.push({
      id: first.taskIds[0],
      status: 'error',
      stopped: { reason: 'ceiling', limitSeconds: 2400, elapsedSeconds: 2400 },
    });
    sendToRework(service, cardId, firstRunId, { kind: 'rework', detail: 'Run limit.' }, 'error');

    service.enqueueWorkItem(board, service.getCard(cardId), {});
    let drain = await service.drainWorkflowQueue(board.id, {});

    let rework = delegations[1];
    assert.equal(rework.session_id, undefined);
    assert.match(rework.prompt, /Execute stage work item\./);
    let reworkRun = drain.admitted.find(item => item.cardId === cardId).result.run;
    assert.deepEqual(sg.get(`workflowRuns/${reworkRun.id}`).sessionContinuity, {
      resume: false,
      reason: 'different_model_family',
    });
  });

  it('a rework passes the acceptance criteria that changed since the executor run', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'changed-criteria');
    let firstRunId = await runFirstExecute(service, cardId);
    sg.updateChatSession(service.getCard(cardId).entityRefs.chatId, 'session-first');
    addAuditRun(cardId, { id: 'run-audit-1', startedAt: 5000, report: 'FAIL: the empty state is missing.' });
    sendToRework(service, cardId, firstRunId, { kind: 'rework', detail: 'Audit finding.' });
    sg.merge(`workflowCards/${cardId}`, { acceptanceCriteria: ['Admitted by the scheduler', 'Empty state is shown'] });

    service.enqueueWorkItem(board, service.getCard(cardId), {});
    await service.drainWorkflowQueue(board.id, {});

    let rework = delegations[1];
    assert.match(rework.prompt, /Changed acceptance criteria:\n- Admitted by the scheduler\n- Empty state is shown/);
  });

  it('an incompatible rework starts a fresh session and records the reason', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'incompatible', { model: 'gpt-5-mini', resourceGroup: null });
    let firstRunId = await runFirstExecute(service, cardId);
    sg.updateChatSession(service.getCard(cardId).entityRefs.chatId, 'session-first');
    addAuditRun(cardId, { id: 'run-audit-1', startedAt: 5000, report: 'FAIL: the empty state is missing.' });
    sendToRework(service, cardId, firstRunId, { kind: 'rework', detail: 'Audit finding.' });

    service.enqueueWorkItem(board, service.getCard(cardId), {});
    let drain = await service.drainWorkflowQueue(board.id, {});

    let rework = delegations[1];
    assert.equal(rework.session_id, undefined);
    assert.match(rework.prompt, /Execute stage work item\./);
    let reworkRun = drain.admitted.find(item => item.cardId === cardId).result.run;
    assert.deepEqual(sg.get(`workflowRuns/${reworkRun.id}`).sessionContinuity, {
      resume: false,
      reason: 'different_model_family',
    });
  });

  it('a delegate timeout keeps the run chat on the run, the card and the recovery record', async () => {
    let delegations = [];
    let timeout = new Error('Request timed out after 600000ms');
    let service = makeService(makeLedgerProxy(delegations, { failDelegate: timeout }));
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'timeout-chat');
    service.enqueueWorkItem(board, service.getCard(cardId), {});
    await service.drainWorkflowQueue(board.id, {});
    let run = Object.values(sg.get('workflowRuns') || {}).find(item => item.cardId === cardId);
    let chatId = service.getCard(cardId).entityRefs.chatId;

    assert.ok(chatId, 'the card keeps the chat of the timed-out run');
    assert.equal(run.status, 'failed');
    assert.equal(run.sessionChatId, chatId);

    await service.reconcileWorkflowRecovery({ boardId: board.id, force: true });
    let recovery = Object.values(sg.get('workflowRuns') || {})
      .find(item => item.cardId === cardId && item.status === 'recovery_detected');
    assert.ok(recovery, 'the board raises a recovery record for the timed-out card');
    assert.equal(recovery.chatId, chatId);
  });

  it('a rework carries the findings of a newer independent review that requested changes', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'independent-findings');
    let firstRunId = await runFirstExecute(service, cardId);
    sg.updateChatSession(service.getCard(cardId).entityRefs.chatId, 'session-first');
    addAuditRun(cardId, { id: 'run-audit-1', startedAt: 5000, report: 'FAIL: the empty state is missing.' });
    sg.merge(`workflowCards/${cardId}`, {
      metadata: {
        ...service.getCard(cardId).metadata,
        independentAudit: {
          status: 'changes_requested',
          completedAt: 7000,
          findings: 'Independent review: the error message is not shown.',
        },
      },
    });
    sendToRework(service, cardId, firstRunId, { kind: 'rework', detail: 'Independent review.' });

    service.enqueueWorkItem(board, service.getCard(cardId), {});
    await service.drainWorkflowQueue(board.id, {});

    let rework = delegations[1];
    assert.match(rework.prompt, /Independent review: the error message is not shown\./);
    assert.doesNotMatch(rework.prompt, /the empty state is missing/);
  });
});
