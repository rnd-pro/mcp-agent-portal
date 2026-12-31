export const DESKTOP_ERROR_CODES = Object.freeze(['preview_stale', 'drain_timeout', 'signature_invalid']);

/**
 * @param {string} code
 * @param {string} message
 * @returns {Error & {code: string}}
 */
export function desktopError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * @param {unknown} error
 * @returns {string|null} the stable code when the error carries a known one
 */
export function knownDesktopErrorCode(error) {
  let code = /** @type {any} */ (error)?.code;
  return DESKTOP_ERROR_CODES.includes(code) ? code : null;
}
