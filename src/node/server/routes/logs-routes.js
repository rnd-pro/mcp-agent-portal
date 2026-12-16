/**
 * In-memory ring buffer of backend console logs + HTTP routes for the global Console panel.
 *
 * @module routes/logs-routes
 */
import { json } from './route-helpers.js';

const MAX_ENTRIES = 500;
const SOURCE_PREFIX = /^\[([a-zA-Z0-9_.:/-]{1,40})\]\s*/;

let entries = [];
let seq = 0;
let installed = false;

function formatArg(arg) {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return arg.stack || arg.message || String(arg);
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

function record(level, args) {
  let raw = args.map(formatArg).join(' ').trim();
  if (!raw) return;
  let source = 'portal';
  let text = raw;
  let match = raw.match(SOURCE_PREFIX);
  if (match) {
    source = match[1];
    text = raw.slice(match[0].length);
  }
  entries.push({
    seq: ++seq,
    t: new Date().toISOString(),
    level,
    source,
    text,
  });
  if (entries.length > MAX_ENTRIES) {
    entries.splice(0, entries.length - MAX_ENTRIES);
  }
}

export function installBackendLogCapture() {
  if (installed) return;
  installed = true;
  for (let [method, level] of [
    ['debug', 'debug'],
    ['log', 'info'],
    ['info', 'info'],
    ['warn', 'warn'],
    ['error', 'error'],
  ]) {
    let original = console[method];
    if (typeof original !== 'function') continue;
    console[method] = (...args) => {
      try {
        record(level, args);
      } catch { /* never break logging */ }
      return original.apply(console, args);
    };
  }
}

export function createLogsRoutes() {
  installBackendLogCapture();
  return {
    'GET /api/logs': (req, res) => {
      let url = new URL(req.url, 'http://localhost');
      let since = Number.parseInt(url.searchParams.get('since') || '0', 10) || 0;
      let items = since > 0 ? entries.filter(item => item.seq > since) : entries;
      json(res, { seq, entries: items });
    },
    'POST /api/logs/clear': (_req, res) => {
      entries = [];
      json(res, { ok: true, seq });
    },
  };
}
