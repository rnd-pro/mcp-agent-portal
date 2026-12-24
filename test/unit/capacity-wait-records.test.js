// Capacity waits of the Portal: one wait of a card or run is one chat event with the reason, readings and limit of
// each decision, its own owner and end, also over a restart; the runtime API lists the waits of a period. The clock
// and Agent Pool's answers are injected.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { listCapacityWaits } from '../../src/node/capacity-wait-list.js';
import { attachBoardChatProjection } from '../../src/node/chat-events/board-projection.js';
import { appendDirectWait } from '../../src/node/chat-events/direct-run.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { createRuntimeRoutes } from '../../src/node/server/api-routes-runtime.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';

const NOTE = 'Refused: fixture-private-text';
const LOAD = {
  cpuCount: 10,
  loadRatio1m: 1.8,
  availableMemoryBytes: 900 * 1024 * 1024,
  pressureLevel: 2,
  swapUsedPct: 40,
  runningTasks: 3,
  parallelLimit: 0,
  state: 'constrained',
};

function refusal(reason, limit = null, extra = {}) {
  return {
    isError: true,
    content: [{ type: 'text', text: NOTE }],
    structuredContent: {
      admission: {
        notStarted: true,
        reason,
        message: NOTE,
        until: null,
        retryAfterMs: null,
        load: LOAD,
        limit,
        ...extra,
      },
    },
  };
}

let dir;
let clock;
let sg;

function openGraph() {
  sg = new StateGraph({
    snapshotPath: path.join(dir, 'state.json'),
    walPath: path.join(dir, 'state.wal'),
    chatsDir: path.join(dir, 'chats'),
  });
  sg.load?.();
}

async function closeGraph() {
  await sg.flushChatWrites();
  sg.flush();
}

