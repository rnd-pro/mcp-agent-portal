import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { StateGraph } from '../../src/node/state-graph.js';
import { SessionJournal, rebuildSessions } from '../../src/node/chat-events/session-journal.js';
import { createProjectRoutes } from '../../src/node/server/api-routes-projects.js';
import { createOperationRoutes } from '../../src/node/server/routes/operation-routes.js';
import { chatWindow } from '../../src/node/orchestration/chat-window.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';
import { createChatRequests, editHistory, followWindow } from '../../web/panels/AgentChat/chat-requests.js';

/** @param {import('node:test').TestContext} test */
function profile(test) {
  let root = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-journal-'));
  let paths = {
    chatsDir: path.join(root, 'chats'),
    walPath: path.join(root, 'state.wal'),
    snapshotPath: path.join(root, 'state.json'),
  };
  let previous = process.env.PORTAL_UI_CYCLE;
  let graph;
  test.after(async () => {
    if (previous === undefined) delete process.env.PORTAL_UI_CYCLE;
    else process.env.PORTAL_UI_CYCLE = previous;
    await graph?.flushChatWrites();
    while (graph?._walFlushing) await new Promise(resolve => setImmediate(resolve));
    graph?.flush();
    fs.rmSync(root, { recursive: true, force: true });
  });
  function start(cycle = true, options = {}) {
    process.env.PORTAL_UI_CYCLE = cycle ? '1' : '0';
    graph?.flush();
    graph = new StateGraph({ ...paths, ...options });
    graph.load();
    return graph;
  }
  return { start, directory: paths.chatsDir };
}

async function request(route, body) {
  let response = {};
  await route(Readable.from([JSON.stringify(body)]), {
    on() {},
    writeHead(status) { response.status = status; },
    end(text) { response.data = JSON.parse(text); },
  });
  return response;
}

function command(graph, chatId, requestId = 'unique') {
  let control = graph.sessionControl(chatId);
  return { chatId, requestId, sessionId: control.sessionId, expectedSeq: control.lastJournalSeq, kind: 'user/message', text: 'Prompt' };
}

describe('session history and rollback', () => {
  it('rebuilds MAIN, orchestrator and worker windows twice, preserving order, keys and tool permissions', async test => {
    let { start, directory } = profile(test);
    let graph = start(false);
    let main = graph.createChat({ name: 'MAIN' }).id;
    let project = graph.createChat({ name: 'Project', parentChatId: main, projectId: 'site' }).id;
    let worker = graph.createChat({ name: 'Worker', parentChatId: project, workItemKey: 'card' }).id;
    graph.set('orchestrationMain', { chatId: main });
    graph.set('workflowRuns/r', { chatId: project, cardId: 'card', taskIds: ['a'] });
    graph.appendChatMessage(main, { role: 'user', text: 'Start' });
    graph.appendChatMessage(main, { role: 'thinking', done: true });
    graph.appendChatMessage(project, { role: 'agent', taskId: 'a', text: 'For this card' });
    graph.appendChatMessage(project, { role: 'agent', taskId: 'b', text: 'Elsewhere' });
    graph.appendChatMessage(worker, { role: 'tool', toolUseId: 'read', result: 'Output', permission: { decision: 'accept' } });
    graph.merge('chats/' + worker, { archivedAt: 123 });
    let windows = () => [
      chatWindow(graph, main, null, { selection: 'main' }),
      chatWindow(graph, project, { chatId: project }, { selection: 'task:card' }),
      chatWindow(graph, worker, null, {}),
    ];
    let before = windows();
    assert.deepEqual(before.map(page => page.total), [1, 1, 1]);
    await graph.flushChatWrites();
    let original = fs.readFileSync(path.join(directory, worker + '.json'), 'utf8');
    let report = rebuildSessions(directory);
    assert.deepEqual(rebuildSessions(directory), report);
    assert.equal(report.length, 3);
    assert.equal(fs.readFileSync(path.join(directory, worker + '.json'), 'utf8'), original);
    graph = start();
    assert.deepEqual(windows(), before);
    assert.equal(graph.get('chats/' + worker).archivedAt, 123);
    let control = graph.sessionControl(main);
    graph.appendChatMessage(main, { role: 'agent', text: 'Journal answer' });
    graph = start(false);
    assert.equal(graph.getChat(main).messages.at(-1).text, 'Journal answer');
    graph.appendChatMessage(main, { role: 'user', text: 'Legacy question' });
    await graph.flushChatWrites();
    graph = start();
    assert.equal(graph.sessionControl(main).sessionId, control.sessionId);
    assert.equal(graph.getChat(main).messages.at(-1).text, 'Legacy question');
  });

  for (let phase of ['prepared', 'committed', 'projected']) {
    it('recovers a write interrupted at ' + phase + ' without repeating a settled effect', test => {
      let { start, directory } = profile(test);
      let graph = start();
      let chatId = graph.createChat({}).id;
      let edit = command(graph, chatId);
      graph._journal.checkpoint = step => {
        if (step === phase) throw new Error('interruption');
      };
      assert.throws(() => graph.chatCommand(edit), /interruption/);
      graph = start(false);
      assert.equal(graph.getChat(chatId).messages.length, phase === 'prepared' ? 0 : 1);
      graph = start();
      let result = graph.chatCommand(edit);
      assert.equal(Boolean(result.replayed), phase !== 'prepared');
      assert.equal(graph.getChat(chatId).messages.length, 1);
      assert.equal(new SessionJournal(directory).open(chatId).events.length, result.seq);
    });
  }

  it('rejects divergent histories and unredacted tool imports', test => {
    let { start, directory } = profile(test);
    let graph = start();
    let chatId = graph.createChat({}).id;
    let file = path.join(directory, chatId + '.json');
    fs.writeFileSync(file, JSON.stringify({ ...graph.getChat(chatId), name: 'changed elsewhere' }));
    assert.throws(() => new SessionJournal(directory).open(chatId), /diverged/);
    assert.throws(() => graph.appendChatMessage(chatId, { role: 'tool', input: { password: 'unsafe' } }), /Unredacted/);
  });
});

