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
    let older = { ...entry.capacityWait };
    delete older.record;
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

  it('starts a phase for a changed cause or limit of the same reason', async () => {
    let cardId = queuedCard('card-limit');
    for (let limit of [LIMITS.host_memory, { metric: 'swap_pct', actual: 95, limit: 90 }, { metric: 'swap_pct', actual: 95, limit: 80 }]) {
      pool.answer = refusal('host_memory', limit);
      await pass();
    }
    let [event] = waitsOf(chatOf(cardId));
    assert.deepEqual(event.capacityWait.phases.map(phase => [phase.limit.metric, phase.limit.limit]), [['available_mb', 1024], ['swap_pct', 90], ['swap_pct', 80]]);
  });

  it('starts a card whose stored record is malformed, and lists its wait from the queue entry', async () => {
    let cardId = queuedCard('card-malformed');
    pool.answer = refusal('host_cpu', LIMITS.host_cpu);
    await pass();
    let since = clock;
    let entry = service.listQueueEntries(board.id)[0];
    let store = capacityWait => sg.commit([{ op: 'set', path: `workflowQueueEntries/${entry.admissionId}`, value: { ...entry, capacityWait } }], 'test');
    store({ ...entry.capacityWait, record: { startedAt: 1 } });
    await pass();
    assert.equal(service.listQueueEntries(board.id)[0].capacityWait.record.startedAt, since);
    store({ ...entry.capacityWait, record: { startedAt: 1, attempts: 1, phases: [null] } });
    pool.answer = null;
    await pass();
    assert.equal(service.getCard(cardId).lifecycle, 'running');
  });

  it('lists the queued cards that have no chat, each wait once', async () => {
    let cards = ['card-1', 'card-2', 'card-3'].map(queuedCard);
    pool.answer = refusal('host_memory', LIMITS.host_memory);
    await pass();
    let since = clock;
    await pass(60_000);
    assert.equal(cards.filter(id => chatOf(id)).length, 1, 'only the first card was asked for');
    let operations = { read: () => ({ operations: {} }), waitHistory: () => ({ waits: [], completeFrom: null }) };
    let [entry] = service.listQueueEntries(board.id);
    sg.commit([{ op: 'set', path: 'workflowQueueEntries/left-over', value: { ...entry, admissionId: 'left-over', cardId: 'card-deleted' } }], 'test');
    let { waits } = await listCapacityWaits({ stateGraph: sg, operations, from: 0, to: clock, now: clock });
    assert.deepEqual(waits.map(wait => [wait.kind, wait.id, wait.startedAt, wait.ms, wait.end]).sort(), cards.map(id => ['card', id, since, 60_000, 'open']));
    assert.ok(waits.every(wait => wait.phases[0].reason === 'host_memory'));
  });

  describe('with a pause', () => {
    let list = async () => {
      let operations = { read: () => ({ operations: {} }), waitHistory: () => ({ waits: [], completeFrom: null }) };
      let { waits } = await listCapacityWaits({ stateGraph: sg, operations, from: 0, to: clock, now: clock });
      return Object.groupBy(waits.toSorted((a, b) => a.startedAt - b.startedAt), wait => wait.id);
    };
    let spans = waits => waits?.map(wait => [wait.startedAt, wait.endedAt, wait.end]);
    let pause = async (cardId, reason) => {
      clock += 5000;
      await service.controlWorkItem({ cardId, action: 'pause', actor: 'test', reason }, {});
      return clock;
    };
    let resume = (cardId, reason) => {
      clock += 5000;
      service.resumeWorkItem({ cardId, actor: 'test', reason }, {});
      return clock;
    };
    /** Two queued cards behind a host refusal: only the first is asked for and gets a chat. */
    async function waitingCards() {
      let cards = ['card-1', 'card-2'].map(queuedCard);
      pool.answer = refusal('host_memory', LIMITS.host_memory);
      await pass();
      return {
        withChat: cards.find(id => chatOf(id)),
        without: cards.find(id => !chatOf(id)),
        since: clock,
      };
    }

    it('ends the wait of a card without a chat at its pause and begins a new one after it', async () => {
      let { without, since } = await waitingCards();
      let pausedAt = await pause(without);
      await pass(60_000);
      let [first] = (await list())[without];
      assert.deepEqual(spans([first]), [[since, pausedAt, 'known']]);
      assert.deepEqual(first.phases.map(phase => [phase.reason, phase.at, phase.until]), [['host_memory', since, pausedAt]]);
      assert.equal((await list())[without].length, 1, 'no open wait while it is paused');
      let resumedAt = resume(without);
      assert.deepEqual(spans((await list())[without]), [[since, pausedAt, 'known'], [resumedAt, null, 'open']]);
      pool.answer = refusal('host_cpu', LIMITS.host_cpu);
      await pass(60_000);
      let after = (await list())[without].at(-1);
      assert.deepEqual(after.phases.map(phase => [phase.reason, phase.at]), [['host_memory', resumedAt], ['host_cpu', clock]]);
    });

    it('lists the part before the pause also when the card gets its chat after it', async () => {
      let { without, since } = await waitingCards();
      let pausedAt = await pause(without);
      let resumedAt = resume(without);
      let chatId = sg.createChat({ name: 'later' }, 'test').id;
      let card = sg.get(`workflowCards/${without}`);
      sg.commit([{ op: 'set', path: `workflowCards/${without}`, value: { ...card, entityRefs: { ...card.entityRefs, chatId } } }], 'test');
      assert.deepEqual(waitsOf(chatId).map(event => event.ts), [resumedAt]);
      assert.deepEqual(spans((await list())[without]), [[since, pausedAt, 'known'], [resumedAt, null, 'open']]);
    });

    it('holds the wait until the last of several pauses is lifted, and over a restart', async () => {
      let { without, since } = await waitingCards();
      let pausedAt = await pause(without, 'Paused by the owner.');
      await pause(without, 'Paused in the tracker.');
      resume(without, 'Paused by the owner.');
      await restart();
      assert.deepEqual(spans((await list())[without]), [[since, pausedAt, 'known']]);
      let resumedAt = resume(without, 'Paused in the tracker.');
      assert.deepEqual(spans((await list())[without]), [[since, pausedAt, 'known'], [resumedAt, null, 'open']]);
    });

    it('takes the pause of a card above for the cards below it, with and without a chat', async () => {
      let { withChat, without, since } = await waitingCards();
      let above = service.createOrUpdateCard({ id: 'card-above', title: 'Above', body: 'Work item.', columnId: 'backlog', projectId: 'capacity', owner: 'orchestrator', actor: 'test' }).card.id;
      sg.commit([withChat, without].map(id => ({ op: 'set', path: `workflowCards/${id}`, value: { ...sg.get(`workflowCards/${id}`), parentCardId: above } })), 'test');
      let pausedAt = await pause(above);
      for (let id of [withChat, without]) assert.deepEqual(spans((await list())[id]), [[since, pausedAt, 'known']], id);
      let resumedAt = resume(above);
      for (let id of [withChat, without]) assert.deepEqual(spans((await list())[id]), [[since, pausedAt, 'known'], [resumedAt, null, 'open']], id);
    });

    it('does not show a paused card as waiting when the journal lacks the pause', async () => {
      let { without, since } = await waitingCards();
      let card = sg.get(`workflowCards/${without}`);
      sg.commit([{ op: 'set', path: `workflowCards/${without}`, value: { ...card, blockers: ['Paused by the owner.'] } }], 'test');
      assert.deepEqual(spans((await list())[without]), [[since, null, 'unknown']]);
    });

    it('names no time for the end of a pause that the journal lacks, whatever is written to the card later', async () => {
      let { without, since } = await waitingCards();
      let pausedAt = await pause(without);
      clock += 5000;
      let card = sg.get(`workflowCards/${without}`);
      sg.commit([{ op: 'set', path: `workflowCards/${without}`, value: { ...card, blockers: [], updatedAt: clock } }], 'test');
      let expected = [[since, pausedAt, 'known'], [pausedAt, null, 'unknown']];
      assert.deepEqual(spans((await list())[without]), expected);
      clock += 5000;
      sg.commit([{ op: 'set', path: `workflowCards/${without}`, value: { ...sg.get(`workflowCards/${without}`), updatedAt: clock } }], 'test');
      assert.deepEqual(spans((await list())[without]), expected);
      // The next refusal with another reason proves that the card waits again.
      pool.answer = refusal('host_cpu', LIMITS.host_cpu);
      sg.commit([{ op: 'set', path: `workflowCards/${without}`, value: { ...sg.get(`workflowCards/${without}`), recoveryFlags: [] } }], 'test');
      await pass(60_000);
      assert.deepEqual(spans((await list())[without]), [[since, pausedAt, 'known'], [clock, null, 'open']]);
    });

    const HOLDS = {
      'a question to a person': at => ({ escalation: { kind: 'needs_human', firstAt: at, lastAt: at } }),
      'a stop for the orchestrator': at => ({ orchestratorBlock: { at, detail: 'fixture' } }),
      'a stage that waits for the owner': at => ({ awaitingHuman: { stage: 'ready', at } }),
    };
    for (let [name, metadataOf] of Object.entries(HOLDS)) {
      it(`ends the wait of a card without a chat at ${name}`, async () => {
        let { without, since } = await waitingCards();
        let hold = (metadata) => {
          let card = sg.get(`workflowCards/${without}`);
          sg.commit([{ op: 'set', path: `workflowCards/${without}`, value: { ...card, metadata: { ...card.metadata, ...metadata } } }], 'test');
        };
        clock += 5000;
        let heldAt = clock;
        hold(metadataOf(heldAt));
        await pass(60_000);
        await pass(60_000);
        assert.deepEqual(spans((await list())[without]), [[since, heldAt, 'known']]);
        hold(metadataOf(undefined));
        let [wait] = (await list())[without];
        assert.deepEqual([wait.end, wait.ms], ['unknown', null], 'without the time of the hold');
        hold(metadataOf(since - 1));
        assert.equal((await list())[without][0].end, 'unknown', 'a time before the wait does not fit');
      });
    }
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
    assert.deepEqual(entry.capacityWait.record.phases[0].limit, { metric: 'stage_agents', actual: 1, limit: 1 });
    service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { parallelLimit: 99 } }, actor: 'test', reason: 'test' });
    service.updateWorkflowBoard({ patch: { automation: { globalParallelLimit: 1 } }, actor: 'test', reason: 'test' });
    await pass();
    entry = service.listQueueEntries(board.id).find(item => item.cardId === second);
    assert.deepEqual(entry.capacityWait.record.phases.map(phase => phase.limit.metric), ['stage_agents', 'board_agents'], 'the board limit is a new phase');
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

  it('records the next wait although the end of the one before could not be written', () => {
    let chatId = newChat();
    show(chatId, { reason: 'backoff', since: 100 }, 100);
    let append = sg.appendChatEvent;
    sg.appendChatEvent = function appendUnlessEnd(id, event, options) {
      if (event.status === 'ended') throw new Error('fixture: no space left');
      return append.call(this, id, event, options);
    };
    show(chatId, { reason: 'guard', since: 200 }, 200);
    sg.appendChatEvent = append;
    assert.deepEqual(spans(chatId), [['backoff', 100, null], ['guard', 200, null]]);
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

  it('takes up only the open wait of the same task after a restart', () => {
    let chatId = sg.createChat({ name: 'run' }, 'test').id;
    let add = (taskId, status, ts) => sg.appendChatEvent(chatId, { key: `${taskId}|wait:${ts}`, class: 'observed', kind: 'wait', type: 'run_wait', taskId, status, ts, updatedTs: status === 'ended' ? ts + 1 : undefined, summary: 'fixture' });
    add('task-1', 'ended', 1000);
    add('task-2', 'waiting', 2000);
    let before = JSON.stringify(waitsOf(chatId, 'run_wait'));
    let router = new TaskRouter({
      stateGraph: sg,
      chatWsServer: { taskChatMap: new Map([['task-1', chatId]]), chatSubscriptions: new Map(), broadcastTaskEvent() {}, unsubscribe() {} },
      broadcastMonitor() {},
    });
    router.route({ params: { taskId: 'task-1', type: 'event', data: { type: 'message', role: 'assistant', content: 'Work.', seq: 1 } } });
    router._endStreamState(chatId, 'task-1');
    assert.equal(JSON.stringify(waitsOf(chatId, 'run_wait')), before);
  });

  it('reads the older chats of queued cards and waiting tasks, and counts the chats it cannot read', async () => {
    let ids = ['earlier run', 'waiting task', 'other'].map(name => sg.createChat({ name }, 'test').id);
    let add = (chatId, extra) => sg.appendChatEvent(chatId, { key: 'w', class: 'observed', kind: 'wait', status: 'waiting', ts: 1000, ...extra });
    add(ids[0], { type: 'card_wait', links: { cardId: 'card-a' }, details: { waitReason: 'capacity' } });
    add(ids[1], { type: 'run_wait', taskId: 'task-1' });
    sg.commit([
      { op: 'set', path: 'workflowCards/card-a', value: { id: 'card-a' } },
      { op: 'set', path: 'workflowQueueEntries/admission-1', value: { cardId: 'card-a' } },
      { op: 'set', path: 'workflowRuns/run-1', value: { id: 'run-1', cardId: 'card-a', chatId: ids[0] } },
      { op: 'set', path: 'tasks/task-1', value: { chatId: ids[1] } },
    ], 'test');
    let operations = { read: () => ({ operations: {}, waiters: { w: { taskId: 'task-1' } } }), waitHistory: () => ({ waits: [], completeFrom: null }) };
    let from = Date.now() + 60_000;
    let list = () => listCapacityWaits({ stateGraph: sg, operations, from, to: from + 1, now: from + 1 });
    assert.deepEqual((await list()).waits.map(wait => [wait.id, wait.end]).sort(), [['card-a', 'open'], ['task-1', 'open']]);
    let fact = sg.chatFact;
    sg.chatFact = function failFirst(id, ...rest) {
      if (id === ids[0]) throw new Error('fixture: damaged chat');
      return fact.call(this, id, ...rest);
    };
    let { waits, sources } = await list();
    assert.deepEqual(waits.map(wait => wait.id), ['task-1']);
    assert.equal(sources.find(item => item.source === 'chats').unreadable, 1);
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
      read: () => ({
        waiters: { 'task-1': { taskId: 'task-1' } },
        operations: { 'op-1': { leaseId: 'op-1', state: 'waiting', capacityWait: record(400_000, null, ['host_memory'], 'operation') } },
      }),
      waitHistory: () => ({
        completeFrom: 450_000,
        waits: [
          { leaseId: 'op-2', startedAt: 500_000, endedAt: 501_000, capacityWait: record(500_000, 501_000, ['host_memory'], 'operation') },
          { leaseId: 'op-3', startedAt: 510_000, endedAt: 514_000, capacityWait: null },
        ],
      }),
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
    assert.deepEqual(list.sources, [
      { source: 'chats', completeFrom: null, except: ['deleted_chats'], unreadable: 0 },
      { source: 'queue', completeFrom: null },
      { source: 'operations', completeFrom: 450_000 },
    ]);
    assert.ok(list.notCovered.includes('pool_schedules') && list.notCovered.includes('telegram_replies') && list.notCovered.includes('cleared_holds'));
    let part = await listCapacityWaits({ stateGraph: sg, operations, from: 502_000, to: 509_000, now: 1_000_000 });
    assert.deepEqual(part.waits.map(wait => wait.id), ['task-1', 'op-1']);

    // Nothing was written to the chat in this later period: only a card that is still queued has its chat read.
    let from = Date.now() + 60_000;
    let later = () => listCapacityWaits({ stateGraph: sg, operations: { read: () => ({ operations: {}, waiters: { w: { taskId: 'task-1' } } }), waitHistory: () => ({ waits: [], completeFrom: null }) }, from, to: from + 1, now: from + 1 });
    assert.equal((await later()).waits.length, 0);
    let chatId = sg.listChats()[0].id;
    sg.commit([
      { op: 'set', path: 'workflowCards/card-a', value: { id: 'card-a', entityRefs: { chatId } } },
      { op: 'set', path: 'workflowQueueEntries/admission-1', value: { cardId: 'card-a' } },
    ], 'test');
    assert.deepEqual((await later()).waits.map(wait => wait.id), ['task-1']);
  });

  it('shows an open record of a card or run that waits no longer as ended at an unknown time, last', async () => {
    let chatId = sg.createChat({ name: 'old' }, 'test').id;
    let add = (key, type, ts, extra) => sg.appendChatEvent(chatId, { key, class: 'observed', kind: 'wait', type, status: 'waiting', ts, ...extra });
    add('w1', 'card_wait', 1000, { links: { cardId: 'card-done' }, details: { waitReason: 'capacity' } });
    add('w2', 'run_wait', 2000, { taskId: 'task-gone', capacityWait: record(2000, null, ['host_cpu', 'host_memory']) });
    add('w3', 'run_wait', 900_000, { taskId: 'task-1', capacityWait: record(900_000, null) });
    sg.commit([{ op: 'set', path: 'workflowCards/card-done', value: { id: 'card-done', lifecycle: 'done', entityRefs: { chatId } } }], 'test');
    let operations = {
      read: () => ({
        waiters: { 'task-1': { taskId: 'task-1' } },
        operations: { 'op-1': { leaseId: 'op-1', state: 'waiting', holderLost: { at: 905_000 }, capacityWait: record(900_000, null, ['host_cpu'], 'operation') } },
      }),
      waitHistory: () => ({ waits: [], completeFrom: null }),
    };
    let { waits, byReason, byLength } = await listCapacityWaits({ stateGraph: sg, operations, from: 0, to: 1_000_000, now: 1_000_000 });
    assert.deepEqual(waits.map(wait => [wait.id, wait.end, wait.endedAt, wait.ms]), [
      ['task-1', 'open', null, 100_000],
      ['op-1', 'known', 905_000, 5000],
      ['card-done', 'unknown', null, null],
      ['task-gone', 'unknown', null, null],
    ]);
    assert.deepEqual(byReason.map(item => [item.reason, item.waits, item.ms]), [['host_cpu', 3, 106_000], ['host_memory', 1, 0], ['not_recorded', 1, 0]]);
    assert.equal(byLength.reduce((sum, item) => sum + item.waits, 0), 2);
  });

  it('counts the wait of a queue entry once when a pause split it in the chat', async () => {
    let chatId = sg.createChat({ name: 'split' }, 'test').id;
    let add = (ts, updatedTs) => sg.appendChatEvent(chatId, {
      key: `wait:card-a:capacity:${ts}`,
      class: 'observed',
      kind: 'wait',
      type: 'card_wait',
      status: updatedTs ? 'ended' : 'waiting',
      ts,
      updatedTs,
      links: { cardId: 'card-a' },
      details: { waitReason: 'capacity' },
      capacityWait: record(ts, updatedTs, ['host_cpu'], 'card'),
    });
    // The first part began a moment after the entry's record, the second after the pause.
    add(101, 200);
    add(300, null);
    sg.commit([
      { op: 'set', path: 'workflowCards/card-a', value: { id: 'card-a', lifecycle: 'queued', entityRefs: { chatId } } },
      { op: 'set', path: 'workflowQueueEntries/admission-1', value: { cardId: 'card-a', capacityWait: { since: 100, record: record(100, null, ['host_cpu'], 'card') } } },
    ], 'test');
    let operations = { read: () => ({ operations: {} }), waitHistory: () => ({ waits: [], completeFrom: null }) };
    let { waits } = await listCapacityWaits({ stateGraph: sg, operations, from: 0, to: 1000, now: 1000 });
    assert.deepEqual(waits.map(wait => [wait.startedAt, wait.end, wait.ms]), [[300, 'open', 700], [101, 'known', 99]]);
  });

  describe('split by pauses', () => {
    let list = async (waits = []) => {
      let operations = { read: () => ({ operations: {} }), waitHistory: () => ({ waits, completeFrom: null }) };
      let result = await listCapacityWaits({ stateGraph: sg, operations, from: 0, to: 1000, now: 1000 });
      return result.waits.toSorted((a, b) => a.startedAt - b.startedAt);
    };
    let spans = waits => waits.map(wait => [wait.startedAt, wait.endedAt, wait.end]);
    let card = (id, extra) => ({ op: 'set', path: `workflowCards/${id}`, value: { id, lifecycle: 'queued', updatedAt: 950, ...extra } });
    let control = (cardId, action, createdAt) => ({ op: 'set', path: `workflowTransitions/${cardId}-${createdAt}`, value: { id: `${cardId}-${createdAt}`, cardId, createdAt, sideEffects: [{ control: action }] } });
    let entry = capacityWait => ({ op: 'set', path: 'workflowQueueEntries/admission-1', value: { cardId: 'card-a', capacityWait: { reason: 'host_cpu', since: capacityWait.startedAt, record: capacityWait } } });
    let phase = (reason, at, until) => ({ reason, at, until, readings: {}, limit: null });
    let chatWait = (chatId, ts, updatedTs) => sg.appendChatEvent(chatId, { key: `w:${ts}`, class: 'observed', kind: 'wait', type: 'card_wait', status: updatedTs ? 'ended' : 'waiting', ts, updatedTs, links: { cardId: 'card-a' }, details: { waitReason: 'capacity' }, capacityWait: record(ts, updatedTs, ['host_cpu'], 'card') });

    it('gives each part its own phases, and the attempts to the last one', async () => {
      let phases = [phase('host_cpu', 100, 900), phase('host_memory', 900, null)];
      sg.commit([card('card-a'), entry({ ...record(100, null, [], 'card'), attempts: 7, phases }), control('card-a', 'pause', 200), control('card-a', 'resume', 800)], 'test');
      let waits = await list();
      assert.deepEqual(spans(waits), [[100, 200, 'known'], [800, null, 'open']]);
      assert.deepEqual(waits.map(wait => [wait.attempts, wait.phases.map(item => [item.reason, item.at, item.until])]), [
        [null, [['host_cpu', 100, 200]]],
        [7, [['host_cpu', 800, 900], ['host_memory', 900, null]]],
      ]);
    });

    it('joins the pauses of a card and of the one above it', async () => {
      sg.commit([
        card('above'), card('card-a', { parentCardId: 'above' }), entry(record(100, null, ['host_cpu'], 'card')),
        control('above', 'pause', 200), control('card-a', 'pause', 300), control('card-a', 'resume', 400), control('above', 'resume', 800),
      ], 'test');
      assert.deepEqual(spans(await list()), [[100, 200, 'known'], [800, null, 'open']]);
    });

    it('ends a recorded wait at a pause that outlasts it, and leaves an unknown end alone', async () => {
      let chatId = sg.createChat({ name: 'paused' }, 'test').id;
      chatWait(chatId, 100, 500);
      sg.commit([card('card-a', { lifecycle: 'done' }), control('card-a', 'pause', 200), control('card-a', 'resume', 800)], 'test');
      assert.deepEqual(spans(await list()), [[100, 200, 'known']]);
      chatWait(chatId, 150, null);
      assert.deepEqual(spans(await list()).at(-1), [150, null, 'unknown']);
    });

    it('ends the wait of an entry while its card rests in a column that waits for a person', async () => {
      let move = (toColumnId, fromColumnId, createdAt, status = 'accepted') => ({ op: 'set', path: `workflowTransitions/move-${createdAt}`, value: { id: `move-${createdAt}`, cardId: 'card-a', boardId: 'board', fromColumnId, toColumnId, status, createdAt } });
      let board = { op: 'set', path: 'workflowBoards/board', value: { id: 'board', columns: [{ id: 'ready' }, { id: 'ask', automation: { action: 'await_human' } }, { id: 'publish', automation: { action: 'publish' } }] } };
      let at = columnId => card('card-a', { boardId: 'board', columnId });
      sg.commit([board, at('ask'), entry(record(100, null, ['host_cpu'], 'card')), move('ask', 'ready', 150, 'blocked'), move('ask', 'ask', 160)], 'test');
      assert.deepEqual(spans(await list()), [[100, null, 'unknown']], 'nothing says when it came there');
      sg.commit([move('ask', 'ready', 200)], 'test');
      assert.deepEqual(spans(await list()), [[100, 200, 'known']]);
      sg.commit([at('ready')], 'test');
      assert.deepEqual(spans(await list()), [[100, 200, 'known'], [200, null, 'unknown']], 'the way back is not recorded');
      sg.commit([move('ready', 'ask', 300)], 'test');
      assert.deepEqual(spans(await list()), [[100, 200, 'known'], [300, null, 'open']]);
      sg.commit([at('other'), move('other', 'ready', 350)], 'test');
      assert.deepEqual(spans(await list()), [[100, 200, 'known'], [300, null, 'open']]);
      sg.commit([at('publish'), move('publish', 'other', 400)], 'test');
      assert.deepEqual(spans(await list()), [[100, 200, 'known'], [300, 400, 'known']]);
    });

    it('takes a refusal after a pause without a recorded end as its end, until the next hold', async () => {
      let phases = [phase('host_cpu', 100, 200), phase('host_memory', 200, 300), phase('host_cpu', 300, null)];
      let write = (extra) => sg.commit([card('card-a', extra), entry({ ...record(100, null, [], 'card'), phases }), control('card-a', 'pause', 200)], 'test');
      write({});
      assert.deepEqual(spans(await list()), [[100, 200, 'known'], [300, null, 'open']], 'a refusal at the time of the pause was before it');
      write({ metadata: { orchestratorBlock: { at: 400, detail: 'fixture' } } });
      assert.deepEqual(spans(await list()), [[100, 200, 'known'], [300, 400, 'known']]);
    });

    it('counts no length after a pause without a recorded end, but all of a wait that began later', async () => {
      let chatId = sg.createChat({ name: 'below' }, 'test').id;
      chatWait(chatId, 100, 500);
      sg.commit([card('above'), card('card-a', { parentCardId: 'above' }), control('above', 'pause', 200)], 'test');
      assert.deepEqual(spans(await list()), [[100, 200, 'known'], [200, null, 'unknown']]);
      let operations = { read: () => ({ operations: {} }), waitHistory: () => ({ waits: [], completeFrom: null }) };
      let { byReason } = await listCapacityWaits({ stateGraph: sg, operations, from: 0, to: 1000, now: 1000 });
      assert.deepEqual(byReason, [{ reason: 'host_cpu', waits: 2, ms: 100 }]);
      let inPeriod = async (from, to) => (await listCapacityWaits({ stateGraph: sg, operations, from, to, now: 1000 })).waits;
      assert.deepEqual(spans(await inPeriod(400, 1000)), [[200, null, 'unknown']], 'the recorded end of the wait lies in the period');
      assert.deepEqual(await inPeriod(800, 1000), [], 'the wait was over before the period');
      sg.appendChatEvent(chatId, { key: 'older', class: 'observed', kind: 'wait', type: 'card_wait', status: 'ended', ts: 600, updatedTs: 700, links: { cardId: 'card-a' }, details: { waitReason: 'capacity' } });
      assert.deepEqual(spans(await list()).at(-1), [600, 700, 'known']);
    });

    it('does not show the wait of an entry as open below a paused card without a journal entry', async () => {
      let wait = entry(record(100, null, ['host_cpu'], 'card'));
      wait.value.capacityWait.since = 150;
      sg.commit([card('above'), card('card-a', { parentCardId: 'above' }), wait], 'test');
      assert.deepEqual(spans(await list()), [[100, null, 'open']], 'the time of the wait itself is no hold');
      sg.commit([card('above', { blockers: ['Paused by the owner.'] })], 'test');
      assert.deepEqual(spans(await list()), [[100, null, 'unknown']]);
    });

    it('does not count an entry whose card is no longer queued', async () => {
      sg.commit([card('card-a', { lifecycle: 'idle' }), entry(record(100, null, ['host_cpu'], 'card'))], 'test');
      assert.deepEqual(spans(await list()), [[100, null, 'unknown']]);
    });

    it('takes the wait of an entry from its chat only when they overlap', async () => {
      let chatId = sg.createChat({ name: 'run' }, 'test').id;
      chatWait(chatId, 100, 200);
      sg.commit([card('card-a'), entry(record(300, null, ['host_cpu'], 'card'))], 'test');
      assert.deepEqual(spans(await list()), [[100, 200, 'known'], [300, null, 'open']]);
      chatWait(chatId, 250, null);
      assert.deepEqual(spans(await list()), [[100, 200, 'known'], [250, null, 'open']]);
    });

    it('shows a finished operation of an older version without the end of its wait as unknown', async () => {
      assert.deepEqual(spans(await list([{ leaseId: 'op-1', startedAt: 100, endedAt: null, capacityWait: null }])), [[100, null, 'unknown']]);
    });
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