function waitsOf(chatId, type = 'card_wait') {
  return (sg.getChat(chatId)?.messages ?? []).filter(message => message.type === type);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capacity-wait-records-'));
  clock = 1_000_000;
  openGraph();
});
afterEach(async () => {
  await closeGraph();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('capacity waits of a board card', () => {
  let pool;
  let service;
  let board;
  let detach;
  let ids = 0;

  function start() {
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => clock,
      makeId: prefix => `${prefix}-${++ids}`,
      projectRoot: dir,
      proxyManager: {
        requestFromChild: async (server, _method, payload) => {
          if (payload?.name !== 'delegate_task') return { content: [{ type: 'text', text: '{"ok":true,"files":[]}' }] };
          pool.calls += 1;
          pool.seen?.();
          return pool.answer ?? { content: [{ type: 'text', text: `Started task ${String(pool.calls).padStart(8, '0')}-0000-4000-8000-000000000000` }] };
        },
        chatWsServer: { taskChatMap: new Map() },
      },
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
    board = service.ensureBoard();
    detach = attachBoardChatProjection(sg, {
      waitingOf: cardId => service.cardWaiting(cardId),
      now: () => clock,
    });
  }

  beforeEach(() => {
    pool = { answer: null, calls: 0 };
    start();
    service.updateWorkflowBoard({ patch: { automation: { globalParallelLimit: 99 } }, actor: 'test', reason: 'test' });
    service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { parallelLimit: 99 } }, actor: 'test', reason: 'test' });
  });
  afterEach(() => detach());

  async function restart() {
    detach();
    await closeGraph();
    openGraph();
    start();
  }

  function queuedCard(id) {
    let { card } = service.createOrUpdateCard({
      id,
      title: 'fixture-private-title',
      body: 'Work item.',
      columnId: 'ready',
      projectId: 'capacity',
      owner: 'orchestrator',
      provider: 'claude',
      model: 'claude-sonnet-5-5',
      acceptanceCriteria: ['Done'],
      actor: 'test',
    });
    service.enqueueWorkItem(service.ensureBoard(board.id), service.getCard(card.id), {});
    return card.id;
  }

  async function pass(ms = 1000) {
    clock += ms;
    await service.drainWorkflowQueue(board.id, {});
  }

  let chatOf = cardId => service.getCard(cardId).entityRefs.chatId;

  const LIMITS = {
    host_memory: { metric: 'available_mb', actual: 900, limit: 1024 },
    host_cpu: { metric: 'load_ratio', actual: 1.8, limit: 1.5 },
    host_processes: { metric: 'agents', actual: 3, limit: 3 },
    concurrency: { metric: 'agents', actual: 4, limit: 4 },
    group_capacity: { metric: 'group_agents', actual: 1, limit: 1 },
    queued: { metric: 'requests_ahead', actual: 2, limit: 1 },
    quota: null,
    cooldown: null,
  };
  for (let [reason, limit] of Object.entries(LIMITS)) {
    it(`keeps one record of a ${reason} wait with its readings, over a restart`, async () => {
      let cardId = queuedCard(`card-${reason}`);
      let until = limit ? null : clock + 3000;
      pool.answer = refusal(reason, limit, { until });
      await pass();
      let since = clock;
      await pass(500);
      await restart();
      await pass(3000);
      let [open, ...others] = waitsOf(chatOf(cardId));
      assert.equal(others.length, 0);
      assert.equal(open.status, 'waiting');
      pool.answer = null;
      await pass(60_000);
      assert.equal(service.getCard(cardId).lifecycle, 'running');

      let waits = waitsOf(chatOf(cardId));
      assert.equal(waits.length, 1);
      let [event] = waits;
      let wait = event.capacityWait;
      assert.equal(event.status, 'ended');
      assert.equal(event.details.waitOwner, 'host');
      assert.deepEqual([event.ts, wait.startedAt], [since, since]);
      assert.deepEqual([event.updatedTs, wait.endedAt, wait.phases[0].until], [clock, clock, clock]);
      assert.deepEqual(wait.waiter, { kind: 'card' });
      assert.equal(wait.attempts, limit ? 3 : 2, 'a known window is not asked again before its end');
      assert.equal(wait.phases.length, 1);
      assert.equal(wait.phases[0].reason, reason);
      assert.deepEqual(wait.phases[0].limit, limit ?? { metric: 'reset_at', actual: since, limit: until });
      assert.deepEqual(wait.phases[0].readings, {
        availableMb: 900,
        pressureLevel: 2,
        swapUsedPct: 40,
        loadRatio: 1.8,
        cpuCount: 10,
        runningAgents: 3,
      });
      assert.equal(JSON.stringify(waits).includes('fixture-private'), false);
    });
  }

  it('writes nothing for a repeated check, one phase for a new reason, and stays open during an attempt', async () => {
    let cardId = queuedCard('card-phases');
    pool.answer = refusal('host_memory', LIMITS.host_memory);
    await pass();
    let versions = new Set();
    let watch = () => versions.add(JSON.stringify(waitsOf(chatOf(cardId))));
    let during = [];
    pool.seen = () => during.push(waitsOf(chatOf(cardId)).map(event => event.status));
    sg.on('commit', watch);
    await pass();
    await pass();
    sg.off('commit', watch);
    assert.equal(versions.size, 1);
    assert.deepEqual(during, [['waiting'], ['waiting']]);
    pool.answer = refusal('host_cpu', LIMITS.host_cpu);
    await pass();
    let [event] = waitsOf(chatOf(cardId));
    assert.deepEqual(event.capacityWait.phases.map(phase => phase.reason), ['host_memory', 'host_cpu']);
    assert.equal(event.capacityWait.phases[0].until, event.capacityWait.phases[1].at);
  });

  it('splits the wait of a card held while it queued, and continues an entry of an older version', async () => {
    let cardId = queuedCard('card-held');
    pool.answer = refusal('host_cpu', LIMITS.host_cpu);
    await pass();
    let since = clock;
    // An entry written before the record existed.
    let entry = service.listQueueEntries(board.id)[0];
    let { record: _record, ...older } = entry.capacityWait;
    sg.commit([{ op: 'set', path: `workflowQueueEntries/${entry.admissionId}`, value: { ...entry, capacityWait: older } }], 'test');
    await pass();
    let { record } = service.listQueueEntries(board.id)[0].capacityWait;
    assert.deepEqual([record.startedAt, record.attempts], [since, 2]);
    pool.answer = refusal('host_memory', LIMITS.host_memory);
    await pass();

    let hold = (orchestratorBlock) => {
      clock += 1000;
      let card = sg.get(`workflowCards/${cardId}`);
      sg.commit([{ op: 'set', path: `workflowCards/${cardId}`, value: { ...card, metadata: { ...card.metadata, orchestratorBlock } } }], 'test');
      return clock;
    };
    let heldAt = hold({ cause: 'fixture', at: clock + 1000 });
    let resumedAt = hold(null);
    let waits = waitsOf(chatOf(cardId));
    assert.deepEqual(waits.map(wait => [wait.details.waitReason, wait.ts, wait.updatedTs ?? null]), [
      ['capacity', since, heldAt],
      ['guard', heldAt, resumedAt],
      ['capacity', resumedAt, null],
    ]);
    assert.equal(waits[0].capacityWait.attempts, 3);
    assert.deepEqual(waits[2].capacityWait.phases.map(phase => [phase.reason, phase.at]), [['host_memory', resumedAt]]);
  });

  it('records an explicit stage limit with the running and allowed count', async () => {
    service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { parallelLimit: 1 } }, actor: 'test', reason: 'test' });
    let first = queuedCard('card-first');
    await pass();
    assert.equal(service.getCard(first).lifecycle, 'running');
    let second = queuedCard('card-second');
    await pass();
    let entry = service.listQueueEntries(board.id).find(item => item.cardId === second);
    assert.equal(entry.capacityWait.record.phases[0].reason, 'concurrency');
    assert.deepEqual(entry.capacityWait.record.phases[0].limit, { metric: 'agents', actual: 1, limit: 1 });
  });
});

