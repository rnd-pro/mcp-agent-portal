import { isAbortError, requestJson } from '../../common/http.js';

/**
 * Operation profiles (saved, built-in and effective) and the last host sample of the runtime, read for the isolation
 * view and the routing preview. A missing host sample leaves `host` null instead of failing the view.
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<{ profiles: any, host: any }>}
 */
export async function loadHostFacts({ signal } = {}) {
  let [profiles, host] = await Promise.all([
    requestJson('/api/settings/host-resources', { signal }),
    requestJson('/api/runtime/host', { signal }).catch((error) => {
      if (isAbortError(error)) throw error;
      return null;
    }),
  ]);
  return {
    profiles,
    host,
  };
}
