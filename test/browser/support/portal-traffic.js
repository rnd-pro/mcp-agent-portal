/**
 * Embedded in the disposable comparison document. Keep the function self-contained.
 * @returns {{attach: (socket: WebSocket) => void, take: () => {
 *   ws: Record<string, [number, number]>, mcp: Record<string, number>,
 *   subscriptions: Record<string, number>
 * }}}
 */
export function createTrafficProbe() {
  let encoder = new TextEncoder();
  let switches = new WeakSet();
  /** @type {Record<string, [number, number]>} */
  let ws = {};
  /** @type {Record<string, number>} */
  let mcp = {};
  /** @type {Record<string, number>} */
  let subscriptions = {};

  // Non-JSON input still contributes to the total delivered payload.
  let parse = data => {
    if (typeof data !== 'string') return null;
    try {
      return JSON.parse(data);
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  };
  let count = (group, key) => { group[key] = (group[key] ?? 0) + 1; };
  let label = (name, allowed) => allowed.includes(name) ? name : 'unknown';
  let kind = payload => label(payload?.kind ?? payload?.method, [
    'snapshot', 'confirmed', 'delta', 'caughtUp', 'gap', 'patch', 'event', 'events', 'baseline',
  ]);
  let channel = ({ channel, params }) => {
    if (channel !== 'state') return label(channel, ['journal', 'control', 'notifications']);
    if (params?.view === 'workspace') return params.board ? 'workspace.board' : 'workspace.counts';
    return label(params?.view, ['shell', 'activity', 'host', 'process']);
  };

  // The router marks only its own AbortSignal. Other panels can call the same tool.
  Object.assign(window, { __portalMarkSkeleton: signal => switches.add(signal) });
  let request = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (input === '/api/mcp-call') {
      let body = parse(init?.body);
      let server = label(body?.serverName, ['project-graph', 'agent-pool']);
      let tool = label(body?.params?.name, [
        'get_skeleton', 'compact', 'analyze', 'navigate', 'docs',
      ]);
      let route = tool === 'get_skeleton' && switches.has(init?.signal);
      count(mcp, `${server}/${tool}/${route ? 'handleProjectSwitch' : 'unknown'}`);
    }
    return request(input, init);
  };

  let attach = socket => {
    let path = new URL(socket.url).pathname;
    let mux = path === '/portal/mux';
    let fallback = path.match(/ws\/(state|chat|monitor)$/)?.[0] ?? 'unknown';
    let streams = new Map();
    if (mux) {
      let send = socket.send.bind(socket);
      socket.send = data => {
        send(data);
        let frame = parse(data);
        if (frame?.type === 'open') {
          let name = channel(frame);
          streams.set(frame.streamId, { name, cancelled: false });
          count(subscriptions, 'open.' + name);
        } else if (frame?.type === 'cancel') {
          let stream = streams.get(frame.streamId);
          if (stream) stream.cancelled = true;
          count(subscriptions, 'cancel.' + (stream?.name ?? 'unknown'));
        }
      };
      socket.addEventListener('close', () => streams.clear());
    }
    let classify = frame => {
      if (!frame) return 'unknown';
      if (!mux) return fallback + '.' + kind(frame);
      let { type, streamId, payload } = frame;
      if (type === 'end' || type === 'error') streams.delete(streamId);
      if (type !== 'item') return 'mux.' + label(type, ['ready', 'end', 'error']);
      let stream = streams.get(streamId);
      if (!stream) return 'unknown.' + kind(payload);
      return (stream.cancelled ? 'late.' : '') + stream.name + '.' + kind(payload);
    };
    socket.addEventListener('message', ({ data }) => {
      let text = typeof data === 'string';
      let key = text ? classify(parse(data)) : 'unknown.binary';
      let bucket = ws[key] ??= [0, 0];
      bucket[0]++;
      bucket[1] += text ? encoder.encode(data).byteLength : data.size ?? data.byteLength;
    });
  };

  // A stream may stay open across several measurement windows.
  let take = () => {
    let result = { ws, mcp, subscriptions };
    ws = {};
    mcp = {};
    subscriptions = {};
    return result;
  };
  return { attach, take };
}
