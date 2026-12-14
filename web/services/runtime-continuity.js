// The running Portal build, its health, the staged releases cards carry and the recent activations.
const CONTINUITY_ENDPOINT = '/api/runtime/continuity';

/**
 * @returns {Promise<object>}
 */
export async function fetchRuntimeContinuity() {
  let response = await globalThis.fetch(CONTINUITY_ENDPOINT, {
    headers: {
      Accept: 'application/json',
    },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}
