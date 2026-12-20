// The resolved access scope of one task (`task-scope/v1`), built once at intake from the agent scope setting
// (agent-scope.js) and the task itself, and used by every route of the task:
// - the run preparation checks Team Memory reads and states the Google grant with it;
// - Agent Pool keeps it on the task, its run guard denies its files in shell and MCP calls, and the per-task
//   secret carries it to the Portal hub, which checks every Google call of the run and of its native
//   sub-agents (they share the run's hub connection) against it;
// - a consultation of the task inherits it read-only (Agent Pool consultationScope), and the work item's
//   `consultation` ({mode, modes, resources}) is the task layer of its consultation modes.
// The deny list of the current setting still applies on top: a later deny only tightens a resolved scope.
import crypto from 'node:crypto';
import { TASK_SCOPE_SCHEMA } from '../../../packages/agent-pool-mcp/src/runner/agent-access.js';
import { consultationLayerOf } from '../../../packages/agent-pool-mcp/src/runner/consultation-modes.js';
import { grantSummary } from '../../../packages/agent-pool-mcp/src/capabilities/grant.js';
import { googleIdsIn, normalizeAgentScope, trackerSpreadsheetIds } from './agent-scope.js';

export { TASK_SCOPE_SCHEMA };

/** @typedef {import('../../../packages/agent-pool-mcp/src/runner/agent-access.js').TaskScope} TaskScope */

function textList(value) {
  if (Array.isArray(value)) return value.map(item => String(item ?? '')).filter(Boolean);
  return value ? [String(value)] : [];
}

function unique(values) {
  return [...new Set(values)];
}

/**
 * Whether a route value is a resolved task scope rather than a route the hub derived per call.
 * @param {any} route
 * @returns {boolean}
 */
export function isTaskScope(route) {
  return route?.schema === TASK_SCOPE_SCHEMA && typeof route.fingerprint === 'string';
}

/**
 * Resolve the scope of one task.
 * @param {object} input
 * @param {object} input.config portal config (`plugins["google-workspace"].agentScope`, `plugins["tracker-queue"]`)
 * @param {string|null} [input.role] agent slug of the route
 * @param {string|null} [input.stage]
 * @param {string|null} [input.projectId]
 * @param {{id?: string, title?: string, body?: string, acceptance?: string[]|string, consultation?: object, commitDecisionPending?: boolean}|null} [input.workItem]
 * @param {boolean} [input.readOnly] a read-only run never writes
 * @param {import('../../../packages/agent-pool-mcp/src/capabilities/grant.js').CapabilityGrant|null} [input.capabilities]
 *   the task's capability grant (resource-policy/capability-grant.js)
 * @returns {TaskScope}
 */
export function resolveTaskScope({ config = {}, role = null, stage = null, projectId = null, workItem = null, readOnly = false, capabilities = null }) {
  let setting = normalizeAgentScope(config?.plugins?.['google-workspace']?.agentScope ?? {}, {
    trackerIds: trackerSpreadsheetIds(config),
  });
  let roleGrant = role ? setting.roles[role] ?? null : null;
  let projectGrant = projectId ? setting.projects[projectId] ?? null : null;
  let taskFiles = googleIdsIn([
    workItem?.title,
    workItem?.body,
    ...textList(workItem?.acceptance),
  ].join('\n')).filter(id => !setting.deny.has(id));
  let write = readOnly ? [] : (roleGrant?.write ?? []).filter(product => !projectGrant || projectGrant.write.includes(product));
  let scope = {
    schema: TASK_SCOPE_SCHEMA,
    enforced: setting.enabled,
    role,
    stage,
    projectId,
    workItemId: workItem?.id ? String(workItem.id) : null,
    commitDecisionCardId: workItem?.id && workItem.commitDecisionPending ? String(workItem.id) : null,
    taskFiles,
    allow: {
      files: unique([
        ...setting.allow.files,
        ...(roleGrant?.files ?? []),
        ...(projectGrant?.files ?? []),
        ...taskFiles,
      ]),
      // A linked id may be a folder: the task's own folder grants what lies under it.
      folders: unique([
        ...setting.allow.folders,
        ...(roleGrant?.folders ?? []),
        ...(projectGrant?.folders ?? []),
        ...taskFiles,
      ]),
    },
    write,
    deny: [...setting.deny],
    readOnly: readOnly === true,
    revisionGuard: setting.revisionGuard,
    parentFingerprint: null,
    consultation: consultationLayerOf(workItem?.consultation),
    ...(capabilities ? {
      capabilities,
    } : {}),
  };
  return {
    ...scope,
    fingerprint: crypto.createHash('sha256').update(JSON.stringify(scope)).digest('hex').slice(0, 16),
  };
}

/**
 * The scope summary a run preparation records (the files themselves stay on the task).
 * @param {TaskScope} scope
 */
export function taskScopeSummary(scope) {
  return {
    fingerprint: scope.fingerprint,
    enforced: scope.enforced,
    role: scope.role,
    stage: scope.stage,
    projectId: scope.projectId,
    taskFiles: scope.taskFiles.length,
    allowFiles: scope.allow.files.length,
    allowFolders: scope.allow.folders.length,
    denied: scope.deny.length,
    write: [...scope.write],
    readOnly: scope.readOnly,
    ...(scope.capabilities ? {
      capabilities: grantSummary(scope.capabilities),
    } : {}),
  };
}
