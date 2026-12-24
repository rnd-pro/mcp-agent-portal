import { resolveWorkflowBoardService } from '../proxy/workflow-board-tools.js';
import { desktopUpdates } from '../runtime-continuity/desktop-update-controller.js';
import { scheduleBackendRestart } from '../server/restart-backend.js';

/**
 * The server functions the rights use. Only the backend that listens on a port has them all: another process of the
 * Portal gets no port, and a restart there is refused.
 * @param {any} proxyManager
 * @param {any} [options] options of the tool call, for the board service
 * @returns {{portalPort: () => number|null, restart: (onError: (error: Error) => void) => void,
 *   updates: import('../runtime-continuity/desktop-update-controller.js').DesktopUpdateController,
 *   boardService: () => Promise<any>}}
 */
export function rightsRuntime(proxyManager, options = {}) {
  let portalPort = () => (proxyManager?.portalMcpUrl ? Number(new URL(proxyManager.portalMcpUrl).port) || null : null);
  return {
    portalPort,
    restart: onError => scheduleBackendRestart({
      proxyManager,
      projectRoot: proxyManager.projectRoot,
      getPort: portalPort,
      onError,
    }),
    updates: desktopUpdates,
    // The board of this process, never a forwarded call: a forwarded one would lose who calls.
    boardService: () => resolveWorkflowBoardService(proxyManager, { ...options, disableLiveWorkflowBackend: true }),
  };
}
