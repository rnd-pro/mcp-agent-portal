import { validKey } from '../../src/iso/portal-view.js';

/**
 * Own one connection per window. A disposed subscription cannot receive late frames.
 * @param {{socket?: () => WebSocket, retry?: (attempt: number) => number}} [options]
 * @returns {{subscribe: Function, onStatus: Function, disconnect: () => void, connect: () => void}}
 */
export function createPortalTransport({
  socket = () => new WebSocket(new URL('/portal/mux', location.href.replace(/^http/, 'ws'))),
  retry = attempt => Math.min(10000, 500 * 2 ** attempt) * (0.8 + Math.random() * 0.2),
} = {}) {
  let streams = new Map();
  let active = new Set();
  let statuses = new Set();
  let current = null;
  let ready = false;
  let sequence = 0;
  let attempts = 0;
  let timer;
  let status = 'idle';

  function update(value) {
    if (status === value) return;
    status = value;
    for (let fn of statuses) fn(value);
  }

  function open(stream) {
    if (!ready || current?.readyState !== 1 || !active.has(stream)) return;
    let streamId = String(++sequence);
    stream.id = streamId;
    streams.set(streamId, stream);
    current.send(JSON.stringify({
      type: 'open', streamId, channel: stream.channel, params: stream.params, resume: stream.cursor?.(),
    }));
  }

  function cancel(stream) {
    if (!streams.delete(stream.id)) return;
    if (ready && current.readyState === 1) current.send(JSON.stringify({ type: 'cancel', streamId: stream.id }));
  }

  function end(stream, error) {
    if (!active.delete(stream)) return;
    streams.delete(stream.id);
    if (!active.size && current) disconnect();
    stream.invalidate?.(true);
    stream.error?.(error);
  }

  function frame(message) {
    if (!ready) {
      if (message.type !== 'ready' || !validKey(message.connectionId) || !validKey(message.serverEpoch)) {
        current.close(4002, 'Invalid handshake');
        return;
      }
      attempts = 0;
      ready = true;
      for (let stream of active) open(stream);
      update('open');
      return;
    }
    let stream = streams.get(message.streamId);
    if (!stream) return;
    if (message.type === 'error' || message.type === 'end') {
      end(stream, new Error(message.error || 'Subscription ended'));
      return;
    }
    if (message.type !== 'item') return;
    let invalid = message.payload?.kind === 'gap';
    try {
      if (!invalid) invalid = stream.receive(message.payload) === 'gap';
    } catch (error) {
      if (stream.recovering) {
        cancel(stream);
        end(stream, error);
        return;
      }
      invalid = true;
    }
    if (invalid) {
      cancel(stream);
      if (stream.recovering) {
        end(stream, new Error('Unable to restore subscription'));
        return;
      }
      stream.invalidate?.(true);
      stream.recovering = true;
      open(stream);
    } else {
      stream.recovering = false;
    }
  }

  function connect() {
    if (current || !active.size) return;
    clearTimeout(timer);
    timer = null;
    let connection = socket();
    current = connection;
    update('connecting');
    connection.onmessage = event => {
      if (current !== connection) return;
      try {
        frame(JSON.parse(event.data));
      } catch {
        connection.close(4002, 'Invalid frame');
      }
    };
    connection.onerror = () => connection.close();
    connection.onclose = event => {
      if (current !== connection) return;
      current = null;
      ready = false;
      streams.clear();
      let revoked = event.code === 4003;
      let dropped = [...active];
      if (revoked) active.clear();
      if (!revoked && active.size) timer = setTimeout(connect, retry(attempts++));
      update('closed');
      for (let stream of dropped) {
        stream.invalidate?.(revoked);
        if (revoked) stream.error?.(new Error('Access expired'));
      }
    };
  }

  function disconnect() {
    clearTimeout(timer);
    timer = null;
    let connection = current;
    current = null;
    ready = false;
    streams.clear();
    connection?.close();
    update('idle');
  }

  return {
    onStatus(fn) {
      statuses.add(fn);
      fn(status);
      return () => statuses.delete(fn);
    },
    subscribe(channel, params, options) {
      let stream = { channel, params, ...options };
      active.add(stream);
      if (ready) open(stream);
      else if (!current && !timer) connect();
      return () => {
        if (!active.delete(stream)) return;
        cancel(stream);
        if (!active.size) disconnect();
      };
    },
    disconnect,
    connect,
  };
}