describe('waits of a card in its chats', () => {
  let waiting;
  let detach;

  function attach() {
    detach = attachBoardChatProjection(sg, {
      waitingOf: cardId => waiting.get(cardId) ?? null,
      now: () => clock,
    });
  }
  beforeEach(() => {
    waiting = new Map();
    attach();
  });
  afterEach(() => detach());

  function show(chatId, wait, at) {
    clock = at;
    waiting.set('card-a', wait);
    sg.commit([{ op: 'set', path: 'workflowCards/card-a', value: { id: 'card-a', entityRefs: { chatId } } }], 'test');
  }
  let spans = chatId => waitsOf(chatId).map(event => [event.details.waitReason, event.ts, event.status === 'ended' ? event.updatedTs : null]);
  let newChat = () => sg.createChat({ name: 'card' }, 'test').id;

  it('gives every run error wait of a card its own record', () => {
    let chatId = newChat();
    let failed = { reason: 'run_error', since: null, owner: 'daemon' };
    show(chatId, failed, 100);
    show(chatId, failed, 110);
    show(chatId, null, 120);
    show(chatId, failed, 120);
    show(chatId, null, 150);
    show(chatId, failed, 200);
    let events = waitsOf(chatId);
    assert.equal(new Set(events.map(event => event.key)).size, 3);
    assert.deepEqual(events.map(event => event.status), ['ended', 'ended', 'waiting']);
    assert.deepEqual([events[0].ts, events[0].updatedTs], [100, 120]);
    assert.deepEqual([events[2].ts], [200]);
  });

  it('continues an open run error wait written with the old key, then closes it', async () => {
    let chatId = newChat();
    sg.appendChatEvent(chatId, { key: 'wait:card-a:run_error:0', class: 'observed', kind: 'wait', type: 'card_wait', status: 'waiting', ts: 50, details: { waitReason: 'run_error' } });
    show(chatId, { reason: 'run_error', since: null }, 100);
    show(chatId, null, 130);
    assert.deepEqual(spans(chatId), [['run_error', 50, 130]]);
  });

  it('never lets a wait end after the next one began, or the next begin before that end', () => {
    let chatId = newChat();
    show(chatId, { reason: 'backoff', since: 100 }, 100);
    show(chatId, { reason: 'backoff', since: 100 }, 200);
    // The next wait began at 250 and was seen at 400.
    show(chatId, { reason: 'return', since: 250 }, 400);
    // One raised long ago only shows once the wait before it is over.
    show(chatId, { reason: 'human', since: 90 }, 500);
    show(chatId, null, 600);
    assert.deepEqual(spans(chatId), [['backoff', 100, 250], ['return', 250, 500], ['human', 500, 600]]);
  });

  it('records a wait again that comes back with the same start', () => {
    let chatId = newChat();
    let pending = { reason: 'return', since: 100 };
    show(chatId, pending, 110);
    show(chatId, null, 120);
    show(chatId, pending, 150);
    show(chatId, null, 160);
    assert.deepEqual(spans(chatId), [['return', 100, 120], ['return', 150, 160]]);
  });

  it('starts a record for a wait of the same reason that began later, also within one millisecond', () => {
    let chatId = newChat();
    show(chatId, { reason: 'backoff', since: 100 }, 100);
    show(chatId, { reason: 'backoff', since: 200 }, 200);
    show(chatId, null, 300);
    show(chatId, { reason: 'run_error', since: null }, 400);
    show(chatId, null, 400);
    show(chatId, { reason: 'run_error', since: null }, 400);
    assert.deepEqual(spans(chatId).slice(0, 2), [['backoff', 100, 200], ['backoff', 200, 300]]);
    assert.deepEqual(waitsOf(chatId).slice(2).map(event => event.status), ['ended', 'waiting']);
  });

  it('keeps a capacity wait open while a queued card shows no wait, until its queue entry goes', () => {
    let chatId = newChat();
    let entry = attempts => ({
      op: 'set',
      path: 'workflowQueueEntries/admission-1',
      value: { cardId: 'card-a', capacityWait: { record: { startedAt: 100, endedAt: null, attempts, phases: [{ reason: 'host_cpu', at: 100, until: null }] } } },
    });
    let write = (lifecycle, ops, at) => {
      clock = at;
      sg.commit([{ op: 'set', path: 'workflowCards/card-a', value: { id: 'card-a', lifecycle, entityRefs: { chatId } } }, ...ops], 'test');
    };
    waiting.set('card-a', { reason: 'capacity', since: 100 });
    write('queued', [entry(1)], 100);
    // A start attempt: its run is requested, so the board shows no wait, and someone edits the card.
    waiting.set('card-a', null);
    write('admitting', [], 150);
    assert.deepEqual(spans(chatId), [['capacity', 100, null]]);
    sg.commit([entry(4)], 'test');
    clock = 170;
    sg.commit([{ op: 'delete', path: 'workflowQueueEntries/admission-1' }], 'test');
    assert.deepEqual(spans(chatId), [['capacity', 100, 170]]);
    assert.equal(waitsOf(chatId)[0].capacityWait.attempts, 4, 'the last record of the entry closes the wait');
  });

  it('closes a wait in the chat where it began, also after a restart', async () => {
    let first = newChat();
    let second = newChat();
    let wait = { reason: 'backoff', since: 100 };
    sg.commit([{ op: 'set', path: 'workflowRuns/run-1', value: { id: 'run-1', cardId: 'card-a', chatId: first, updatedAt: 90 } }], 'test');
    show(first, wait, 100);
    show(second, wait, 200);
    detach();
    await closeGraph();
    openGraph();
    attach();
    show(second, wait, 300);
    show(second, null, 400);
    assert.deepEqual(spans(first), [['backoff', 100, 400]]);
    assert.deepEqual(spans(second), []);
  });

  it('closes the wait of a deleted card', () => {
    let chatId = newChat();
    show(chatId, { reason: 'backoff', since: 100 }, 100);
    clock = 180;
    sg.commit([{ op: 'delete', path: 'workflowCards/card-a' }], 'test');
    assert.deepEqual(spans(chatId), [['backoff', 100, 180]]);
  });
});