describe('scoped history commands', () => {
  it('checks revision, requester and archive state, and reconciles a lost acknowledgement by request id', async test => {
    let graph = profile(test).start();
    let chatId = graph.createChat({}).id;
    let control = graph.sessionControl(chatId);
    let edit = command(graph, chatId);
    let answer = await editHistory(async request => {
      let result = graph.chatCommand(request, 'first');
      if (!request.lookup) throw new Error('connection lost');
      return result;
    }, control, edit);
    assert.equal(answer.replayed, true);
    assert.equal(graph.getChat(chatId).messages.length, 1);
    assert.throws(() => graph.chatCommand(edit, 'other'), /identity conflict/);
    assert.throws(() => graph.chatCommand({ ...edit, text: 'Other' }, 'first'), /identity conflict/);
    assert.throws(() => graph.chatCommand({ ...edit, requestId: 'second' }), /Chat changed/);
    assert.throws(() => graph.chatCommand({ ...edit, sessionId: 'other' }), /session changed/);
    graph.merge('chats/' + chatId, { archivedAt: Date.now() });
    assert.throws(() => graph.chatCommand(command(graph, chatId, 'third')), /Archived/);
  });

  it('binds a prompt to its reader and one execution across routes and restarts', test => {
    let { start } = profile(test);
    let graph = start();
    let chatId = graph.createChat({}).id;
    let edit = command(graph, chatId);
    graph.chatCommand(edit, 'first');
    assert.throws(() => graph.reservePoolRun(chatId, edit.requestId, 'other'), { status: 403 });
    graph.reservePoolRun(chatId, edit.requestId, 'first');
    graph.flush();
    let restored = start();
    assert.throws(() => restored.reservePoolRun(chatId, edit.requestId, 'first'), { status: 409 });
    assert.throws(() => restored.reserveDirectRun(chatId, edit.requestId, 'first'), { status: 409 });
  });

  it('rejects superseded prompts and never returns a completed private answer to a revoked session', async test => {
    let graph = profile(test).start();
    let chatId = graph.createChat({ adapter: 'demo' }).id;
    let principal = 'window';
    for (let id of ['first', 'second']) graph.chatCommand(command(graph, chatId, id), principal);
    assert.throws(() => graph.reservePoolRun(chatId, 'first', principal), { status: 409 });
    let starts = 0;
    let adapterPool = {
      acquireWhenAdmitted: async () => ({
        adapter: { run: async () => {
          starts++;
          principal = null;
          return { response: 'Private answer' };
        } },
      }),
      release() {},
    };
    let routes = createOperationRoutes({
      proxyManager: { stateGraph: graph, adapterPool },
      networkAuth: { identityFor: () => principal },
    });
    let run = clientRequestId => request(routes['POST /api/adapter/run'], { type: 'demo', prompt: 'Prompt', chatId, clientRequestId });
    assert.equal((await run('first')).status, 409);
    assert.equal(starts, 0);
    let response = await run('second');
    assert.equal(response.status, 403);
    assert.equal(JSON.stringify(response.data).includes('Private answer'), false);
    assert.equal(graph.getChat(chatId).messages.at(-1).text, 'Private answer');
    principal = 'window';
    assert.equal((await run('second')).data.recorded, true);
    assert.equal(starts, 1);
  });

  it('recovers a direct receipt offline only for its owner and never launches a stale request in fallback', async test => {
    let { start } = profile(test);
    let graph = start();
    let chatId = graph.createChat({ adapter: 'demo' }).id;
    let edit = command(graph, chatId);
    let principal = 'first';
    graph.chatCommand(edit, principal);
    let proxyManager = { stateGraph: graph };
    let routes = createOperationRoutes({ proxyManager, networkAuth: { identityFor: () => principal } });
    let run = routes['POST /api/adapter/run'];
    let lookup = { chatId, clientRequestId: edit.requestId, lookup: true };
    let submit = { chatId, clientRequestId: edit.requestId, type: 'demo', prompt: edit.text };
    assert.equal((await request(run, lookup)).status, 409);
    graph.reserveDirectRun(chatId, edit.requestId, principal);
    assert.equal((await request(run, lookup)).status, 409);
    graph.settleDirectRun(chatId, edit.requestId, [], 'error');
    proxyManager.stateGraph = start();
    let result = await request(run, lookup);
    assert.equal(result.status, 200);
    assert.equal(result.data.recorded, true);
    assert.equal(result.data.status, 'error');
    assert.deepEqual(await request(run, submit), result);
    principal = 'other';
    assert.equal((await request(run, lookup)).status, 403);
    proxyManager.stateGraph = start(false);
    assert.equal((await request(run, lookup)).status, 409);
    assert.equal((await request(run, submit)).status, 409);
  });

  it('records a direct answer server-side, recovers without another adapter call and extracts its title', async test => {
    let graph = profile(test).start();
    let chatId = graph.createChat({ adapter: 'demo' }).id;
    let routes = createProjectRoutes({ stateGraph: graph });
    let edit = command(graph, chatId);
    let result = await request(routes['POST /api/chats/command'], edit);
    assert.equal(result.status, 200);
    let starts = 0;
    let adapterPool = {
      acquireWhenAdmitted: async () => ({
        adapter: { run: async () => {
          starts++;
          return { response: 'Here\n<chat-title>Demo</chat-title>', sessionId: 'private-provider' };
        } },
      }),
      release() {},
    };
    let run = createOperationRoutes({ proxyManager: { stateGraph: graph, adapterPool } })['POST /api/adapter/run'];
    let args = { chatId, type: 'demo', prompt: edit.text, clientRequestId: edit.requestId };
    assert.equal((await request(run, args)).status, 200);
    assert.equal((await request(run, args)).data.recorded, true);
    assert.equal(starts, 1);
    graph.chatCommand({ ...command(graph, chatId, 'title'), kind: 'chat/title' });
    assert.equal(graph.getChat(chatId).messages.at(-1).text, 'Here');
    assert.equal(graph.getChat(chatId).name, 'Demo');
    let put = await request(routes['PUT /api/chats/messages'], { chatId, messages: [] });
    assert.equal(put.status, 405);
    graph.appendChatMessage(chatId, {
      role: 'thinking',
      meta: { sessionId: 'private-provider', headers: { authorization: 'private-provider', refreshToken: 'private-provider' } },
    });
    let page = await request(routes['POST /api/chats/messages/page'], { chatId, window: true });
    assert.equal(page.data.control.lastJournalSeq, graph.sessionControl(chatId).lastJournalSeq);
    assert.equal(JSON.stringify(page.data).includes('private-provider'), false);
  });
});

