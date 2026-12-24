// Failures as the snapshot shows them: a fixed text and an error code. Messages can hold private paths and advice
// meant for a person at the computer, so the details go to the log only.
const logged = new Map();

/**
 * @param {any} error an error, or the plain `{code, name, message}` a worker sent
 * @returns {string}
 */
function errorCode(error) {
  let code = error?.code ?? error?.name;
  return typeof code === 'string' && /^[\w-]{1,40}$/.test(code) ? code : 'no code';
}

/**
 * Log the details of a failure, once while the same failure repeats.
 * @param {string} what fixed text without data
 * @param {any} error
 * @returns {string} the text to show
 */
export function reportFailure(what, error) {
  let details = String(error?.stack ?? error?.message ?? error);
  if (logged.get(what) !== details) {
    logged.set(what, details);
    console.error(`[runtime-snapshot] ${what}: ${details}`);
  }
  return `${what} (${errorCode(error)})`;
}
