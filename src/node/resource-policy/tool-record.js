// The tool record of a run (Agent Pool runner/tool-record.js): which tools connected to the hub the run can call, per CLI
// provider of its route, and the layer that decides. It is derived from the rules that decide a call - the run guard, the
// allowed tools of the role in the resource group, the Google scope - and has no list of its own. For a working role it
// binds the launch, the run guard and the hub; for MAIN, an audit and a chat it is information.
import { claudeRunGuard, decideToolUse, isAuditGuard } from '../../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';
import { loadConfig } from '../../../packages/agent-pool-mcp/src/runner/config.js';
import { groupToolList, runApprovalMode } from '../../../packages/agent-pool-mcp/src/runner/run-profile.js';
import { listEntryNames, toolEntries, TOOL_LAYERS } from '../../../packages/agent-pool-mcp/src/runner/tool-record.js';
import { getGroup, groupRoleKey, resolveGroupRole } from '../../../packages/agent-pool-mcp/src/tools/groups.js';
import { googleToolRefusal, LINKED_FILE_TOOLS } from '../google-workspace/agent-scope.js';
import { PRODUCTS } from '../google-workspace/permissions.js';
import { agentToolName } from '../google-workspace/workspace-service.js';

const CLI_PREFIX = 'mcp__agent-portal__';
// Only Claude Code takes a list of allowed tools, and only outside its bypass mode does the list decide.
const ROLE_LIST_PROVIDER = 'claude';
const CATALOG_TIMEOUT_MS = 10_000;

export const TOOL_WARNINGS = Object.freeze({
  UNKNOWN: 'unknown_tool',
  CONTRADICTION: 'listed_but_refused',
  LINKED_UNREACHABLE: 'linked_files_unreachable',
  FOLDER: 'folder_refused',
});

/** @typedef {{name: string, inputSchema?: any, annotations?: {readOnlyHint?: boolean}}} CatalogTool */

/**
 * The hub's catalog, or null when it cannot be read in time: the run then starts without a record.
 * @param {(() => Promise<CatalogTool[]>)|null|undefined} connectedTools
 * @returns {Promise<CatalogTool[]|null>}
 */