describe('session follow and control', () => {
  it('updates queue controls once per change and retains the pending turn when local evidence is missing', test => {
    let { start } = profile(test);
    let graph = start();
    let chatId = graph.createChat({}).id;
    let goal = graph.createChatGoal({ chatId, title: 'Queue', status: 'active' });
    graph.set('tasks/t', { status: 'running' });
    graph.updateChatTask(chatId, 't');
    let events = [];
    graph.on('session', event => events.push(event));
    graph.enqueueChatGoalMessage(goal.id, { text: 'Only in the goal', delivery: 'after' });
    assert.equal(events.length, 1);
    assert.equal(events[0].control.queue.length, 1);
    assert.equal(JSON.stringify(events).includes('Only in the goal'), false);
    graph = start(true, { reconcileRunningTask: () => ({ outcome: 'lost', task: { status: 'lost' } }) });
    assert.equal(graph.sessionControl(chatId).status, 'unknown-provider-down');
    assert.equal(graph.sessionControl(chatId).activeRunId, 't');
    assert.equal(graph.sessionControl(chatId).queue.length, 1);
    assert.throws(() => graph.chatCommand(command(graph, chatId)), /activity changed/);
  });

  it('keeps interleaved tool calls paired, suppresses partials, and treats missing provider evidence as unknown', test => {
    let { start } = profile(test);
    let graph = start();
    let chatId = graph.createChat({}).id;
    let taskId = 'run';
    graph.set('tasks/' + taskId, { status: 'running' });
    graph.updateChatTask(chatId, taskId);
    let before = graph.sessionControl(chatId);
    graph.appendChatMessage(chatId, { role: 'agent', text: 'partial', streaming: true });
    assert.equal(graph.sessionControl(chatId).lastJournalSeq, before.lastJournalSeq);
    let readers = new Map([[chatId, new Set([1])]]);
    let notifications = [];
    let proxy = {
      chatWsServer: {
        taskChatMap: new Map([[taskId, chatId]]), chatSubscriptions: new Map(), runReaders: readers,
        broadcastTaskEvent: (task, name) => notifications.push(name),
      },
    };
    let router = new TaskRouter({ ...proxy, stateGraph: graph });
    let event = data => router.route({ params: { taskId, type: 'event', data } });
    event({ seq: 1, type: 'tool_use', id: 'a', name: 'Read' });
    event({ seq: 2, type: 'tool_use', id: 'b', name: 'Read' });
    event({ seq: 2, type: 'tool_use', id: 'b', name: 'Read' });
    assert.ok(notifications.includes('chat.meta'));
    assert.equal(router.pendingNotifications.size, 0);
    graph.appendChatEvent(chatId, {
      kind: 'approval', type: 'request', class: 'observed', key: 'approval', details: { approvalId: 'A' }, status: 'pending',
    });
    graph = start();
    let recovered = graph.sessionControl(chatId);
    assert.equal(recovered.pendingApproval.approvalId, 'A');
    assert.equal(recovered.status, 'unknown-provider-down');
    assert.equal(recovered.activeRunId, taskId);
    router = new TaskRouter({ ...proxy, stateGraph: graph });
    event({ seq: 3, type: 'tool_result', tool_use_id: 'b', output: 'second' });
    event({ seq: 4, type: 'tool_result', tool_use_id: 'a', output: 'first' });
    let rows = graph.readChatSnapshot(chatId).messages;
    assert.deepEqual(rows.filter(row => row.role === 'tool').map(row => [row.toolUseId, row.result]), [
      ['a', 'first'], ['b', 'second'],
    ]);
    let tail = graph.sessionEvents(chatId, recovered.lastJournalSeq + 1);
    assert.deepEqual(tail.events.map(event => event.callId), ['b', 'a']);
    assert.deepEqual(tail.events.map(event => event.surfaceOp.op), ['replace', 'replace']);
    assert.equal(graph.sessionEvents(chatId, tail.events[1].seq).events.length, 1);
    assert.equal(rows.some(row => row.text === 'partial'), false);
    let deletion;
    graph.once('session', event => { deletion = event; });
    graph.deleteChat(chatId);
    assert.equal(deletion.deleted, true);
    assert.equal(graph.sessionControl(chatId), null);
  });

  for (let first of ['cancelled', 'done']) {
    it('keeps the first settled outcome when ' + first + ' wins', async test => {
      let graph = profile(test).start();
      let chatId = graph.createChat({}).id;
      let taskId = 'race-task';
      graph.updateChatTask(chatId, taskId);
      let answer = 'Body\n## Stats\n- Exit code: 1';
      let proxy = {
        stateGraph: graph, broadcastMonitor() {},
        requestFromChild: async (name, method, request) => {
          assert.equal(request.arguments.format, 'portal-session/v1');
          return {
            structuredContent: {
              schema: 'portal-session/v1', taskId, status: 'done', result: { response: answer, exitCode: 0 },
            },
          };
        },
      };
      let router = new TaskRouter(proxy);
      let notify = type => router.route({ params: { taskId, type, data: { meta: { chatId } } } });
      notify(first);
      await new Promise(resolve => setImmediate(resolve));
      notify(first === 'done' ? 'cancelled' : 'done');
      await new Promise(resolve => setImmediate(resolve));
      let history = graph.sessionEvents(chatId);
      assert.equal(history.control.settled[taskId], first);
      assert.equal(history.events.filter(row => row.type === 'turn/end').length, 1);
      assert.equal(graph.getChat(chatId).messages.find(row => row.role === 'agent')?.text, first === 'done' ? answer : undefined);
    });
  }

  it('applies pushed windows without a read, repairs one gap and drops old generations', async () => {
    let requests = createChatRequests();
    let shown = [];
    let reads = 0;
    let stopped = false;
    let notify;
    let release;
    let control = lastJournalSeq => ({ sessionId: 'portal', lastJournalSeq });
    let deliver = (seq, page) => notify({ sessionId: 'portal', control: control(seq), page });
    let ready = followWindow('one', requests.open('one', 'project'), {
      options: { selection: 'task:demo', limit: 40 },
      follow(id, send, onError, options) {
        assert.equal(id, 'one');
        assert.deepEqual(options, { selection: 'task:demo', limit: 40 });
        notify = send;
        return () => { stopped = true; };
      },
      refresh() {
        reads++;
        return new Promise(resolve => { release = resolve; });
      },
      show: page => shown.push(page),
      failed: assert.fail,
    });
    let a = { role: 'user', text: 'First' };
    let b = { role: 'agent', text: 'Second' };
    deliver(1, { baseRevision: null, revision: 'a', keys: ['x'], changes: [[0, a]] });
    assert.deepEqual((await ready).messages, [a]);
    deliver(2, { baseRevision: 'a', revision: 'b', keys: ['x', 'y'], changes: [[1, b]] });
    deliver(3, { baseRevision: 'b', unchanged: true });
    assert.deepEqual(shown.at(-1).messages, [a, b]);
    assert.equal(shown.at(-1).control.lastJournalSeq, 3);
    assert.equal(reads, 0);
    deliver(4, { baseRevision: 'stale', revision: 'd', keys: ['x'], changes: [] });
    deliver(5, { baseRevision: 'd', revision: 'e', keys: ['z'], changes: [] });
    assert.equal(reads, 1);
    assert.equal(shown.length, 3);
    release({ ...shown[0], revision: 'e', control: control(5) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(shown.at(-1).revision, 'e');
    assert.equal(reads, 1);
    deliver(6, { baseRevision: null, revision: 'f', keys: ['y'], changes: [[0, b]] });
    assert.deepEqual(shown.at(-1).messages, [b]);
    deliver(7, { baseRevision: 'f', keys: ['unknown'], changes: [] });
    requests.open('one', 'project');
    release({ ...shown[0], control: control(7) });
    deliver(8, { baseRevision: null, revision: 'g', keys: ['x'], changes: [[0, a]] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, true);
    assert.equal(shown.at(-1).revision, 'f');
  });
});
