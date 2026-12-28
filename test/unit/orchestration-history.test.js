import assert from 'node:assert/strict';
import { it } from 'node:test';

import { getStateGraph } from '../../src/node/state-graph.js';
import { createChatLifecycle, chatVisibility } from '../../src/node/orchestration/chat-lifecycle.js';
import { createOrchestratorInboxes } from '../../src/node/orchestration/orchestrator-inbox.js';
import { taskHistory, taskPresentation } from '../../src/node/orchestration/task-history.js';
import { handleConsultationTool } from '../../src/node/proxy/consultation-tools.js';
import { processHistory } from '../../src/node/orchestration/process-history.js';
import { chatWindow } from '../../src/node/orchestration/chat-window.js';
import { processFrame } from '../../web/services/graph-time-window.js';
import { buildHistoryGraph } from '../../web/services/agent-process-graph.js';
import { nodeDetailLines } from '../../web/services/graph-node-details.js';
import { cardReport } from '../../src/node/tracker-queue/board-progress.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';

it('coalesces admission retries and preserves the next card across a shared session turn', () => {
  let inbox = createOrchestratorInboxes({ stateGraph: getStateGraph() });
  let ready = (id, taskId) => inbox.enqueue('shared', { id, taskId, type: 'card-ready', payload: { stage: 'plan' } });
  ready('one', 'a');
  ready('two', 'b');
  assert.equal(ready('retry', 'b').queued, false);
  assert.deepEqual(inbox.startTurn('shared', 'first', 'a').map(event => event.id), ['one']);
  assert.equal(inbox.endTurn('shared').waiting, false);
  assert.deepEqual(inbox.startTurn('shared', 'second', 'b').map(event => event.id), ['two']);
  assert.equal(inbox.endTurn('shared').waiting, true);
});

it('keeps an unread result across a wait race and never queues its duplicate', () => {
  let stateGraph = getStateGraph();
  let inbox = createOrchestratorInboxes({ stateGraph });
  inbox.enqueue('race', { id: 'first', type: 'intake' });
  inbox.startTurn('race', 'turn1');
  inbox.enqueue('race', { id: 'late', type: 'result' });
  assert.equal(inbox.endTurn('race', { reason: 'review' }).waiting, false);
  let restored = createOrchestratorInboxes({ stateGraph });
  assert.deepEqual(restored.startTurn('race', 'turn2').map(event => event.id), ['late']);
  restored.endTurn('race', { reason: 'audit', waitingFor: ['card2'], checkpoint: { seq: 4 } });
  assert.deepEqual(restored.state('race').waitingFor, ['card2']);
  assert.equal(restored.read('race').cursor, 'late');
  assert.equal(restored.read('race').checkpoint.seq, 4);
  assert.equal(restored.enqueue('race', { id: 'late', type: 'result' }).wake, false);
  assert.equal(restored.enqueue('race', { id: 'next', type: 'result' }).wake, true);
});

it('resumes the consultant across runs of one card, separates cards and archives only its participants', async () => {
  let sg = getStateGraph();
  let parent = sg.createChat({ agent: 'orchestrator' });
  let calls = [];
  let manager = {
    stateGraph: sg,
    requestFromChild: async (pool, method, request) => {
      calls.push(request.arguments.session_id);
      return { structuredContent: {
        taskId: 'consult-' + calls.length, parentTaskId: request.arguments.parent_task_id,
        status: 'done', mode: 'advisory', response: 'Reviewed', sessionId: 'thread-' + calls.length, consultationGrant: 'grant',
      } };
    },
  };
  for (let [task, id] of [['a', 'one'], ['b', 'one'], ['c', 'two']]) {
    sg.set('workflowRuns/' + task, { id: task, cardId: id, taskIds: [task], sessionChatId: parent.id });
    await handleConsultationTool(manager, 'request_consultation', { context: 'task', proposal: 'proposal' }, {
      source: 'mcp-http', context: { verifiedTaskId: task }, resolve: () => ({ provider: 'mock', model: 'test' }),
    });
  }
  assert.deepEqual(calls, [undefined, 'thread-1', undefined]);
  let chats = sg.listChats().filter(chat => chat.parentChatId === parent.id);
  assert.equal(chats.length, 2);
  let first = chats.find(chat => chat.workItemKey === 'one');
  assert.equal(sg.getChat(first.id).messages.filter(message => message.role === 'agent').length, 2);
  let lifecycle = createChatLifecycle({ stateGraph: sg, now: () => 100 });
  let index = taskHistory(sg).participants();
  assert.deepEqual(lifecycle.syncCard({ id: 'one' }, true, index).archived, [first.id]);
  let archived = sg.get('chats/' + first.id);
  assert.equal(chatVisibility(archived, 101), 'recent');
  assert.equal(chatVisibility(archived, 86400100), 'archived');
  assert.deepEqual(lifecycle.syncCard({ id: 'one' }, false).restored, [first.id]);
  assert.equal(sg.getChat(first.id).sessionId, 'thread-2');
});

