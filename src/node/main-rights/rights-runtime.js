import { callProposalAction } from '../improvement-proposals/proposal-tool.js';
import { resolveWorkflowBoardService } from '../proxy/workflow-board-tools.js';
import { desktopUpdates } from '../runtime-continuity/desktop-update-controller.js';
import { scheduleBackendRestart } from '../server/restart-backend.js';

/**
 * @typedef {object} RightsRuntime
 * @property {() => number|null} portalPort
 * @property {(onError: (error: Error) => void) => void} restart
 * @property {import('../runtime-continuity/desktop-update-controller.js').DesktopUpdateController} updates
 * @property {() => Promise<any>} boardService
 * @property {(proposal: object, context: any) => Promise<any>} recordProposal
 */

/**
 * The server functions the rights use. Only the backend that listens on a port has them all: another process of the
 * Portal gets no port, and a restart there is refused.
 * @param {any} proxyManager
 * @param {any} sg state graph
 * @param {any} [options] options of the tool call, for the board service
 * @returns {RightsRuntime}
 */
export function rightsRuntime(proxyManager, sg, options = {}) {
  let portalPort = () => (proxyManager?.portalMcpUrl ? Number(new URL(proxyManager.portalMcpUrl).port) || null : null);
  // The board of this process, never a forwarded call: a forwarded one would lose who calls.
  let boardService = () => resolveWorkflowBoardService(proxyManager, {
    ...options,
    stateGraph: sg,
    disableLiveWorkflowBackend: true,
  });
  return {
    portalPort,
    restart: onError => scheduleBackendRestart({
      proxyManager,
      projectRoot: proxyManager.projectRoot,
      getPort: portalPort,
      onError,
    }),
    updates: desktopUpdates,
    boardService,
    recordProposal: async (proposal, context) => callProposalAction('record_proposal', { proposal }, {
      service: await boardService(),
      stateGraph: sg,
      proxyManager,
      context,
    }),
  };
}
