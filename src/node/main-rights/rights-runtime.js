import { callProposalAction } from '../improvement-proposals/proposal-tool.js';
import { resolveWorkflowBoardService } from '../proxy/workflow-board-tools.js';
import { desktopUpdates } from '../runtime-continuity/desktop-update-controller.js';
import { currentBuildIdentity } from '../runtime-continuity/build-identity.js';
import { commitOnMain } from '../runtime-continuity/development-releases.js';
import { changeOutcome } from '../runtime-continuity/change-results.js';
import { portalStateDir } from '../ops/portal-paths.js';
import { runtimeContinuity } from '../runtime-continuity/runtime-continuity.js';
import { portalRestart } from '../server/portal-restart.js';
import { operationHistory } from './operation-history.js';

/**
 * @typedef {object} RightsRuntime
 * @property {() => number|null} portalPort
 * @property {() => string|null} commit the running one
 * @property {ReturnType<typeof portalRestart>} restart
 * @property {import('../runtime-continuity/desktop-update-controller.js').DesktopUpdateController} updates
 * @property {(id: string) => {ended: boolean, ok: boolean}|null} changeOutcome of a restart or an update
 * @property {() => object[]} operationHistory finished operations of this host, oldest first
 * @property {(commit: string) => Promise<boolean>} commitOnMain
 * @property {() => import('../runtime-continuity/development-publication.js').DevelopmentPublication|null} publication
 *   null outside the backend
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
    commit: () => currentBuildIdentity().commit,
    restart: portalRestart({
      proxyManager,
      projectRoot: proxyManager.projectRoot,
      getPort: portalPort,
    }),
    updates: desktopUpdates,
    changeOutcome: id => changeOutcome(portalStateDir(), id),
    operationHistory,
    publication: () => runtimeContinuity()?.publication ?? null,
    commitOnMain,
    boardService,
    recordProposal: async (proposal, context) => callProposalAction('record_proposal', { proposal }, {
      service: await boardService(),
      stateGraph: sg,
      proxyManager,
      context,
    }),
  };
}
