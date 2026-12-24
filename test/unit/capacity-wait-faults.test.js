// A wait record never stops an admission, a start or a release, and a run's wait is closed after every restart and
// end. Agent Pool's answers and the write faults are injected.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { AdapterPool } from '../../src/node/adapters/pool.js';
import { attachBoardChatProjection } from '../../src/node/chat-events/board-projection.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';
import { createOperationRoutes } from '../../src/node/server/routes/operation-routes.js';
import { StateGraph } from '../../src/node/state-graph.js';

let dir;
let sg;
let chatId;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capacity-wait-faults-'));
  sg = new StateGraph({
    snapshotPath: path.join(dir, 'state.json'),
    walPath: path.join(dir, 'state.wal'),
    chatsDir: path.join(dir, 'chats'),
  });
  chatId = sg.createChat({ name: 'fixture' }, 'test').id;
});
afterEach(async () => {
  await sg.flushChatWrites();
  sg.flush();
  fs.rmSync(dir, { recursive: true, force: true });
});

let waits = () => sg.getChat(chatId).messages.filter(message => ['run_wait', 'card_wait'].includes(message.type));

function failWaitWrites() {
  let append = sg.appendChatEvent;
  sg.appendChatEvent = function appendOrFail(id, event, options) {
    if (['run_wait', 'card_wait'].includes(event.type)) throw new Error('fixture: no space left');
    return append.call(this, id, event, options);
  };
  return () => {
    sg.appendChatEvent = append;
  };
}

describe('faults of a wait record', () => {
  it('runs a direct request and releases its adapter although the wait cannot be written', async () => {
    let adapter = { type: 'claude', busy: false, run: async () => ({ response: 'done', runEvents: [] }) };
    let pool = new AdapterPool({});
    pool.acquire = () => adapter;
    pool.release = () => { adapter.released = (adapter.released ?? 0) + 1; };
    let asked = 0;
    let acquire = pool.acquireWhenAdmitted.bind(pool);
    pool.acquireWhenAdmitted = (type, options) => acquire(type, {
      ...options,
      recheckMs: 5,
      evaluate: () => asked++ % 2 ? { admitted: true } : { admitted: false, reason: 'host_memory', message: 'fixture', until: null, load: null },
    });
    let route = createOperationRoutes({ proxyManager: { adapterPool: pool, stateGraph: sg }, projectRoot: dir })['POST /api/adapter/run'];
    let run = async () => {
      let req = Object.assign(Readable.from([JSON.stringify({ type: 'claude', prompt: 'p', chatId })]), { headers: {}, method: 'POST' });
      let answer = {};
      await route(req, Object.assign(new EventEmitter(), {
        setHeader() {},
        writeHead: (status) => { answer.status = status; },
        end: (body) => { answer.body = String(body); },
      }));
      return answer;
    };
    let repair = failWaitWrites();
    let failed = await run();
    repair();
    assert.match(failed.body, /done/);
    assert.equal(adapter.released, 1);
    assert.equal(waits().length, 0);
    await run();
    assert.deepEqual(waits().map(event => event.status), ['ended']);
    pool.destroy();
  });

  it('routes task events and the end of a task although the wait cannot be written', () => {
    let { note, end } = openRouter();
    failWaitWrites();
    note(['host_cpu']);
    end('error');
    assert.equal(sg.get('tasks/task-1').status, 'error');
  });

  it('writes a card wait at the next commit when the first write failed', () => {
    let at = 100;
    let detach = attachBoardChatProjection(sg, { waitingOf: () => ({ reason: 'backoff', since: 100 }), now: () => at });
    let show = () => sg.commit([{ op: 'set', path: 'workflowCards/card-a', value: { id: 'card-a', entityRefs: { chatId } } }], 'test');
    let repair = failWaitWrites();
    show();
    assert.equal(waits().length, 0);
    repair();
    at = 200;
    show();
    detach();
    assert.deepEqual(waits().map(event => [event.status, event.ts]), [['waiting', 100]]);
  });

  for (let count of [1, 2, 3]) {
    it(`writes a card wait of ${count} phases at the next commit when the first write failed`, () => {
      let detach = attachBoardChatProjection(sg, { waitingOf: () => ({ reason: 'capacity', since: 100 }), now: () => 200 });
      let phases = Array.from({ length: count }, (_, index) => ({ reason: index % 2 ? 'host_cpu' : 'host_memory', at: 100 + index, until: index < count - 1 ? 101 + index : null }));
      sg.commit([{ op: 'set', path: 'workflowQueueEntries/admission-1', value: { cardId: 'card-a', capacityWait: { reason: 'host_cpu', since: 100, record: { startedAt: 100, endedAt: null, attempts: count, phases } } } }], 'test');
      let show = () => sg.commit([{ op: 'set', path: 'workflowCards/card-a', value: { id: 'card-a', lifecycle: 'queued', entityRefs: { chatId } } }], 'test');
      let repair = failWaitWrites();
      show();
      assert.equal(waits().length, 0);
      repair();
      show();
      detach();
      assert.deepEqual(waits().map(event => [event.status, event.ts, event.capacityWait.phases.length]), [['waiting', 100, count]]);
    });
  }
});

