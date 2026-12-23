// Redaction of run data before the Portal stores or sends it: chat events, tool cards, the task event tail and
// chat notifications. Local paths, bearer tokens, credential fields and credential names with a value fused on,
// key-like strings and e-mail addresses are replaced. The patterns were the task router's tool-result summary rules.

/** Folders below the root of a disk that hold a user's files. */
export const LOCAL_ROOTS = '(?:Users|home|root|Volumes|private/(?:tmp|var)|var/folders)';
const LOCAL_PATH_RE = new RegExp(`(?:/${LOCAL_ROOTS}/|~/|\\b[A-Za-z]:[\\\\/]+Users[\\\\/]+)[^\\s\`'")\\]}]+`, 'g');
// Invisible characters inside a word, where they only break the patterns below; emoji and other scripts need them.
const HIDDEN_CHARACTER_RE = /(?<=[!-~])[\u00ad\u200b-\u200d\u2060\ufeff]+(?=[!-~])/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const SECRET_FIELD_RE = /\b(authorization|cookie|password|secret|session[_ -]?id|token|api[_ -]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret)\b\s*[:=]\s*([^\s,;)}\]]+)/gi;
// A credential name with its value fused on (`session_9f2c1a7b`, `tokenAbC123`, `secret-42ab`): four or more
// further characters, one of them a digit. Plain words ("session", "tokens", "token budget") stay readable;
// a value given as `name: value` is caught by SECRET_FIELD_RE.
const SECRET_WORD_RE = /\b(?:secret|session|token|api[_-]?key)(?=[A-Za-z0-9_-]{0,200}\d)[A-Za-z0-9_-]{4,}\b/gi;
export const KEY_PREFIX_RE = /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bnpm_[A-Za-z0-9]{30,}|\bGOCSPX-[A-Za-z0-9_-]{20,}|\bglpat-[A-Za-z0-9_-]{20,}|\bhf_[A-Za-z0-9]{30,}|\bsbp_[a-f0-9]{40}|\bwhsec_[A-Za-z0-9+/=]{24,}|\bhooks\.slack\.com\/(?:services|workflows)\/[\w/]{8,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{30,}/g;
// Credential shapes the other patterns miss: bot tokens, OAuth access tokens and signed web tokens.
export const TOKEN_SHAPE_RE = /(?<!\d)\d{6,12}:AA[A-Za-z0-9_-]{30,}|\bya29\.[A-Za-z0-9._-]{20,}|(?:(?<![\w-])eyJ[\w-]{8,}|\beyJ[\w-]{8,2000})\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
// The password part of `scheme://user:password@host`.
const URL_PASSWORD_RE = /(\/\/[^\/\s:@]+:)[^\/\s@]+@/g;
// A credential field inside serialized JSON, where the quote after the name hides it from SECRET_FIELD_RE.
const SECRET_JSON_FIELD_RE = /"(authorization|cookie|password|secret|session[_-]?id|token|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|bot[_-]?token)"(\s*:\s*)"(?:[^"\\]|\\.)*"/gi;
const LONG_TOKEN_RE = /[A-Za-z0-9+/_=-]{40,}/g;
// Matches every run of address characters once, so that long text without an address stays fast.
const EMAIL_RE = /[A-Za-z0-9._%+-]+(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?/g;
const SECRET_KEY_NAME_RE = /^(?:authorization|cookie|password|secret|session[_ -]?id|token|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|client[_ -]?secret)$/i;

export const EVENT_BODY_LIMIT = 2048;
export const EVENT_SUMMARY_LIMIT = 220;

/**
 * A long run of mixed-case letters and digits reads as a key; hex digests and plain words do not.
 * @param {string} token
 */
function keyLike(token) {
  return /[a-z]/.test(token) && /[A-Z]/.test(token) && /[0-9]/.test(token);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function redactText(value) {
  let text = typeof value === 'string' ? value : value == null ? '' : String(value);
  return text
    .replace(HIDDEN_CHARACTER_RE, '')
    .replace(LOCAL_PATH_RE, '[local-path]')
    .replace(URL_PASSWORD_RE, '$1[redacted]@')
    .replace(EMAIL_RE, (run, domain) => domain ? '[email]' : run)
    .replace(BEARER_RE, 'Bearer [redacted]')
    .replace(KEY_PREFIX_RE, '[redacted-key]')
    .replace(TOKEN_SHAPE_RE, '[redacted-key]')
    .replace(SECRET_JSON_FIELD_RE, '"$1"$2"[redacted]"')
    .replace(LONG_TOKEN_RE, token => keyLike(token) ? '[redacted-key]' : token)
    .replace(SECRET_FIELD_RE, '$1: [redacted]')
    .replace(SECRET_WORD_RE, '[redacted]');
}

/**
 * One redacted line, capped.
 * @param {unknown} value a string, or any value shown as JSON
 * @param {number} [limit]
 * @returns {string}
 */
export function compactRedacted(value, limit = EVENT_SUMMARY_LIMIT) {
  let text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  text = redactText(String(text || '')).replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit - 3)}...` : text;
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function redactDeep(value) {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      SECRET_KEY_NAME_RE.test(key) ? '[redacted]' : redactDeep(item),
    ]));
  }
  return value;
}

/**
 * A redacted copy of a tool payload, capped: a value whose redacted JSON exceeds the limit becomes a
 * truncated string of it.
 * @param {unknown} value
 * @param {number} [limit]
 * @returns {unknown}
 */
export function redactPayload(value, limit = EVENT_BODY_LIMIT) {
  if (value === undefined || value === null) return value;
  let redacted = redactDeep(value);
  let text = typeof redacted === 'string' ? redacted : JSON.stringify(redacted);
  if (text.length <= limit) return redacted;
  return `${text.slice(0, limit - 3)}...`;
}