it('limits replay to observed events and withholds future results', () => {
  let history = { at: 40, events: [], runs: [
    { start: 10, end: 20, status: 'completed', usage: { input: 77 }, events: [
      { ts: 12, end: 19, status: 'done' }, { ts: 16 },
    ] },
    { start: 30, events: [] },
  ] };
  let frame = processFrame(history, { at: 15 });
  assert.equal(frame.runs.length, 1);
  assert.equal(frame.runs[0].usage, null);
  assert.equal(frame.runs[0].status, 'running');
  assert.deepEqual(frame.runs[0].events, [{ ts: 12, end: null, status: 'running' }]);
  assert.equal(processFrame(history, { at: 21 }).runs[0].usage.input, 77);
});

it('uses the tracker number or legacy row and preserves an owner hold independently of the goal', () => {
  let card = { title: 'Work', blockers: ['Owner pause: review'], metadata: { tracker: { rowKey: '9' } } };
  assert.equal(taskPresentation(card).title, '#9 Work');
  assert.equal(taskPresentation(card).paused, true);
  card.metadata.tracker.taskNumber = 13;
  assert.equal(taskPresentation(card).title, '#13 Work');
  card.blockers = ['Dependency'];
  assert.equal(taskPresentation(card).paused, false);
});

it('shows the active retry reason in Tracker and the live graph, keeping pauses and expired episodes separate', async t => {
  let harness = createBoardHarness();
  t.after(async () => {
    await harness.close();
    harness.remove();
  });
  let { sg, service } = harness;
  harness.readyCard('retry');
  let escalation = {
    kind: 'insufficient_context', nextAttemptAt: harness.clock.value + 60_000,
    detail: 'Missing verification result. Bearer sample-value',
  };
  let details = live => {
    let history = processHistory(sg, { cardId: 'retry', cardWaiting: service.cardWaiting });
    let graph = buildHistoryGraph(history, processFrame(history, { live }), { level: 'task', live, from: 0 });
    return nodeDetailLines(graph.nodes.find(node => node.id === 'retry')).join(' ');
  };
  let report = () => cardReport(service, service.getCard('retry')).reason;
  sg.merge('workflowCards/retry', { metadata: { escalation } }, 'test');
  assert.match(details(true), /Reason: Missing verification result.*Responsible: daemon.*Next: Check recovery.*Wake on: timer/);
  assert.match(report(), /Missing verification result.*Scheduler checks recovery/);
  assert.doesNotMatch(details(true) + report(), /sample-value/);
  assert.doesNotMatch(details(false), /Missing verification result/);

  sg.merge('workflowCards/retry', { blockers: ['Paused in the tracker.'] }, 'test');
  assert.match(details(true), /State: paused.*Waiting: paused/);
  assert.doesNotMatch(details(true), /Missing verification result/);
  sg.merge('workflowCards/retry', {
    blockers: [], recoveryFlags: ['needs_resume'], metadata: { escalation: { ...escalation, humanEscalated: true } },
  }, 'test');
  assert.match(details(true), /Waiting: run_error.*Wake on: reconcile/);
  assert.match(report(), /Scheduler checks recovery on reconciliation/);
  assert.doesNotMatch(details(true) + report(), /Missing verification result/);
});

