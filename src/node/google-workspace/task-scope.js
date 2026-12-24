// The resolved access scope of one task (`task-scope/v1`), built once at intake from the agent scope setting
// (agent-scope.js) and the task itself, and used by every route of the task:
// - the run preparation checks Team Memory reads and states the Google grant with it;
// - Agent Pool keeps it on the task, its run guard denies its files in shell and MCP calls, and the per-task
//   secret carries it to the Portal hub, which checks every Google call of the run and of its native
//   sub-agents (they share the run's hub connection) against it;
// - a consultation of the task inherits it read-only (Agent Pool consultationScope), and the work item's
//   `consultation` ({mode, modes, resources}) is the task layer of its consultation modes.
// The tools the run can call (resource-policy/tool-record.js) and the local folders it may read belong to the scope too.
// The deny list of the current setting still applies on top: a later deny only tightens a resolved scope.
import crypto from 'node:crypto';
import { TASK_SCOPE_SCHEMA } from '../../../packages/agent-pool-mcp/src/runner/agent-access.js';
import { consultationLayerOf } from '../../../packages/agent-pool-mcp/src/runner/consultation-modes.js';
import { grantSummary } from '../../../packages/agent-pool-mcp/src/capabilities/grant.js';
import { normalizeAgentScope, trackerSpreadsheetIds } from './agent-scope.js';
import { linkedIds } from './linked-files.js';

export { TASK_SCOPE_SCHEMA };

/** @typedef {import('../../../packages/agent-pool-mcp/src/runner/agent-access.js').TaskScope} TaskScope */

function unique(values) {
  return [...new Set(values)];
}

function fingerprintOf(scope) {
  return crypto.createHash('sha256').update(JSON.stringify(scope)).digest('hex').slice(0, 16);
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
 * @param {{id?: string, title?: string, body?: string, acceptance?: string[]|string, consultation?: object, commitDecisionPending?: boolean, linkedFiles?: string[]}|null} [input.workItem]
 *   `linkedFiles` are the links with a trusted source (linked-files.js)
 * @param {boolean} [input.readOnly] a read-only run never writes
 * @param {boolean} [input.working] the run of a working role (agent-scope.js)
 * @param {boolean} [input.linkedOnly] false for MAIN, an audit and a consultation: no tool is limited to the linked files
 * @param {import('../../../packages/agent-pool-mcp/src/capabilities/grant.js').CapabilityGrant|null} [input.capabilities]
 *   the task's capability grant (resource-policy/capability-grant.js)
 * @returns {TaskScope}
 */
export function resolveTaskScope({ config = {}, role = null, stage = null, projectId = null, workItem = null, readOnly = false, working = false, linkedOnly = true, capabilities = null }) {
  let setting = normalizeAgentScope(config?.plugins?.['google-workspace']?.agentScope ?? {}, {
    trackerIds: trackerSpreadsheetIds(config),
  });
  let roleGrant = role ? setting.roles[role] ?? null : null;
  let projectGrant = projectId ? setting.projects[projectId] ?? null : null;
  let taskFiles = linkedIds(workItem).filter(id => !setting.deny.has(id));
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
      // A linked id may be a folder. For a working role the scope check (agent-scope.js) takes only the files directly inside it,
      // and only when the card records its source; an audit, a consultation and MAIN reach what lies under it.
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
    working: working === true,
    linkedOnly,
    releasedFiles: taskFiles.filter(id => workItem.linkedFiles?.includes(id)),
    revisionGuard: setting.revisionGuard,
    parentFingerprint: null,
    consultation: consultationLayerOf(workItem?.consultation),
    ...(capabilities ? {
      capabilities,
    } : {}),
  };
  return {
    ...scope,
    fingerprint: fingerprintOf(scope),
  };
}

/**
 * The scope with the run's tool record and its readable local folders.
 * @param {TaskScope} scope
 * @param {{tools: TaskScope['tools'], folders: import('../../../packages/agent-pool-mcp/src/runner/agent-access.js').ReadFolder[]}} access
 * @returns {TaskScope}
 */
export function withRunAccess({ fingerprint, ...scope }, { tools, folders }) {
  let next = {
    ...scope,
    ...(tools ? { tools } : {}),
    ...(folders.length ? { folders } : {}),
  };
  return {
    ...next,
    fingerprint: fingerprintOf(next),
  };
}

function toolSummary(tools) {
  return {
    providers: [...new Set(tools.groups.map(group => group.provider))].map((provider) => {
      let groups = tools.groups.filter(group => group.provider === provider);
      return {
        provider,
        callable: groups.filter(group => group.callable).flatMap(group => group.names),
        refused: groups.filter(group => !group.callable).map(({ layer, reason, names, count }) => ({
          layer,
          reason,
          count: count ?? names.length,
        })),
      };
    }),
    warnings: tools.warnings,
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
    releasedFiles: scope.releasedFiles.length,
    allowFiles: scope.allow.files.length,
    allowFolders: scope.allow.folders.length,
    denied: scope.deny.length,
    write: [...scope.write],
    readOnly: scope.readOnly,
    working: scope.working,
    ...(scope.tools ? {
      tools: toolSummary(scope.tools),
    } : {}),
    ...(scope.folders?.length ? {
      folders: scope.folders.map(folder => folder.path),
    } : {}),
    ...(scope.capabilities ? {
      capabilities: grantSummary(scope.capabilities),
    } : {}),
  };
}
