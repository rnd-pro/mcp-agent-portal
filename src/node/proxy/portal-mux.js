import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { chatWindow } from '../orchestration/chat-window.js';
import { createProjectOrchestrators } from '../project-orchestrators.js';
import { chatSummaries } from '../orchestration/chat-summaries.js';
import { privateSessionField, publicHistory } from '../chat-events/public-history.js';
import { WebSocketServer } from 'ws';
import { isRecord, validKey } from '../../iso/portal-view.js';
import { processEvent } from '../process-feed.js';
import { createViewPublisher } from './portal-views.js';
import { reportSocketProblems } from './socket-problems.js';

const MAX_PENDING = 96;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_STREAMS = 32;
const SHELL_KEYS = new Set([
  'projects', 'ui', 'layouts', 'tasks', 'chats', 'goals', 'orchestrationMain',
  'projectOrchestrators', 'orchestratorInboxes',
]);
const ACTIVITY_KEYS = new Set(['workflowCards', 'workflowBoards', 'workflowRuns']);

const CHAT_INPUTS = new Set(['chats', 'workflowCards', 'workflowBoards', 'workflowRuns',
  'orchestrationMain', 'projectOrchestrators', 'orchestratorInboxes']);

function taskSummary(value) {
  if (!isRecord(value)) return value;
  let item = { ...value };
  if (Array.isArray(item.events)) item.events = item.events.map(processEvent);
  return publicHistory(item);
}

function taskSummaries(value) {
  return Object.fromEntries(Object.entries(value ?? {}).map(([id, item]) => [id, taskSummary(item)]));
}

function sidebar(graph, proxy) {
  let chats = chatSummaries(graph, proxy);
  return Object.fromEntries(chats.map(chat => [chat.id, publicHistory(chat)]));
}

function shellState(graph, keys, chats) {
  let result = {};
  for (let key of keys) {
    if (key === 'chats') result.chats = chats;
    else if (key === 'tasks') result.tasks = taskSummaries(graph.get(key));
    else result[key] = publicHistory(graph.get(key));
  }
  if (keys === SHELL_KEYS) {
    result.settings = { agentPortal: { activeResourceGroup: graph.get('settings/agentPortal/activeResourceGroup') } };
  }
  return result;
}

// Never expose raw graph operations for derived lists. A change to an alias or
// an inbox may update a different row than the one named in the commit.
function shellChanges(graph, ops, keys) {
  let result = [];
  for (let op of ops) {
    let parts = op.path.split('/');
    if (!parts.every(validKey)) continue;
    let [key, id, field] = parts;
    if (key === 'chats' || (!keys.has(key) && !(keys === SHELL_KEYS && op.path === 'settings/agentPortal/activeResourceGroup'))) continue;
    if (key === 'tasks' && field === 'events') {
      let path = 'tasks/' + id + '/events';
      let events = graph.get(path);
      result.push(Array.isArray(events)
        ? { op: 'set', path, value: events.map(processEvent) }
        : { op: 'delete', path });
      continue;
    }
    if (parts.some(privateSessionField)) continue;
    let value = key !== 'tasks' || field ? publicHistory(op.value) : id ? taskSummary(op.value) : taskSummaries(op.value);
    if (op.op !== 'merge' || !isRecord(value) || Object.keys(value).length) result.push({ ...op, value });
  }
  return result;
}

function watchShell(graph, proxy, epoch, deliver, keys, fail) {
  let cursor = 0;
  let chats = keys === SHELL_KEYS ? sidebar(graph, proxy) : null;
  let changed = ({ ops }) => {
    try {
      let visible = shellChanges(graph, ops, keys);
      if (chats && ops.some(op => CHAT_INPUTS.has(op.path.split('/')[0]))) {
        let next = sidebar(graph, proxy);
        for (let id of new Set([...Object.keys(chats), ...Object.keys(next)])) {
          if (!validKey(id) || isDeepStrictEqual(chats[id], next[id])) continue;
          let path = 'chats/' + id;
          visible.push(next[id] ? { op: 'set', path, value: next[id] } : { op: 'delete', path });
        }
        chats = next;
      }
      if (visible.length) deliver({ method: 'patch', params: { epoch, base: cursor, v: ++cursor, ops: visible } });
    } catch (error) {
      fail(error);
    }
  };
  let state = shellState(graph, keys, chats);
  graph.on('commit', changed);
  deliver({ method: 'snapshot', params: { epoch, v: cursor, state } });
  return () => graph.off('commit', changed);
}

