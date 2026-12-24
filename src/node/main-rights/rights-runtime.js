import { scheduleBackendRestart } from '../server/restart-backend.js';

/**
 * The server functions the rights use. Only the backend that listens on a port has them all: another process of the
 * Portal gets no port, and a restart there is refused.
 * @param {any} proxyManager
 * @returns {{portalPort: () => number|null, restart: (onError: (error: Error) => void) => void}}
 */
export function rightsRuntime(proxyManager) {
  let portalPort = () => (proxyManager?.portalMcpUrl ? Number(new URL(proxyManager.portalMcpUrl).port) || null : null);
  return {
    portalPort,
    restart: onError => scheduleBackendRestart({
      proxyManager,
      projectRoot: proxyManager.projectRoot,
      getPort: portalPort,
      onError,
    }),
  };
}