describe('capacity waits of a run and the list of a period', () => {
  let record = (startedAt, endedAt, reasons = ['host_cpu'], kind = 'agent') => ({
    startedAt,
    endedAt,
    waiter: { kind },
    attempts: 2,
    note: 'fixture-private',
    phases: reasons.map((reason, index) => ({
      reason,
      at: startedAt + index * 1000,
      until: index === reasons.length - 1 ? endedAt : startedAt + (index + 1) * 1000,
      readings: { loadRatio: 1.7 },
      limit: { metric: 'load_ratio', actual: 1.7, limit: 1.5 },
    })),
  });

  function routerFor(chatId) {
    let router = new TaskRouter({
      stateGraph: sg,
      chatWsServer: { taskChatMap: new Map([['task-1', chatId]]), chatSubscriptions: new Map(), broadcastTaskEvent() {}, unsubscribe() {} },
      broadcastMonitor() {},
    });
    let seq = 0;
    return capacityWait => router.route({
      params: { taskId: 'task-1', type: 'event', data: { type: 'message', role: 'system', content: '[WAIT] Host is busy.', seq: ++seq, capacityWait } },
    });
  }

  it('keeps one run wait over a restart and closes it with the time of its admission', () => {
    let chatId = sg.createChat({ name: 'run' }, 'test').id;
    routerFor(chatId)(record(5000, null));
    let note = routerFor(chatId);
    note(record(5000, null, ['host_cpu', 'host_memory']));
    note(record(5000, 9000, ['host_cpu', 'host_memory']));
    let events = waitsOf(chatId, 'run_wait');
    assert.equal(events.length, 1);
    assert.deepEqual([events[0].status, events[0].ts, events[0].updatedTs], ['ended', 5000, 9000]);
    assert.deepEqual(events[0].capacityWait.phases.map(phase => phase.reason), ['host_cpu', 'host_memory']);
    assert.equal(JSON.stringify(events).includes('fixture-private'), false);
  });

  it('records the wait of a direct run in its chat', () => {
    let chatId = sg.createChat({ name: 'direct' }, 'test').id;
    appendDirectWait(sg, chatId, record(5000, 9000));
    let [event] = waitsOf(chatId, 'run_wait');
    assert.deepEqual([event.status, event.ts, event.updatedTs], ['ended', 5000, 9000]);
    assert.equal(event.capacityWait.phases[0].reason, 'host_cpu');
  });

  function fill() {
    let chatId = sg.createChat({ name: 'card' }, 'test').id;
    let add = (key, type, ts, updatedTs, extra = {}) => sg.appendChatEvent(chatId, {
      key,
      class: 'observed',
      kind: 'wait',
      type,
      status: updatedTs ? 'ended' : 'waiting',
      ts,
      updatedTs,
      ...extra,
    });
    let card = { links: { cardId: 'card-a' }, details: { waitReason: 'capacity' } };
    add('w1', 'card_wait', 10_000, 100_000, { ...card, capacityWait: record(10_000, 100_000, ['host_cpu', 'host_memory'], 'card') });
    // Written before the form existed, with an end after the card's next wait.
    add('w2', 'card_wait', 200_000, 900_000, card);
    add('w3', 'card_wait', 230_000, 240_000, { ...card, details: { waitReason: 'return' } });
    add('w4', 'run_wait', 300_000, null, { taskId: 'task-1', capacityWait: record(300_000, null) });
    let operations = {
      read: () => ({ operations: { 'op-1': { leaseId: 'op-1', capacityWait: record(400_000, null, ['host_memory'], 'operation') } } }),
      history: () => [
        { leaseId: 'op-2', capacityWait: record(500_000, 501_000, ['host_memory'], 'operation') },
        { leaseId: 'op-3', capacityWait: null, waitReasons: ['host_cpu'], requestedAt: 510_000, queueMs: 4000 },
        { leaseId: 'op-4', capacityWait: null, waitReasons: [], requestedAt: 520_000, queueMs: 0 },
      ],
    };
    return operations;
  }

  it('lists the waits of a period by reason and length', async () => {
    let operations = fill();
    let list = await listCapacityWaits({ stateGraph: sg, operations, from: 0, to: 1_000_000, now: 1_000_000 });
    assert.deepEqual(list.waits.map(wait => [wait.kind, wait.id, wait.ms]), [
      ['agent', 'task-1', 700_000],
      ['operation', 'op-1', 600_000],
      ['card', 'card-a', 90_000],
      ['card', 'card-a', 30_000],
      ['operation', 'op-3', 4000],
      ['operation', 'op-2', 1000],
    ]);
    assert.deepEqual(list.byReason.map(item => [item.reason, item.waits, item.ms]), [
      ['host_cpu', 2, 701_000],
      ['host_memory', 3, 690_000],
      ['not_recorded', 2, 34_000],
    ]);
    assert.deepEqual(list.byLength, [
      { underMs: 60_000, waits: 3 },
      { underMs: 600_000, waits: 1 },
      { underMs: 3_600_000, waits: 2 },
      { underMs: null, waits: 0 },
    ]);
    let part = await listCapacityWaits({ stateGraph: sg, operations, from: 502_000, to: 509_000, now: 1_000_000 });
    assert.deepEqual(part.waits.map(wait => wait.id), ['task-1', 'op-1']);

    // Nothing was written to the chat in this later period: only a card that is still queued has its chat read.
    let from = Date.now() + 60_000;
    let later = () => listCapacityWaits({ stateGraph: sg, operations: { read: () => ({ operations: {} }), history: () => [] }, from, to: from + 1, now: from + 1 });
    assert.equal((await later()).waits.length, 0);
    let chatId = sg.listChats()[0].id;
    sg.commit([
      { op: 'set', path: 'workflowCards/card-a', value: { id: 'card-a', entityRefs: { chatId } } },
      { op: 'set', path: 'workflowQueueEntries/admission-1', value: { cardId: 'card-a' } },
    ], 'test');
    assert.deepEqual((await later()).waits.map(wait => wait.id), ['task-1']);
  });

  it('serves the list and refuses a wrong period', async () => {
    let route = createRuntimeRoutes({ proxyManager: null, projectRoot: dir, operations: fill(), stateGraph: () => sg })['GET /api/runtime/capacity-waits'];
    let ask = async (query) => {
      let answer = {};
      await route({ url: `/api/runtime/capacity-waits${query}` }, {
        writeHead: (status) => { answer.status = status; },
        end: (body) => { answer.body = JSON.parse(body); },
      });
      return answer;
    };
    let { status, body } = await ask('?from=0&to=1970-01-01T00:10:00Z');
    assert.equal(status, 200);
    assert.equal(body.to, 600_000);
    assert.equal(body.waits.length, 6);
    assert.equal((await ask('?from=yesterday')).status, 400);
    assert.equal((await ask('?from=20&to=10')).status, 400);
    assert.equal((await ask('')).body.waits.length, 2, 'without a period: the last 24 hours, open waits included');
  });
});
