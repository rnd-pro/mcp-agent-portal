import { postJson } from '../../common/http.js';

// A lost acknowledgement does not imply a lost write. Check the receipt first, then reuse the
// same ID only when the server has no record of the command. The UI follows committed counts.
/**
 * @param {string} id
 * @returns {Promise<Record<string, any>>}
 */
export async function markProjectSeen(id) {
  let requestId = crypto.getRandomValues(new Uint32Array(4)).join('-');
  let send = lookup => postJson('/api/projects/seen', { id, requestId, lookup }, { timeoutMs: 10000 });
  try {
    return await send(false);
  } catch (error) {
    if (error.status && error.status < 500) throw error;
    let result = await send(true);
    if (result.receipt) return result;
    return send(false);
  }
}