it('limits wait details to a redacted summary and binds receipts and stops to their own card', () => {
  let state = {
    workflowCards: {
      one: { id: 'one', metadata: {
        orchestratorBlock: { runId: 'other' },
        returns: [{ deliveredToRunId: 'other', eventId: 'wrong-card', consumedAt: 4 }],
      } },
      two: { id: 'two' },
    },
    workflowRuns: { other: { id: 'other', cardId: 'two', startedAt: 1 } },
  };
  let graph = { get: key => state[key] };
  let cardWaiting = id => id === 'one' ? {
    reason: 'guard', message: 'Bearer sample-value ' + 'x'.repeat(500), nextAction: 'password=example-value',
  } : { reason: 'backoff', dueAt: 400, wakeOn: 'timer' };
  let history = processHistory(graph, { cardWaiting });
  let [one, two] = history.cards;
  assert.ok(one.waiting.message.length <= 320);
  assert.doesNotMatch(JSON.stringify(one.waiting), /sample-value|example-value/);
  assert.equal(one.waiting.runId, undefined);
  assert.equal(two.waiting.dueAt, 400);
  assert.deepEqual(history.runs[0].events, []);
});

it('shows recorded usage for a paused run without a completion timestamp only after it was recorded', () => {
  let run = { start: 5, end: null, recordedAt: 15, status: 'paused', usage: { input: 77 }, events: [] };
  let history = { at: 25, events: [], runs: [run] };
  assert.equal(processFrame(history, { at: 10 }).runs[0].usage, null);
  assert.equal(processFrame(history, { at: 15 }).runs[0].usage.input, 77);
  assert.equal(processFrame(history, { live: true }).runs[0].status, 'paused');
});

it('pages across sessions and returns only changed rows and explicitly opened tool payloads', () => {
  let chats = {
    old: { messages: [{ role: 'user', text: 'previous', cardId: 'a' }] },
    current: { messages: [{ role: 'tool', name: 'read', input: 'file', result: 'only on request', cardId: 'a' }] },
  };
  let graph = { get: () => null, readChatSnapshot: id => chats[id] };
  let page = opts => chatWindow(graph, 'current', { previousChatIds: ['old'] }, { selection: 'task:a', limit: 1, ...opts });
  let first = page();
  assert.equal(first.total, 2);
  assert.equal(page({ before: first.start }).changes[0][1].text, 'previous');
  assert.ok(!JSON.stringify(first).includes('only on request'));
  let tool = first.changes[0][1].toolRef;
  assert.equal(page({ tool }).tool.result, 'only on request');
  assert.deepEqual(page({ revision: first.revision }), { unchanged: true });
  assert.deepEqual(page({ known: first.keys }).changes, []);
  chats.current.messages[0].result = 'updated';
  assert.equal(page({ known: first.keys }).changes.length, 1);
  assert.equal(page({ tool }), null);
});

it('infers a missing project only from unambiguous orchestrator history without changing the card', () => {
  let card = { id: 'legacy' };
  let state = {
    workflowCards: { legacy: card },
    projectOrchestrators: { a: { chatId: 'first', projectId: 'one' }, b: { chatId: 'other', projectId: 'two' } },
    workflowRuns: [{ cardId: card.id, sessionChatId: 'first', startedAt: 1 }],
  };
  let graph = { get: key => state[key] };
  let scoped = () => processHistory(graph, { projectId: 'one' });
  assert.equal(scoped().cards[0].projectId, 'one');
  assert.equal(scoped().runs.length, 1);
  assert.equal(card.projectId, undefined);
  state.workflowRuns.push({ cardId: card.id, sessionChatId: 'other', startedAt: 2 });
  assert.equal(scoped().cards.length, 0);
  card.projectId = 'one';
  assert.equal(scoped().cards.length, 1);
});