function watchJournal(graph, params, resume, deliver, fail) {
  let { chatId, selection, limit = 40 } = params;
  if (Object.keys(params).some(key => !['chatId', 'selection', 'limit'].includes(key))
    || (selection !== undefined && !validKey(selection))
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
    || !validKey(chatId)) throw new Error('Unknown chat');
  let registry = createProjectOrchestrators({ stateGraph: graph });
  let record = registry.list().find(item => item.chatId === chatId || item.previousChatIds?.includes(chatId));
  chatId = record?.chatId ?? chatId;
  if (!Object.hasOwn(graph.get('chats') ?? {}, chatId)) throw new Error('Unknown chat');
  let control = graph.sessionControl(chatId);
  if (!control) throw new Error('Missing session');
  let last = control.lastJournalSeq;
  let since = resume?.sessionId === control.sessionId && Number.isSafeInteger(resume.cursor)
    && resume.cursor >= 0 && resume.cursor <= last && last - resume.cursor <= 128 ? resume.cursor : null;
  let batch = graph.sessionEvents(chatId, since == null ? Math.max(1, last - 127) : since + 1, 128);
  let revision;
  let known;

  function page() {
    let next = chatWindow(graph, chatId, record, { selection, limit, revision, known });
    if (!next) throw new Error('Unknown chat');
    let baseRevision = revision ?? null;
    if (!next.unchanged) {
      revision = next.revision;
      known = next.keys;
    }
    return { ...publicHistory(next), baseRevision };
  }

  function changed(event) {
    if (event.chatId !== chatId) return;
    if (event.deleted || event.sessionId !== control.sessionId) {
      fail(new Error('Chat unavailable'));
      return;
    }
    try {
      deliver({ kind: 'events', ...event, page: page() });
    } catch (error) {
      fail(error);
    }
  }

  let initial = page();
  graph.on('session', changed);
  deliver({ ...batch, kind: since == null ? 'baseline' : 'events', page: initial });
  return () => graph.off('session', changed);
}

function watchMonitor(graph, proxy, deliver) {
  function send(data) {
    let message = JSON.parse(data);
    let event = message.params ?? message;
    if (event.sessionId && !event.taskId && !event.task_id) {
      let matches = Object.entries(graph.get('tasks') ?? {}).filter(([, task]) => task.sessionId === event.sessionId);
      if (matches.length === 1) event.taskId = matches[0][0];
    }
    deliver(publicHistory(message));
  }
  let listener = { readyState: 1, send };
  proxy.monitors.add(listener);
  for (let [prefix, entry] of proxy.servers) {
    let project = { name: prefix, color: entry.color, agents: entry.agents, pid: entry.pid };
    deliver({ method: 'snapshot', params: { state: { project } } });
  }
  return () => proxy.monitors.delete(listener);
}

/**
 * Browser reads only. Identity and authority originate in the existing HTTP
 * upgrade guard. A stream never grants the ability to mutate StateGraph.
 * @param {{graph: Record<string, any>, proxy: Record<string, any>, identityFor: Function, sources: Record<string, any>}} options
 * @returns {{stats: Function, upgrade: Function, close: Function}}
 */
