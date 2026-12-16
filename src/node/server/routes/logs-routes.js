/**
 * In-memory ring buffer of backend console logs + HTTP routes for the global Console panel.
 *
 * @module routes/logs-routes
 */
import { redactPayload, redactText } from '../../chat-events/redaction.js';
import { json } from './http.js';

const MAX_ENTRIES = 500;
const MAX_TEXT = 2048;
const SOURCE_PREFIX = /^\[([a-zA-Z0-9_.:/-]{1,40})\]\s*/;

let entries = [];
let seq = 0;
let installed = false;

/**
 * One argument of a console call. Objects lose their credential fields here, while the field names are known;
 * the joined line is redacted once more as text.
 * @param {unknown} arg
 * @returns {string}
 */
function formatArg(arg) {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return arg.stack || arg.message || String(arg);
  if (ArrayBuffer.isView(arg)) return `[${arg.byteLength} bytes]`;
  try {
    let redacted = redactPayload(arg, MAX_TEXT);
    return typeof redacted === 'string' ? redacted : String(JSON.stringify(redacted));
  } catch {
    return '[unserializable]';
  }
}

/**
 * The buffer holds only redacted, capped lines: it is served to every Portal client.
 * @param {string} level
 * @param {unknown[]} args
 */
function record(level, args) {
  // The input is cut before the patterns run; the wider window keeps a secret at the final cut matchable.
  let raw = args.map(formatArg).join(' ').trim().slice(0, MAX_TEXT * 4);
  if (!raw) return;
  let source = 'portal';
  let match = raw.match(SOURCE_PREFIX);
  if (match) {
    source = match[1];
    raw = raw.slice(match[0].length);
  }
  let text = redactText(raw);
  entries.push({
    seq: ++seq,
    t: new Date().toISOString(),
    level,
    source,
    text: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 3)}...` : text,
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
      // A `since` ahead of the sequence comes from before a restart: that client gets the whole buffer.
      let items = since > 0 && since <= seq ? entries.filter(item => item.seq > since) : entries;
      json(res, { seq, entries: items });
    },
    'POST /api/logs/clear': (_req, res) => {
      entries = [];
      json(res, { ok: true, seq });
    },
  };
}
