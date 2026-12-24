// The runtime snapshot for get_orchestrator_status. The scope comes from the verified task binding of the call, never
// from arguments or the session URL: the task's chat must be the chat of MAIN or of a project orchestrator, and the
// caller must be an orchestrator role on a task that has not completed. Any other caller gets computer totals only.
import { createProjectOrchestrators, isOrchestratorAgent } from '../project-orchestrators.js';
import { reportFailure } from './failure.js';
import { runtimeSnapshot } from './index.js';
import {
  limitRuntimeItems,
  renderRuntimeSnapshotText,
  scopeRuntimeSnapshot,
  STATUS_LIST_CAP,
  unknownRuntimeText,
} from './snapshot.js';

/**
 * @param {object} stateGraph
 * @param {string|null|undefined} chatId
 * @returns {{kind: 'main'}|{kind: 'project', projectId: string}|null}
 */
export function runtimeScopeOfChat(stateGraph, chatId) {
  if (!chatId) return null;
  if (stateGraph.get('orchestrationMain')?.chatId === chatId) return { kind: 'main' };
  let record = createProjectOrchestrators({ stateGraph }).findByChat(chatId);
  return record?.projectId ? { kind: 'project', projectId: record.projectId } : null;
}

/**
 * The scope of the caller, verified the way proposal recording verifies it: the hub's task binding, then the Portal's
 * own record of that task's chat.
 * @param {object} options
 * @param {object} options.stateGraph
 * @param {object|null} [options.proxyManager]
 * @param {{verifiedSlug?: string, verifiedTaskId?: string}|null} options.context the hub binding of the call
 * @returns {{kind: 'main'}|{kind: 'project', projectId: string}|{kind: 'totals'}}
 */
export function verifiedRuntimeScope({ stateGraph, proxyManager, context }) {
  let slug = context?.verifiedSlug;
  let taskId = context?.verifiedTaskId;
  if (!slug || !taskId || !isOrchestratorAgent(slug)) return { kind: 'totals' };
  let task = stateGraph.get(`tasks/${taskId}`);
  if (task?.completedAt) return { kind: 'totals' };
  let chatId = task?.chatId ?? proxyManager?.chatWsServer?.taskChatMap?.get(taskId) ?? null;
  return runtimeScopeOfChat(stateGraph, chatId) ?? { kind: 'totals' };
}

/**
 * @param {object} options
 * @param {object} options.stateGraph
 * @param {object|null} [options.proxyManager]
 * @param {{verifiedSlug?: string, verifiedTaskId?: string}|null} [options.context]
 * @param {{full?: boolean}} [options.detail] full lists every item; otherwise the lists are capped
 * @returns {{scope: object, text: string, snapshot: object|null}} snapshot null when it could not be built; text has the reason
 */
export function runtimeStatusView({ stateGraph, proxyManager = null, context = null }, { full = false } = {}) {
  try {
    let scope = verifiedRuntimeScope({ stateGraph, proxyManager, context });
    let scoped = scopeRuntimeSnapshot(runtimeSnapshot.current(), scope);
    return {
      scope,
      text: renderRuntimeSnapshotText(scoped, Date.now(), { full }),
      snapshot: full ? scoped : limitRuntimeItems(scoped, STATUS_LIST_CAP),
    };
  } catch (error) {
    return {
      scope: { kind: 'totals' },
      text: unknownRuntimeText(reportFailure('snapshot could not be built', error)),
      snapshot: null,
    };
  }
}
