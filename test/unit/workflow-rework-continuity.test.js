import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createGroup } from '../../packages/agent-pool-mcp/src/tools/groups.js';
import { pinRecoveryRoute, recoveryDecision, recoveryRequest } from '../../src/node/orchestration/run-recovery.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { normalizeWorkflowRunInput } from '../../src/iso/workflow-board.js';
import { ownerGuidanceText } from '../../src/node/orchestration/card-replies.js';
import { agentPrincipal, daemonPrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';
import { workAnswerBlock } from '../../src/node/workflow-stage-roles.js';

const BOARD_ID = 'agent-workflow-default';
const ROUTED_MODEL = 'claude-haiku-5-5';

it('pins the resumed route after group rotation and rejects a withdrawn profile', () => {
  let target = { provider: 'claude', model: ROUTED_MODEL };
  let other = { provider: 'codex', model: 'another' };
  let binding = { ...target, route: target };
  let args = { resource_group_routes: [{ ...other, route: other }, binding] };
  assert.equal(pinRecoveryRoute(args, target), true);
  assert.deepEqual(args.resource_group_routes, [binding]);
  assert.equal(pinRecoveryRoute(args, other), false);
  assert.equal(pinRecoveryRoute({ route: { ...target, refused: true } }, target), false);
});

it('routes an executing skill owner to the project and refuses mismatched or ambiguous replay', () => {
  let run = {
    id: 'source', roleRouting: { stage: 'orchestrate', agent: 'specialist' }, routedStage: 'execute',
    routing: { provider: 'claude' }, requestedSessionId: 'source-session', readOnly: true, approvalMode: 'plan',
  };
  let failure = { provider: 'codex', sessionId: 'another-session', evidence: 'missing_reported' };
  let request = recoveryRequest(run, { resumeFailure: failure }, { columnId: 'ready' }, 'scope');
  assert.equal(request.owner, 'project');
  assert.equal(request.sessionId, 'source-session');
  assert.equal(request.readOnly, true);
  assert.equal(request.approvalMode, 'plan');
  let diagnostic = { status: 'completed', projectOrchestrator: 'site', taskIds: ['one'], recoveryFor: run.id };
  let answer = 'RECOVERY_DECISION: ' + JSON.stringify({
    runId: run.id, action: 'new_session', cause: 'missing', evidence: 'checked', completed: 'build', brief: 'verify',
  });
  assert.equal(recoveryDecision(request, diagnostic, answer), null);
  let ambiguous = recoveryRequest({ ...run, deliveryUnknown: true }, {}, {}, 'scope');
  assert.equal(recoveryDecision(ambiguous, diagnostic, answer), null);
});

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
      return { content: [{ type: 'text', text }], structuredContent: { routing: { provider: 'claude', model: ROUTED_MODEL } } };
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

  it('renders changed guidance with older review evidence and omits unchanged guidance', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let cardId = makeExecuteCard(service, 'updated-brief');
    let firstId = await runFirstExecute(service, cardId);
    sg.updateChatSession(service.getCard(cardId).entityRefs.chatId, 'session-first');
    let priorChat = sg.createChat({ name: 'prior decision' });
    sg.appendChatMessage(priorChat.id, {
      role: 'agent', taskId: 'prior-task',
      text: 'ESCALATION_DETAIL: The old adapter is unsupported.\nWORKFLOW_RESULT: rejected',
    });
    let prior = normalizeWorkflowRunInput({
      id: 'prior-rejection', boardId: BOARD_ID, cardId, status: 'completed',
      taskIds: ['prior-task'], chatId: priorChat.id, startedAt: 4000,
      roleRouting: { stage: 'orchestrate', agent: 'orchestrator' },
    }, { id: 'prior-rejection', now: 4000 });
    sg.commit([{ op: 'set', path: 'workflowRuns/prior-rejection', value: prior }], 'test:prior');
    addAuditRun(cardId, { id: 'older-audit', startedAt: 5000, report: 'FAIL: remove the stale handler.' });
    sendToRework(service, cardId, firstId, { kind: 'needs_decision', detail: 'Review requested changes.' });
    let reply = service.replyToCard({
      cardId, optionId: 'keep-route', body: 'Keep the existing public route.', resolve: true,
    });
    assert.equal(reply.ok, true);
    assert.equal(service.answerOwner({ cardId, body: 'Status sent to the owner only.' }).ok, true);
    let card = service.getCard(cardId);
    sg.merge(`workflowCards/${cardId}`, {
      metadata: {
        ...card.metadata,
        plan: {
          runId: 'new-plan', executionKey: 'new-key', at: now++,
          text: 'Replace the adapter and verify cancellation.',
        },
      },
    });
    let secondId = await runFirstExecute(service, cardId);
    let changed = delegations.at(-1);
    assert.match(changed.prompt, /Replace the adapter and verify cancellation\./);
    assert.match(changed.prompt, /Keep the existing public route\./);
    assert.match(changed.prompt, /FAIL: remove the stale handler\./);
    assert.equal(changed.prompt.split('Replace the adapter and verify cancellation.').length, 2);
    assert.equal(changed.prompt.split('Keep the existing public route.').length, 2);
    assert.match(changed.prompt, /Selected option: keep-route/);
    assert.doesNotMatch(changed.prompt, /Review requested changes/);
    assert.doesNotMatch(changed.prompt, /The old adapter is unsupported/);
    assert.doesNotMatch(changed.prompt, /Status sent to the owner only/);
    sendToRework(service, cardId, secondId, { kind: 'rework', detail: 'Review requested changes.' });
    await runFirstExecute(service, cardId);
    let unchanged = delegations.at(-1);
    assert.doesNotMatch(unchanged.prompt, /Replace the adapter|Keep the existing public route/);
    assert.match(unchanged.prompt, /FAIL: remove the stale handler/);
    assert.equal(unchanged.fallback_prompt, undefined);
  });

  it('dispatches plan and owner changes independently and withdraws cleared guidance', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let cardId = makeExecuteCard(service, 'independent-guidance');
    let runId = await runFirstExecute(service, cardId);
    sg.updateChatSession(service.getCard(cardId).entityRefs.chatId, 'session-first');
    let updateMetadata = patch => {
      let card = service.getCard(cardId);
      sg.merge(`workflowCards/${cardId}`, { metadata: { ...card.metadata, ...patch } });
    };
    let resume = async () => {
      sendToRework(service, cardId, runId, { kind: 'rework', detail: 'Review requested changes.' });
      runId = await runFirstExecute(service, cardId);
      return delegations.at(-1);
    };
    updateMetadata({
      plan: { runId: 'plan-1', executionKey: 'key', text: 'First plan.', at: now++ },
    });
    assert.equal(service.replyToCard({
      cardId, optionId: 'keep', body: 'First owner instruction.', resolve: true,
    }).ok, true);
    let both = await resume();
    assert.match(both.prompt, /First plan\./);
    assert.match(both.prompt, /First owner instruction\./);
    updateMetadata({
      plan: { runId: 'plan-2', executionKey: 'key', text: 'Second plan.', at: now++ },
    });
    let planOnly = await resume();
    assert.match(planOnly.prompt, /Second plan\./);
    assert.doesNotMatch(planOnly.prompt, /First owner instruction|Latest owner guidance/);
    assert.equal(service.replyToCard({
      cardId, optionId: 'keep', body: 'Second owner instruction.', resolve: true,
    }).ok, true);
    let ownerOnly = await resume();
    assert.match(ownerOnly.prompt, /Second owner instruction\./);
    assert.doesNotMatch(ownerOnly.prompt, /Second plan\.|Current orchestrator plan/);
    let unchanged = await resume();
    assert.doesNotMatch(unchanged.prompt, /Second plan|Second owner instruction/);
    updateMetadata({ plan: null, humanAnswer: null });
    let cleared = await resume();
    assert.match(cleared.prompt, /previous orchestrator plan has been withdrawn/);
    assert.match(cleared.prompt, /previous owner guidance has been withdrawn/);
    let stillClear = await resume();
    assert.doesNotMatch(stillClear.prompt, /has been withdrawn/);
    updateMetadata({
      plan: { runId: 'plan-3', executionKey: 'key', text: 'Third plan.', at: now++ },
    });
    sg.merge(`workflowRuns/${runId}`, { guidanceFingerprints: null });
    let unknown = await resume();
    assert.match(unknown.prompt, /Third plan\./);
    assert.doesNotMatch(unknown.prompt, /has been withdrawn/);
  });

  it('resends a changed completed handoff only to the assigned successor', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let cardId = makeExecuteCard(service, 'handoff-continuity');
    let runId = await runFirstExecute(service, cardId);
    sg.updateChatSession(service.getCard(cardId).entityRefs.chatId, 'session-first');
    let updateHandoff = handoff => {
      let card = service.getCard(cardId);
      sg.merge(`workflowCards/${cardId}`, { metadata: { ...card.metadata, handoff } });
    };
    let resume = async () => {
      sendToRework(service, cardId, runId, { kind: 'rework', detail: 'Review requested changes.' });
      runId = await runFirstExecute(service, cardId);
      return delegations.at(-1);
    };
    let handoff = {
      phase: 'complete', to: 'backend-engineer', from: 'previous-worker',
      scope: { scopeRevision: 'scope-a' },
      checkpoint: { columnId: 'in-progress', revision: 'revision-a' },
      evidence: [{ runId: 'accepted-run', stage: 'execute' }],
    };
    updateHandoff(handoff);
    assert.match((await resume()).prompt, /revision-a/);
    updateHandoff({ ...handoff, checkpoint: { ...handoff.checkpoint, revision: 'revision-b' } });
    let changed = await resume();
    assert.equal(changed.session_id, 'session-first');
    assert.match(changed.prompt, /revision-b/);
    assert.doesNotMatch(changed.prompt, /revision-a/);
    assert.doesNotMatch((await resume()).prompt, /revision-b/);
    updateHandoff({ ...handoff, to: 'another-worker' });
    let withdrawn = await resume();
    assert.match(withdrawn.prompt, /previous handoff no longer applies/);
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
    assert.match(rework.prompt, /self-contained replacement/);
    assert.match(rework.prompt, /Missing client version/);
    for (let criterion of service.getCard(cardId).acceptanceCriteria) assert.ok(rework.prompt.includes(criterion));
    assert.doesNotMatch(rework.prompt, /Old research answer/);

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
    let cardId = makeExecuteCard(service, 'purged-stop', { resourceGroup: null, provider: 'claude', model: ROUTED_MODEL, acceptanceCriteria: ['Empty state is shown'] });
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
    let request = service.getCard(cardId).metadata.runRecovery;
    assert.equal(request.runId, firstRunId);
    assert.equal(request.sessionId, 'session-stopped');
    await service.drainWorkflowQueue(board.id, {});
    assert.match(delegations[1].prompt, /RECOVERY_DECISION/);
    let diagnosis = service.getRunsForCard(cardId).at(-1);
    let text = 'RECOVERY_DECISION: ' + JSON.stringify({
      runId: firstRunId, action: 'retry_same', cause: 'Idle limit', evidence: 'Checked run and disk',
      completed: 'Adapter ready', brief: 'Verify the empty state after the 1200 s stop.',
    });
    let task = diagnosis.taskIds[0];
    let listed = { id: task, status: 'done', completedAt: now++ };
    runtimeTasks.push(listed);
    await service.getBoardProjectionWithRuntime({ boardId: board.id, reconcileRuntime: true });
    assert.equal(service.getCard(cardId).metadata.runRecovery.phase, 'diagnose');
    listed.recoveryFinal = text;
    listed.signal = 'SIGTERM';
    await service.getBoardProjectionWithRuntime({ boardId: board.id, reconcileRuntime: true });
    assert.equal(service.getCard(cardId).metadata.runRecovery.phase, 'diagnose');
    assert.equal(delegations.length, 2);
    delete listed.signal;
    await service.getBoardProjectionWithRuntime({ boardId: board.id, reconcileRuntime: true });
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(delegations[2].session_id, 'session-stopped');
    assert.match(delegations[2].prompt, /Verify the empty state after the 1200 s stop/);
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

  for (let attempt of ['resume', 'fresh start']) {
    it(`does not let a failed ${attempt} claim a session from another provider`, async () => {
      let delegations = [];
      let service = makeService(makeLedgerProxy(delegations));
      let cardId = makeExecuteCard(service, 'failed-resume');
      let first = await runFirstExecute(service, cardId);
      sg.updateChatSession(service.getCard(cardId).entityRefs.chatId, 'session-first');
      sendToRework(service, cardId, first, { kind: 'rework', detail: 'Keep working.' });
      let second = await runFirstExecute(service, cardId);
      assert.equal(delegations[1].session_id, 'session-first');
      sg.merge(`workflowRuns/${second}`, {
        routing: { provider: 'antigravity', model: 'gemini-4-neon-low' },
        ...(attempt === 'fresh start' ? { requestedSessionId: null, sessionContinuity: { resume: false } } : {}),
        stopped: { reason: 'inactivity', limitSeconds: 1200, elapsedSeconds: 1500 },
      });
      sendToRework(service, cardId, second, { kind: 'rework', detail: 'Review the handoff.' }, 'error');
      let third = await runFirstExecute(service, cardId);
      assert.equal(delegations[2].session_id, undefined);
      assert.equal(sg.get(`workflowRuns/${third}`).sessionContinuity.reason, 'unconfirmed_session_owner');
    });
  }

  it('keeps the work and findings but not the native session after a provider switch', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'changed-provider', { resourceGroup: 'switch-provider' });
    let first = await runFirstExecute(service, cardId);
    sg.updateChatSession(service.getCard(cardId).entityRefs.chatId, 'session-first');
    addAuditRun(cardId, { id: 'audit', startedAt: 5000, report: 'FAIL: fix the restart handoff.' });
    sendToRework(service, cardId, first, { kind: 'rework', detail: 'Audit finding.' });
    createGroup(tmpDir, {
      name: 'switch-provider',
      roles: { execute: { provider: 'antigravity', model: 'gemini-4-neon-low' } },
    });
    service.enqueueWorkItem(board, service.getCard(cardId), {});
    await service.drainWorkflowQueue(board.id, {});
    let rework = delegations[1];
    assert.equal(rework.session_id, undefined);
    assert.equal(rework.resource_group_routes[0].provider, 'antigravity');
    assert.match(rework.prompt, /Execute stage work item/);
    assert.match(rework.prompt, /fix the restart handoff/);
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

  it('a rework of a run that fell back to another provider does not resume its session', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let board = service.ensureBoard();
    let cardId = makeExecuteCard(service, 'fell-back');
    let firstRunId = await runFirstExecute(service, cardId);
    let { sessionChatId, taskIds: [taskId] } = sg.get(`workflowRuns/${firstRunId}`);
    sg.updateChatSession(sessionChatId, 'session-first');
    let routing = { provider: 'kimi', model: 'kimi-code/k3', billing: 'unknown', fallback: true };
    await service.reconcileWorkflowRuntimeTasks({}, new Map([[taskId, { id: taskId, status: 'done', completedAt: 1400, routing }]]));
    let recorded = sg.get(`workflowRuns/${firstRunId}`).routing;
    assert.deepEqual([recorded.provider, recorded.model], ['kimi', 'kimi-code/k3'], 'the run names the profile that ran');
    sendToRework(service, cardId, firstRunId, { kind: 'rework', detail: 'Audit finding.' });

    service.enqueueWorkItem(board, service.getCard(cardId), {});
    await service.drainWorkflowQueue(board.id, {});

    assert.equal(delegations[1].session_id, undefined);
    assert.match(delegations[1].prompt, /Execute stage work item\./);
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

  it('a rework in a new session carries the findings, the plan, the guidance and the handoff', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let cardId = makeExecuteCard(service, 'fresh-brief');
    let firstRunId = await runFirstExecute(service, cardId);
    let first = sg.get(`workflowRuns/${firstRunId}`);
    sg.updateChatSession(first.sessionChatId, 'session-first');
    sg.appendChatMessage(first.sessionChatId, { role: 'agent', taskId: first.taskIds[0], text: 'Built the list.' });
    sg.merge(`workflowCards/${cardId}`, {
      metadata: {
        ...service.getCard(cardId).metadata,
        plan: { runId: 'plan-1', executionKey: 'key', text: 'The only plan.', at: now++ },
        humanAnswer: { answer: 'Keep the public route.', by: 'local-human' },
        handoff: {
          phase: 'complete', to: 'backend-engineer', from: 'previous-worker',
          scope: { scopeRevision: 'scope-a' },
          checkpoint: { columnId: 'in-progress', revision: 'revision-a' },
          evidence: [{ runId: 'accepted-run', stage: 'execute' }],
        },
      },
    });
    let rework = async (runId, usage) => {
      sendToRework(service, cardId, runId, { kind: 'rework', detail: 'Audit finding.' });
      sg.merge(`workflowRuns/${runId}`, { usage });
      return runFirstExecute(service, cardId);
    };
    addAuditRun(cardId, { id: 'run-audit-1', startedAt: 5000, report: 'FAIL: the empty state is missing.' });
    let secondRunId = await rework(firstRunId, { contextTokens: 10_000 });
    assert.equal(delegations[1].session_id, 'session-first');
    let second = sg.get(`workflowRuns/${secondRunId}`);
    sg.appendChatMessage(second.sessionChatId, { role: 'agent', taskId: second.taskIds[0], text: 'Added a state.' });
    await rework(secondRunId, { contextTokens: 200_000 });
    let { prompt, session_id: sessionId } = delegations[2];
    assert.equal(sessionId, undefined);
    for (let part of [
      'Execute stage work item.', 'Admitted by the scheduler', 'FAIL: the empty state is missing.', 'The only plan.',
      'Keep the public route.', 'revision-a', 'Added a state.',
    ]) assert.ok(prompt.includes(part), part);
  });

  /** A card with one finished run in `session-first` whose context is over the limit. */
  async function longSession(service, title, extra) {
    let cardId = makeExecuteCard(service, title, extra);
    let runId = await runFirstExecute(service, cardId);
    sg.updateChatSession(service.getCard(cardId).entityRefs.chatId, 'session-first');
    sg.merge(`workflowRuns/${runId}`, { usage: { contextTokens: 200_000 } });
    sendToRework(service, cardId, runId, { kind: 'rework', detail: 'Audit finding.' });
    return cardId;
  }

  it('a new session gets every reply of the owner in order, once, and no text of an agent', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let cardId = await longSession(service, 'owner-replies');
    let reply = (body, context) => assert.equal(service.replyToCard({ cardId, body, resolve: false }, context).ok, true);
    let agent = { principal: agentPrincipal({ slug: 'orchestrator' }) };
    let daemon = { principal: daemonPrincipal() };
    reply('Use the blue theme.');
    reply('Keep the route.');
    reply('Agent instruction.', agent);
    assert.equal(service.addCardComment({ cardId, body: 'Agent comment.', kind: 'reply' }, agent).ok, true);
    reply('Host note.', daemon);
    assert.equal(service.replyToCard({ cardId, body: 'Answer from the row.', source: 'row 5', resolve: false }, daemon).ok, true);
    reply('Use the blue theme.');
    sg.merge(`workflowCards/${cardId}`, { lifecycle: 'idle' });
    await runFirstExecute(service, cardId);
    let { prompt, session_id: sessionId } = delegations[1];
    assert.equal(sessionId, undefined);
    let guidance = prompt.slice(prompt.indexOf('Latest owner guidance'));
    let order = ['Keep the route.', 'Answer from the row.', 'Use the blue theme.'].map(text => guidance.indexOf(text));
    assert.ok(order[0] > 0 && order[0] < order[1] && order[1] < order[2], String(order));
    assert.equal(prompt.split('Use the blue theme.').length, 2);
    assert.match(guidance, /1970-01-01T00:00/);
    assert.doesNotMatch(guidance, /Agent instruction|Agent comment|Host note/);
  });

  it('names the owner replies that do not fit', async () => {
    let service = makeService(makeLedgerProxy([]));
    let cardId = makeExecuteCard(service, 'many-replies');
    for (let index = 1; index <= 33; index++) service.replyToCard({ cardId, body: `Reply ${index}.`, resolve: false });
    let guidance = ownerGuidanceText(service.getCard(cardId), () => Object.values(sg.get('workflowTransitions')));
    assert.match(guidance, /Replies of the owner \(33\)/);
    assert.match(guidance, /- 3 older ones are not shown\. Read these comments with workflow_board list_events/);
    assert.doesNotMatch(guidance, /Reply 3\./);
    assert.match(guidance, /Reply 4\.[^]*Reply 33\./);
  });

  it('a start reads the board events for the owner replies once, and only for a card with an answer', async () => {
    let service = makeService(makeLedgerProxy([]));
    let read = 0;
    let get = sg.get;
    sg.get = function (key) {
      if (key === 'workflowTransitions' && new Error().stack.includes('ownerGuidanceText')) read++;
      return get.apply(this, arguments);
    };
    let cardId = await longSession(service, 'reads');
    await runFirstExecute(service, cardId);
    assert.equal(read, 0);
    let answeredId = await longSession(service, 'answered-reads');
    service.replyToCard({ cardId: answeredId, body: 'Keep the route.', resolve: false });
    sg.merge(`workflowCards/${answeredId}`, { lifecycle: 'idle' });
    await runFirstExecute(service, answeredId);
    assert.equal(read, 1);
  });

  it('a lost session gets the same owner replies in the fallback brief', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let cardId = makeExecuteCard(service, 'fallback-replies');
    let runId = await runFirstExecute(service, cardId);
    sg.updateChatSession(service.getCard(cardId).entityRefs.chatId, 'session-first');
    sendToRework(service, cardId, runId, { kind: 'rework', detail: 'Audit finding.' });
    for (let body of ['First answer.', 'Second answer.']) service.replyToCard({ cardId, body, resolve: false });
    sg.merge(`workflowCards/${cardId}`, { lifecycle: 'idle' });
    await runFirstExecute(service, cardId);
    assert.equal(delegations[1].session_id, 'session-first');
    assert.match(delegations[1].prompt, /First answer\.[^]*Second answer\./);
  });

  it('a new session opens with the current goal of the card, and a goal of a person stays', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let cardId = await longSession(service, 'edited-goal');
    sg.merge(`workflowCards/${cardId}`, { body: 'The new task.', acceptanceCriteria: ['The new criterion'] });
    await runFirstExecute(service, cardId);
    let { prompt } = delegations[1];
    assert.match(prompt, /^\[Active Goal\][^]*"description": "The new task\."[^]*The new criterion/);
    assert.doesNotMatch(prompt.slice(0, prompt.indexOf('Workflow card id')), /Execute stage work item\./);

    let otherId = await longSession(service, 'own-goal');
    let { chatId } = service.getCard(otherId).entityRefs;
    let own = sg.createChatGoal({ chatId, title: 'Own goal', description: 'Written by a person.' }, 'http');
    sg.merge(`workflowCards/${otherId}`, { entityRefs: { ...service.getCard(otherId).entityRefs, goalId: own.id } });
    await runFirstExecute(service, otherId);
    assert.equal(sg.getChatGoal(own.id).description, 'Written by a person.');
  });

  it('a retry does not return to the session that a run left before it reported its own', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let cardId = await longSession(service, 'left-session');
    let secondId = await runFirstExecute(service, cardId);
    assert.equal(delegations[1].session_id, undefined);
    sendToRework(service, cardId, secondId, { kind: 'rework', detail: 'Lost.' }, 'error');
    let thirdId = await runFirstExecute(service, cardId);
    assert.equal(delegations[2].session_id, undefined);
    assert.equal(sg.get(`workflowRuns/${thirdId}`).sessionContinuity.reason, 'context_too_large');
    sg.updateChatSession(service.getCard(cardId).entityRefs.chatId, 'session-second');
    sendToRework(service, cardId, thirdId, { kind: 'rework', detail: 'Lost.' }, 'error');
    await runFirstExecute(service, cardId);
    assert.equal(delegations[3].session_id, 'session-second', 'a reported session continues');
  });

  it('a read-only run keeps its long session', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let cardId = await longSession(service, 'read-only', { kind: 'research', approvalMode: 'plan' });
    await runFirstExecute(service, cardId);
    assert.equal(delegations[1].session_id, 'session-first');
  });

  it('a new session is told where the earlier plans are, and the board returns them', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let cardId = await longSession(service, 'earlier-plan');
    let planRun = normalizeWorkflowRunInput({
      id: 'plan-1', boardId: BOARD_ID, cardId, status: 'completed', startedAt: 900,
      roleRouting: { stage: 'orchestrate', agent: 'orchestrator' },
      stageIntent: { stage: 'execute', plan: 'The replaced plan.' },
    }, { id: 'plan-1', now: 900 });
    sg.commit([{ op: 'set', path: 'workflowRuns/plan-1', value: planRun }], 'test');
    await runFirstExecute(service, cardId);
    assert.match(delegations[1].prompt, /stageIntent\.plan of the runs plan-1, read with workflow_board get_board/);
    let board = service.getBoardProjection({ cardId });
    assert.ok(JSON.stringify(board).includes('The replaced plan.'));
  });

  it('a long session is kept when a cut-off attempt followed the finished run', async () => {
    let delegations = [];
    let service = makeService(makeLedgerProxy(delegations));
    let cardId = makeExecuteCard(service, 'cut-off');
    let firstRunId = await runFirstExecute(service, cardId);
    sg.updateChatSession(service.getCard(cardId).entityRefs.chatId, 'session-first');
    sg.merge(`workflowRuns/${firstRunId}`, { usage: { contextTokens: 100_000 } });
    sendToRework(service, cardId, firstRunId, { kind: 'rework', detail: 'Audit finding.' });
    let secondRunId = await runFirstExecute(service, cardId);
    sg.merge(`workflowRuns/${firstRunId}`, { usage: { contextTokens: 200_000 } });
    sendToRework(service, cardId, secondRunId, { kind: 'rework', detail: 'Lost.' }, 'error');
    await runFirstExecute(service, cardId);
    assert.equal(delegations[2].session_id, 'session-first');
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
    assert.match(rework.prompt, /FAIL: the empty state is missing\./);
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
    let recovery = service.getCard(cardId).metadata.runRecovery;
    assert.equal(recovery.runId, run.id);
    assert.equal(recovery.owner, 'project');
    assert.equal(recovery.deliveryUnknown, true);
    assert.equal(recovery.admissionId, run.admissionId);
    assert.equal(recovery.chatId, chatId);
    assert.equal(delegations.length, 1, 'unknown delivery is not authority to repeat the task');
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