export async function readCatalog(connectedTools) {
  if (!connectedTools) return null;
  let timer;
  let late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), CATALOG_TIMEOUT_MS);
  });
  try {
    return await Promise.race([connectedTools(), late]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What the run context says about the tools and folders of a working role.
 * @param {import('../google-workspace/task-scope.js').TaskScope} scope
 * @returns {string[]}
 */
export function accessNotes(scope) {
  if (!scope.working) return [];
  let entries = toolEntries(scope.tools);
  let notes = [...new Set(entries.map(entry => entry.provider))].map((provider) => {
    let own = entries.filter(entry => entry.provider === provider);
    let callable = own.filter(entry => entry.callable).map(entry => entry.name);
    let refused = own.filter(entry => !entry.callable).map(entry => entry.name);
    let text = refused.length < callable.length
      ? `all connected ones${refused.length ? ` except ${refused.join(', ')}` : ''}` : callable.join(', ') || 'none';
    return `Portal tools this run can call (${provider}): ${text}. Every other one is refused, through call_tool too.`;
  });
  let linkedOnly = LINKED_FILE_TOOLS.map(tool => agentToolName('drive', tool))
    .filter(name => entries.some(entry => entry.name === name && entry.callable));
  if (linkedOnly.length) notes.push(`${linkedOnly.join(', ')}: only for the files linked in this task.`);
  let folders = (scope.folders ?? []).filter(folder => folder.handedOver).map(folder => folder.path);
  if (folders.length) notes.push(`Folders handed over to this card, for reading only: ${folders.join(', ')}.`);
  return notes;
}

function googleProductOf(name) {
  return PRODUCTS.find(product => name.startsWith(agentToolName(product, ''))) ?? null;
}

// One call per action a tool offers, on the run's own card: the guard judges the call, not the tool name.
function probesOf(tool, workItemId) {
  if (tool.name === 'call_tool') {
    return [{
      name: 'get_portal_status',
      arguments: {},
    }];
  }
  let actions = tool.inputSchema?.properties?.action?.enum;
  return (Array.isArray(actions) && actions.length ? actions : [undefined]).map(action => ({
    ...(action === undefined ? {} : { action }),
    ...(workItemId ? { cardId: workItemId } : {}),
  }));
}

function guardRefuses(tool, guard, workItemId) {
  return probesOf(tool, workItemId).every(input => decideToolUse({
    tool_name: `${CLI_PREFIX}${tool.name}`,
    tool_input: input,
  }, guard) !== null);
}

/**
 * The decision for one tool: the run guard first, as it answers first in a run, then the role list, then the Google scope.
 * @param {CatalogTool} tool
 * @param {{guard: object, roleList: string[]|null, scope: import('../google-workspace/task-scope.js').TaskScope}} run
 * @returns {{callable: boolean, layer: string|null, reason: string|null, code?: string}}
 */
function decideTool(tool, { guard, roleList, scope }) {
  let refused = (layer, reason, code) => ({
    callable: false,
    layer,
    reason,
    code,
  });
  if (guardRefuses(tool, guard, scope.workItemId)) {
    return refused(TOOL_LAYERS.RUN_GUARD, `the ${scope.stage ?? 'delegation'} stage may not call it`, 'guard');
  }
  if (roleList && !roleList.some(entry => listEntryNames(entry, tool.name))) {
    return refused(TOOL_LAYERS.ROLE_LIST, 'the list does not name it', 'not_listed');
  }
  let product = googleProductOf(tool.name);
  if (product) {
    let refusal = googleToolRefusal({
      product,
      tool: tool.name.slice(agentToolName(product, '').length),
      readOnly: tool.annotations?.readOnlyHint === true,
    }, {
      enabled: scope.enforced,
      working: scope.working,
      taskFiles: scope.taskFiles,
      restricted: scope.allow.files.length > 0 || scope.allow.folders.length > 0,
      write: new Set(scope.write),
    });
    if (refusal) return refused(TOOL_LAYERS.GOOGLE_SCOPE, refusal.message, refusal.reason);
  }
  return {
    callable: true,
    layer: null,
    reason: null,
  };
}

function listWarnings(roleList, tools, decisions, scope) {
  let warnings = [];
  for (let entry of roleList.filter(item => item.startsWith('mcp__'))) {
    let named = tools.filter(tool => listEntryNames(entry, tool.name));
    if (!named.length) {
      warnings.push({
        code: TOOL_WARNINGS.UNKNOWN,
        name: entry,
        layer: TOOL_LAYERS.ROLE_LIST,
      });
      continue;
    }
    let refusing = named.map(tool => decisions.get(tool.name)).filter(decision => ['guard', 'write_not_granted'].includes(decision.code));
    if (refusing.length === named.length) {
      warnings.push({
        code: TOOL_WARNINGS.CONTRADICTION,
        name: entry,
        layer: refusing[0].layer,
      });
    }
  }
  if (!scope.working || !scope.taskFiles.length) return warnings;
  for (let name of LINKED_FILE_TOOLS.map(tool => agentToolName('drive', tool))) {
    if (decisions.get(name)?.code !== 'not_listed') continue;
    warnings.push({
      code: TOOL_WARNINGS.LINKED_UNREACHABLE,
      name: `${CLI_PREFIX}${name}`,
      layer: TOOL_LAYERS.ROLE_LIST,
    });
  }
  return warnings;
}

function groupsOf(provider, decisions) {
  let groups = new Map();
  for (let [name, { callable, layer, reason }] of decisions) {
    let key = JSON.stringify([callable, layer, reason]);
    if (!groups.has(key)) {
      groups.set(key, {
        provider,
        callable,
        layer,
        reason,
        names: [],
      });
    }
    groups.get(key).names.push(name);
  }
  return [...groups.values()];
}

function resourceGroupOf(args) {
  let group = args.resource_group ? getGroup(args.cwd ?? process.cwd(), args.resource_group) : null;
  if (!group) return null;
  let stage = args.stage || args.role || args.agent || args.agent_slug;
  return resolveGroupRole(group, groupRoleKey(group, args.resource_group_role, stage, args.agent_slug || args.agent));
}

/**
 * Derive the tool record of a run from its delegate_task arguments, route resolved.
 * @param {object} args
 * @param {object} run
 * @param {import('../google-workspace/task-scope.js').TaskScope} run.scope the task scope, without the record
 * @param {CatalogTool[]|null} run.tools the hub's catalog
 * @param {string|null} [run.toolMode] `plan` when the read-only delegate tool was called
 * @param {string[]} [run.refusedFolders] handed-over folders that no longer pass their check
 * @returns {import('../../../packages/agent-pool-mcp/src/runner/tool-record.js').ToolRecord|null}
 */
export function deriveToolRecord(args, { scope, tools, toolMode = null, refusedFolders = [] }) {
  let routes = args.route ? [args.route] : (args.resource_group_routes ?? []).map(entry => entry.route);
  let providers = [...new Set(routes.filter(route => route && !route.refused).map(route => route.provider).filter(Boolean))];
  let warnings = refusedFolders.map(name => ({
    code: TOOL_WARNINGS.FOLDER,
    name,
    layer: null,
  }));
  if (!tools) {
    return warnings.length ? {
      groups: [],
      warnings,
    } : null;
  }
  let resourceGroup = resourceGroupOf(args);
  let groups = [];
  for (let provider of providers) {
    let guard = claudeRunGuard({
      stage: args.stage ?? null,
      provider,
      readOnly: args.read_only === true,
      access: {
        enforced: false,
        deniedIds: [],
      },
      operations: null,
      workItemId: scope.workItemId,
      commitDecisionCardId: scope.commitDecisionCardId ?? null,
    });
    let mode = runApprovalMode(args, {
      audit: isAuditGuard(guard),
      toolMode: toolMode ?? loadConfig().safety.defaultApprovalMode,
      resourceGroup,
    });
    let list = groupToolList(resourceGroup, provider);
    let applies = provider === ROLE_LIST_PROVIDER && mode !== 'yolo' && list.length > 0;
    let decisions = new Map(tools.map(tool => [tool.name, decideTool(tool, {
      guard,
      roleList: applies ? list : null,
      scope,
    })]));
    groups.push(...groupsOf(provider, decisions));
    if (applies) warnings.push(...listWarnings(list, tools, decisions, scope));
  }
  return {
    groups,
    warnings,
  };
}
