import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { applyViewOperations } from '../../src/iso/portal-view.js';
import { createViewPublisher } from '../../src/node/proxy/portal-views.js';
import { createPortalMux } from '../../src/node/proxy/portal-mux.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { browserOps, browserPath, browserSnapshot } from '../../src/node/proxy/browser-state.js';
import { createChatRunRoute } from '../../src/node/server/routes/chat-run.js';
import { createViewSource } from '../../web/services/portal-client.js';
import { createPortalTransport } from '../../web/services/portal-transport.js';

function counts(unseen) {
  return { counts: { A: { unseen, running: 0, decision: 0, error: 0 } } };
}

async function listen(t, handler) {
  let server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { server, url: 'http://127.0.0.1:' + server.address().port };
}

test('one authorized socket resumes scoped readers and clears the mirror on revocation', { timeout: 7000 }, async t => {
  let { server, url } = await listen(t);
  let identity = 'window';
  let publish;
  let subscribers = 0;
  let graph = new EventEmitter();
  let mux = createPortalMux({
    identityFor: () => identity, graph, proxy: {},
    sources: {
      workspace(source) {
        subscribers++;
        publish = source.publish;
        publish(counts(1));
        return () => subscribers--;
      },
    },
  });
  server.on('upgrade', mux.upgrade);
  t.after(() => mux.close());
  let sockets = [];
  let frames = [];
  let transport = createPortalTransport({
    retry: () => 10,
    socket() {
      let ws = new WebSocket(url.replace('http:', 'ws:'));
      ws.on('message', raw => frames.push(JSON.parse(raw)));
      sockets.push(ws);
      return ws;
    },
  });
  let source = createViewSource(transport, { view: 'workspace' });
  let changes = new EventEmitter();
  let stop = source.subscribe((data, meta) => changes.emit(data ? 'data' : 'empty', data, meta),
    error => changes.emit('failure', error));
  t.after(stop);
  let [initial, position] = await once(changes, 'data');
  assert.deepEqual(initial, counts(1));
  let duplicate = source.subscribe(() => {});
  duplicate();
  let denied = new Promise(resolve => {
    let cancel = transport.subscribe('state', { view: 'workspace', path: 'tasks' }, {
      error: error => {
        cancel();
        resolve(error.message);
      },
    });
  });
  assert.equal(await denied, 'View unavailable');
  assert.equal(sockets.length, 1);
  publish(counts(1));
  let lost = once(changes, 'empty');
  sockets[0].terminate();
  await lost;
  assert.equal(source.getSnapshot(), null);
  publish(counts(2));
  let [updated, revision] = await once(changes, 'data');
  assert.deepEqual(updated, counts(2));
  assert.equal(revision.epoch, position.epoch);
  assert.equal(revision.cursor, position.cursor + 1);
  assert.equal(frames.filter(frame => frame.payload?.kind === 'snapshot').length, 1);
  assert.equal(subscribers, 1);

  let failure = once(changes, 'failure');
  identity = null;
  publish(counts(3));
  let [error] = await failure;
  assert.match(error.message, /Access expired/);
  assert.equal(source.getSnapshot(), null);
  assert.ok(!JSON.stringify(frames).includes('"unseen":3'));
  identity = 'another-window';
  let fresh = createViewSource(transport, { view: 'workspace' });
  let visit = once(changes, 'fresh');
  t.after(fresh.subscribe(data => { if (data) changes.emit('fresh'); }));
  await visit;
  assert.equal(source.getSnapshot(), null);
  mux.close();
  assert.equal(subscribers, 0);
});

