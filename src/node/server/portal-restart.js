import { underDesktop } from '../runtime-continuity/managed-restart.js';
import { runtimeContinuity } from '../runtime-continuity/runtime-continuity.js';
import { scheduleBackendRestart } from './restart-backend.js';

/**
 * The one restart of this backend, for the owner's route, the app menu and MAIN's right.
 * @param {object} options
 * @param {any} options.proxyManager
 * @param {string} options.projectRoot
 * @param {() => number|null} options.getPort
 */
export function portalRestart({ proxyManager, projectRoot, getPort }) {
  let managed = () => runtimeContinuity()?.managedRestart ?? null;

  /** @returns {{reason: string, message: string}|null} */
  function refusal() {
    if (managed()) return managed().refusal();
    if (!underDesktop()) return null;
    return {
      reason: 'runtime_unavailable',
      message: 'The backend is still starting.',
    };
  }

  return {
    refusal,
    /**
     * @param {object} request
     * @param {string} request.actor
     * @param {string|null} [request.taskId]
     * @param {string} [request.id]
     * @param {import('../main-rights/update-authorization.js').RuntimeAuthorization|null} [request.authorization]
     * @param {() => void} [request.onNotRestarted] called when this process goes on
     * @returns {{ok: true, id: string|null}|{ok: false, reason: string, message: string}}
     */
    start(request) {
      if (managed()) return managed().start(request);
      let refused = refusal();
      if (refused) return { ok: false, ...refused };
      // A server that claimed no runtime generation has no drain and no record.
      scheduleBackendRestart({
        proxyManager,
        projectRoot,
        getPort,
        onError(error) {
          console.error('[portal] restart failed:', error.message);
          request.onNotRestarted?.();
        },
      });
      return {
        ok: true,
        id: null,
      };
    },
  };
}