export function createPortalMux({ graph, proxy, identityFor, sources }) {
  let sockets = new WebSocketServer({ noServer: true, maxPayload: 16384 });
  let serverEpoch = randomUUID();
  let overflows = 0;
  let views = createViewPublisher({ graph, proxy, sources });

  function connect(ws, req) {
    let identity = identityFor(req);
    let streams = new Map();
    let connectionId = randomUUID();
    let ended = false;

    function stop(streamId, forget = true) {
      let stream = streams.get(streamId);
      if (!stream) return;
      streams.delete(streamId);
      stream.queue.length = 0;
      stream.dispose?.(forget);
    }

    function cleanup(forget = false) {
      if (ended) return;
      ended = true;
      clearInterval(recheck);
      for (let id of streams.keys()) stop(id, forget);
    }

    function allowed() {
      if (ended || ws.readyState !== 1) return false;
      if (!identity || identityFor(req) !== identity) {
        cleanup(true);
        ws.close(4003, 'Authorization expired');
        return false;
      }
      return true;
    }

    function send(message) {
      if (allowed()) ws.send(JSON.stringify(message));
    }

    let recheck = setInterval(allowed, 5000);
    recheck.unref();
    ws.on('close', () => cleanup());
    ws.on('error', () => cleanup());
    reportSocketProblems(ws, '[portal-mux] client');
    send({ type: 'ready', connectionId, serverEpoch });
    ws.on('message', raw => {
      if (!allowed()) return;
      let frame;
      try {
        frame = JSON.parse(raw.toString());
      } catch {
        ws.close(1007, 'Invalid JSON');
        return;
      }
      let id = frame?.streamId;
      if (!validKey(id)) {
        ws.close(1008, 'Missing stream ID');
        return;
      }
      if (frame.type === 'cancel') {
        stop(id);
        send({ type: 'end', streamId: id });
        return;
      }
      if (frame.type !== 'open' || streams.has(id) || streams.size >= MAX_STREAMS
        || !isRecord(frame.params) || Object.keys(frame).some(key => !['type', 'streamId', 'channel', 'params', 'resume'].includes(key))) {
        stop(id);
        send({ type: 'error', streamId: id, error: 'Invalid subscription' });
        return;
      }
      let stream = { queue: [], bytes: 0, busy: false, dispose: null };
      streams.set(id, stream);
      let fail = () => {
        if (streams.get(id) !== stream) return;
        stop(id);
        send({ type: 'error', streamId: id, error: 'View unavailable' });
      };
      // Only one outstanding write per stream. Control frames and other readers
      // can pass a backlog, and a cancelled reader drops all its unsent data.
      function flush() {
        if (stream.busy || !stream.queue.length || streams.get(id) !== stream || !allowed()) return;
        let { text, size } = stream.queue.shift();
        stream.busy = true;
        ws.send(text, error => {
          stream.busy = false;
          stream.bytes -= size;
          if (error) fail();
          else flush();
        });
      }

      let deliver = payload => {
        if (streams.get(id) !== stream || !allowed()) return;
        let text = JSON.stringify({ type: 'item', streamId: id, payload });
        let size = Buffer.byteLength(text);
        // Allow a large first snapshot, bounded separately from the steady-state queue.
        if (size > MAX_BYTES * 4) return fail();
        if (stream.queue.length >= MAX_PENDING || (stream.bytes && stream.bytes + size > MAX_BYTES)) {
          overflows++;
          stop(id);
          send({ type: 'item', streamId: id, payload: { kind: 'gap' } });
          return;
        }
        stream.bytes += size;
        stream.queue.push({ text, size });
        flush();
      };

      try {
        let { channel, params, resume } = frame;
        if (channel === 'state' && ['shell', 'activity'].includes(params.view) && Object.keys(params).length === 1) {
          stream.dispose = watchShell(graph, proxy, connectionId, deliver, params.view === 'shell' ? SHELL_KEYS : ACTIVITY_KEYS, fail);
        } else if (channel === 'state' && ['workspace', 'host', 'process'].includes(params.view)) {
          if (Object.entries(params).some(([key, value]) => key === 'board' ? typeof value !== 'boolean' : !validKey(value))
            || Object.keys(params).some(key => !['view', 'board', 'boardId', 'projectId', 'goalId', 'chatId', 'mode', 'scope'].includes(key))
            || (params.view === 'host' && Object.keys(params).length !== 1)) throw new Error('Unexpected filter');
          stream.dispose = views.open(identity, params, resume, deliver, fail);
        } else if (channel === 'journal') {
          stream.dispose = watchJournal(graph, params, resume, deliver, fail);
        } else if (channel === 'notifications' && !Object.keys(params).length) {
          stream.dispose = watchMonitor(graph, proxy, deliver);
        } else if (channel === 'control' && Object.keys(params).length === 1) {
          stream.dispose = proxy.chatWsServer.followRun(params.chatId, deliver);
        } else {
          fail();
        }
        if (streams.get(id) !== stream) stream.dispose?.();
      } catch {
        fail();
      }
    });
  }

  return {
    stats: () => ({ overflows, connections: sockets.clients.size }),
    upgrade(req, socket, head) {
      if (!identityFor(req)) return socket.destroy();
      sockets.handleUpgrade(req, socket, head, ws => connect(ws, req));
    },
    close() {
      for (let client of sockets.clients) client.terminate();
      views.close();
      sockets.close();
    },
  };
}