test('an invalid batch never publishes its valid prefix or lets a retired stream update the next visit', () => {
  let old = counts(1);
  let ops = [{ type: 'counts', projectId: 'A', value: counts(2).counts.A }, { type: 'unknown' }];
  assert.throws(() => applyViewOperations('workspace', old, ops));
  assert.deepEqual(old, counts(1));

  let board = { ...old, board: { columns: [{ id: 'todo', cards: [] }] } };
  for (let orphan of [{ type: 'card', value: { id: 'lost' } }, { type: 'column', metadata: { id: 'lost' }, ids: [] }]) {
    assert.throws(() => applyViewOperations('workspace', board, [ops[0], orphan]), /Orphan/);
  }
  assert.deepEqual(board.counts, old.counts);

  let messages = [];
  let socket = { readyState: 1, send: text => messages.push(JSON.parse(text)), close() {} };
  let carrier = createPortalTransport({ socket: () => socket });
  let send = message => socket.onmessage({ data: JSON.stringify(message) });
  let source = createViewSource(carrier, { view: 'workspace' });
  let stop = source.subscribe(() => {});
  send({ type: 'ready', serverEpoch: 'server', connectionId: 'connection' });
  let first = messages[0].streamId;
  let snapshot = { kind: 'snapshot', epoch: 'e', cursor: 1, data: old };
  send({ type: 'item', streamId: first, payload: snapshot });
  let delta = { kind: 'delta', epoch: 'e', base: 1, next: 2, tx: 'tx', ops };
  send({ type: 'item', streamId: first, payload: delta });
  assert.equal(source.getSnapshot(), null);
  let replacement = messages.at(-1);
  assert.notEqual(replacement.streamId, first);
  assert.equal(replacement.resume, undefined);
  send({ type: 'item', streamId: first, payload: snapshot });
  assert.equal(source.getSnapshot(), null);
  send({ type: 'item', streamId: replacement.streamId, payload: { ...snapshot, data: counts(3) } });
  assert.deepEqual(source.getSnapshot(), counts(3));
  send({ type: 'item', streamId: replacement.streamId, payload: { ...snapshot, cursor: 0 } });
  assert.equal(source.getSnapshot(), null);
  assert.notEqual(messages.at(-1).streamId, replacement.streamId);
  stop();
});

test('a detached board only returns after verification of this identity, filter and current projection', t => {
  let active = 0;
  let state = { ...counts(1), board: { columns: [{ id: 'todo', cards: [{ id: 'card' }] }] } };
  let sources = {
    workspace({ publish }) {
      active++;
      publish(state);
      return () => active--;
    },
  };
  let publisher = createViewPublisher({ graph: {}, proxy: {}, sources });
  t.after(() => publisher.close());
  let params = { view: 'workspace', board: true, projectId: 'A' };
  let read = (identity, filter, resume) => {
    let result;
    let stop = publisher.open(identity, filter, resume, payload => { result = payload; }, assert.fail);
    assert.equal(active, 1);
    stop(true);
    assert.equal(active, 0);
    return result;
  };
  let first = read('window', params);
  let resume = { validator: first.validator };
  let second = read('window', params, resume);
  assert.equal(second.kind, 'confirmed');
  assert.equal(second.validator, first.validator);
  assert.notEqual(second.epoch, first.epoch);
  assert.equal(Object.hasOwn(second, 'data'), false);
  assert.equal(read('other', params, resume).kind, 'snapshot');
  assert.equal(read('window', { ...params, projectId: 'B' }, resume).kind, 'snapshot');
  assert.equal(read('window', params, { ...resume, epoch: first.epoch, cursor: first.cursor }).kind, 'snapshot');
  state.counts = counts(2).counts;
  let changed = read('window', params, resume);
  assert.equal(changed.kind, 'snapshot');
  assert.deepEqual(changed.data, state);
  publisher.close();
  publisher = createViewPublisher({ graph: {}, proxy: {}, sources });
  assert.equal(read('window', params, { validator: changed.validator }).kind, 'snapshot');
});

test('unconfirmed, expired and invalidated board copies cannot reach a returning reader', t => {
  let cache = new Map();
  t.after(() => { for (let item of cache.values()) clearTimeout(item.timer); });
  let reader;
  let transport = { subscribe(channel, params, options) { reader = options; return () => {}; } };
  let filter = { view: 'workspace', board: true, projectId: 'A' };
  let snapshot = { kind: 'snapshot', epoch: 'old', cursor: 2, validator: 'token',
    data: { ...counts(1), board: { columns: [] } } };
  let confirmed = { kind: 'confirmed', epoch: 'new', cursor: 1, validator: 'token' };
  let visible = [];
  let visit = () => createViewSource(transport, filter, cache).subscribe(view => visible.push(view));
  let stop = visit();
  reader.receive(snapshot);
  visible.pop().counts.A.unseen = 42;
  stop();
  stop = visit();
  assert.deepEqual(reader.cursor(), { validator: 'token' });
  assert.deepEqual(visible, []);
  reader.receive(confirmed);
  assert.equal(visible.pop().counts.A.unseen, 1);
  assert.deepEqual(reader.cursor(), { epoch: 'new', cursor: 1 });
  stop();
  stop = visit();
  assert.equal(reader.receive({ ...confirmed, validator: 'different' }), 'gap');
  assert.deepEqual(visible, []);
  reader.invalidate(true);
  assert.equal(reader.cursor(), undefined);
  assert.equal(reader.receive(confirmed), 'gap');
  assert.deepEqual(visible, [null]);
  reader.receive({ ...snapshot, data: { ...counts(1), board: { columns: [] } } });
  stop();
  cache.values().next().value.expires = 0;
  stop = visit();
  assert.equal(reader.cursor(), undefined);
  assert.equal(reader.receive(confirmed), 'gap');
  stop();
  assert.equal(cache.size, 0);
});

