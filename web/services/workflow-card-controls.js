// Owner controls of a card: the actions with their availability, a preview, and a command. A refused
// command (stale, repeated or conflicting: HTTP 409) resolves with its body, which carries the current
// state the view shows.
const CONTROLS_ENDPOINT = '/api/workflow-board/card/controls';

async function requestJson(url, init, { allowConflict = false } = {}) {
  let response = await globalThis.fetch(url, init);
  if (!response.ok && !(allowConflict && response.status === 409)) {
    throw new Error(`Card controls failed: API returned HTTP ${response.status}.`);
  }
  let payload = await response.json();
  if (payload?.error) throw new Error(`Card controls failed: ${payload.error}`);
  return payload;
}

function post(input) {
  return {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(input),
  };
}

/**
 * @param {string} cardId
 * @returns {Promise<object>}
 */
export function fetchCardControls(cardId) {
  return requestJson(`${CONTROLS_ENDPOINT}?cardId=${encodeURIComponent(cardId)}`, {
    headers: {
      Accept: 'application/json',
    },
  });
}

/**
 * @param {{cardId: string, action: string, params?: object}} input
 * @returns {Promise<object>}
 */
export function previewCardControl(input) {
  return requestJson(`${CONTROLS_ENDPOINT}/preview`, post(input));
}

/**
 * @param {{cardId: string, action: string, commandId: string, expectedVersion: number, params?: object, reason?: string}} input
 * @returns {Promise<object>}
 */
export function applyCardControl(input) {
  return requestJson(`${CONTROLS_ENDPOINT}/apply`, post(input), { allowConflict: true });
}