const START = 5000;

/** A router over the same state is what a Portal restart leaves; `eventSeq` is where Agent Pool numbers on. */
function openRouter(eventSeq = 0) {
  let seq = eventSeq;
  let router = new TaskRouter({
    stateGraph: sg,
    chatWsServer: { taskChatMap: new Map([['task-1', chatId]]), chatSubscriptions: new Map(), broadcastTaskEvent() {}, unsubscribe() {} },
    broadcastMonitor() {},
  });
  let send = (data, number = ++seq) => {
    let notification = { params: { taskId: 'task-1', type: 'event', data: { ts: START, seq: number, ...data } } };
    router.route(notification);
    return notification;
  };
  let record = (reasons, endedAt = null) => ({
    startedAt: START,
    endedAt,
    waiter: { kind: 'agent' },
    attempts: 1,
    phases: reasons.map((reason, index) => ({ reason, at: START + index, until: index < reasons.length - 1 ? START + index + 1 : endedAt, readings: {}, limit: null })),
  });
  return {
    router,
    send,
    note: (reasons, endedAt, number) => send({ type: 'message', role: 'system', content: '[WAIT] busy', capacityWait: record(reasons, endedAt) }, number),
    end: type => router.route({ params: { taskId: 'task-1', type, data: { error: 'fixture', response: 'ok' } } }),
  };
}

describe('the wait of an adopted task', () => {
  const REASONS = ['host_cpu', 'host_memory', 'concurrency'];
  for (let before of [1, 2, 3]) {
    let open = () => {
      let { note } = openRouter();
      for (let count = 1; count <= before; count += 1) note(REASONS.slice(0, count));
      assert.deepEqual(waits().map(event => event.status), ['waiting']);
    };

    it(`is closed by its admission after ${before} notes and a restart`, () => {
      open();
      let { note } = openRouter(1_000_000);
      note(REASONS.slice(0, before));
      note(REASONS.slice(0, before), 9000);
      assert.deepEqual(waits().map(event => [event.status, event.updatedTs]), [['ended', 9000]]);
    });

    for (let type of ['cancelled', 'error', 'done']) {
      it(`is closed when the task ends as ${type} after ${before} notes and a restart`, () => {
        open();
        openRouter(1_000_000).end(type);
        assert.deepEqual(waits().map(event => event.status), ['ended']);
        assert.ok(waits()[0].capacityWait.endedAt);
      });
    }

    it(`is closed by the work of the run after ${before} notes and a restart, also without its last note`, () => {
      open();
      openRouter().send({ type: 'tool_use', name: 'Read', id: 'tool-1' }, 50);
      assert.deepEqual(waits().map(event => event.status), ['ended']);
    });
  }

  it('drops a replayed event once more', () => {
    let first = openRouter();
    first.note(['host_cpu']);
    let count = () => sg.get('tasks/task-1').eventCount;
    assert.equal(count(), 1);
    let second = openRouter(1_000_000);
    second.note(['host_cpu'], null, 1);
    let sent = second.note(['host_cpu', 'host_memory']);
    second.router.route(sent);
    assert.equal(count(), 2);
    assert.equal(waits().length, 1);
  });
});
