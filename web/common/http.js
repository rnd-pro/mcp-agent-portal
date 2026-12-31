/**
 * JSON over HTTP for panels: cancellation, timeouts and the server's error text.
 *
 * A caller abort rejects with the platform `AbortError` and is not a failure (`isAbortError`).
 * A timeout rejects with the platform `TimeoutError` (`isTimeoutError`); the caller shows its own text for it.
 * Any other failure rejects with a `RequestError` that keeps the HTTP status and the server's `error` text.
 */

export class RequestError extends Error {
  /**
   * @param {string} message
   * @param {object} [details]
   * @param {number} [details.status] HTTP status, or the status of the answer that carried a tool error
   * @param {'http' | 'tool'} [details.kind]
   * @param {string|null} [details.code] stable error code from the server body, when it sent one
   */
  constructor(message, { status = 0, kind = 'http', code = null } = {}) {
    super(message);
    this.name = 'RequestError';
    this.status = status;
    this.kind = kind;
    this.code = code;
  }
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
export function isAbortError(error) {
  return /** @type {any} */ (error)?.name === 'AbortError';
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
export function isTimeoutError(error) {
  return /** @type {any} */ (error)?.name === 'TimeoutError';
}

/**
 * Combines the caller's signal with a timeout.
 * @param {object} [options]
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.timeoutMs]
 * @returns {AbortSignal | undefined}
 */
export function requestSignal({ signal, timeoutMs } = {}) {
  let signals = [
    signal,
    timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null,
  ].filter(Boolean);
  return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
}

/**
 * Reads the server's error text: `{ error: 'text' }`, `{ error: { message } }`, `{ message }` or plain text.
 * @param {Response} res
 * @returns {Promise<RequestError>}
 */
export async function responseError(res) {
  let text = '';
  try {
    text = await res.text();
  } catch {
    text = '';
  }
  let message = text.trim();
  let code = null;
  try {
    let body = JSON.parse(text);
    message = errorText(body) || message;
    code = typeof body?.code === 'string' ? body.code : null;
  } catch {
    // A plain text body is the message.
  }
  return new RequestError(message || `HTTP ${res.status}`, { status: res.status, code });
}

/**
 * @param {any} body
 * @returns {string}
 */
export function errorText(body) {
  let error = body?.error;
  if (typeof error === 'string') return error;
  if (typeof error?.message === 'string') return error.message;
  if (typeof body?.message === 'string') return body.message;
  return '';
}

/**
 * @param {string} url
 * @param {RequestInit & { timeoutMs?: number }} [options]
 * @returns {Promise<any>}
 */
export async function requestJson(url, { signal, timeoutMs, ...init } = {}) {
  let res = await fetch(url, {
    ...init,
    signal: requestSignal({
      signal,
      timeoutMs,
    }),
  });
  if (!res.ok) throw await responseError(res);
  return res.json();
}

/**
 * @param {string} url
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<any>}
 */
export function getJson(url, options = {}) {
  return requestJson(url, options);
}

/**
 * @param {string} url
 * @param {unknown} body
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<any>}
 */
export function postJson(url, body, options = {}) {
  return requestJson(url, {
    ...options,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}