test('rejoining before the first asynchronous projection keeps one source and one disposer', () => {
  let sources = 0;
  let publisher = createViewPublisher({
    sources: { workspace() {
      sources++;
      return () => sources--;
    } },
  });
  let open = () => publisher.open('window', { view: 'workspace' }, null, assert.fail, assert.fail);
  open()();
  let stop = open();
  assert.equal(sources, 1);
  stop(true);
  assert.equal(sources, 0);
});

test('old, future, foreign and cancelled cursors cannot replay a private projection', () => {
  let publish;
  let publisher = createViewPublisher({
    graph: {}, proxy: {},
    sources: {
      workspace(source) {
        publish = source.publish;
        publish(counts(0));
      },
    },
  });
  let frames = [];
  let open = (identity, resume) => publisher.open(identity, { view: 'workspace' }, resume,
    payload => frames.push(payload), assert.fail);
  let stop = open('first');
  let initial = frames.shift();
  for (let n = 1; n <= 100; n++) publish(counts(n));
  let last = frames.at(-1);
  frames = [];
  stop();
  let position = { epoch: initial.epoch, cursor: last.next };
  open('first', initial)();
  assert.deepEqual(frames.shift().data, counts(100));
  open('first', { ...position, cursor: last.next + 1 })();
  assert.equal(frames.shift().kind, 'snapshot');
  open('second', position)(true);
  assert.deepEqual(frames.shift().data, counts(0));
  open('first', position)(true);
  assert.equal(frames.shift().kind, 'caughtUp');
  open('first', position)(true);
  assert.notEqual(frames.shift().epoch, position.epoch);
  publisher.close();
});

test('run receipts survive a lost response and refuse an ambiguous retry, conflict or foreign lookup', async t => {
  let receipts = {};
  let principal = 'local';
  let calls = 0;
  let graph = {
    get: key => key === 'chats' ? { A: {} } : receipts,
    getChat: () => ({}),
    reservePoolRun(chatId, id, identity) {
      assert.deepEqual([chatId, id, identity], ['A', 'prompt', 'local']);
    },
    commit(ops, source, options) {
      assert.ok(options.durable);
      for (let op of ops) receipts[op.path.split('/')[1]] = op.value;
    },
  };
  let proxy = { chatWsServer: { async runCommand() {
    calls++;
    assert.equal(Object.keys(receipts).length, calls);
    return { ok: true, taskId: 'run' };
  } } };
  let routes = () => createChatRunRoute(proxy, () => principal, graph);
  let route = routes();
  let { url } = await listen(t, (req, res) => route(req, res));
  let command = { action: 'send', params: { chatId: 'A', prompt: 'fixture', clientRequestId: 'prompt' }, requestId: Date.now() + '-abcdefgh' };
  let post = (extra = {}) => fetch(url, { method: 'POST', body: JSON.stringify({ ...command, ...extra }) });
  assert.equal((await post({ lookup: true })).status, 409);
  assert.equal(calls, 0);
  let response = await Promise.all([post(), post()]);
  assert.deepEqual(response.map(item => item.status), [200, 200]);
  route = routes();
  assert.deepEqual(await (await post({ lookup: true })).json(), { ok: true, taskId: 'run' });
  assert.equal((await post({ params: { chatId: 'A', prompt: 'different' } })).status, 409);
  principal = 'other';
  assert.equal((await post({ lookup: true })).status, 409);
  principal = 'local';
  delete Object.values(receipts)[0].result;
  assert.equal((await post()).status, 409);
  assert.equal(calls, 1);

  let state = { chatRunReceipts: receipts, projectSeenReceipts: { private: true }, projects: {} };
  let stateGraph = { _state: state, _version: 3, viewWithout: StateGraph.prototype.viewWithout };
  assert.deepEqual(browserSnapshot(stateGraph), { state: { projects: {} }, v: 3 });
  assert.ok('chatRunReceipts' in state && 'projectSeenReceipts' in state);
  assert.equal(browserPath('projectSeenReceipts/x'), false);
  assert.equal(browserPath('ui/__proto__/key'), false);
  assert.deepEqual(browserOps(12, [{ op: 'set', path: 'chatRunReceipts/x', value: 'private' }]),
    [{ op: 'set', path: '_v', value: 12 }]);
});
