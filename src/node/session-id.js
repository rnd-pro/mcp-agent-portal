const SESSION_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

export const INVALID_SESSION_ID_MESSAGE = 'Invalid sessionId: expected 8 to 128 characters of letters, digits, "_" or "-", starting with a letter or digit. The chat keeps its current session.';

/**
 * Accepts a session id of 8 to 128 characters: letters, digits, `_` and `-`, starting with a letter or digit.
 * @param {unknown} value
 * @returns {string | null}
 */
export function validSessionId(value) {
  return typeof value === 'string' && SESSION_ID_SHAPE.test(value) ? value : null;
}
