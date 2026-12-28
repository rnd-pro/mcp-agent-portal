// The Portal side of a delegation's run preparation: gathers the inputs of prepareRunContext from the state
// graph, the portal config and the google-workspace plugin, resolves the task's access scope with its
// capability grant (resource-policy/capability-grant.js), applies the result to the delegate_task
// arguments and keeps the latest record per chat (`runPreparations/<chatId>`), against which the next
// preparation names its triggers.
import { claudeRunGuard } from '../../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';
import { readConfig } from '../config-store.js';
import { pluginServices } from '../plugins/plugin-services.js';
import { projectTabsFor } from '../project-tabs.js';
import { PRODUCTS } from '../google-workspace/permissions.js';
import { agentToolName } from '../google-workspace/workspace-service.js';
import { sourcedFolders } from '../google-workspace/linked-files.js';
import { resolveTaskScope, taskScopeSummary, withRunAccess } from '../google-workspace/task-scope.js';
import { delegatingGrant, intakeCapabilityGrant } from '../resource-policy/capability-grant.js';
import { accessNotes, deriveToolRecord, readCatalog } from '../resource-policy/tool-record.js';
import { isWorkingChat } from '../orchestration/chat-access.js';
import { READ_DIRS_PROVIDER, readDirRefusal } from '../../../packages/agent-pool-mcp/src/runner/read-dirs.js';
import { toolEntries } from '../../../packages/agent-pool-mcp/src/runner/tool-record.js';
import { prepareRunContext } from './run-preparation.js';
import { cloudTeamMemory } from './team-memory-agents.js';

const PREPARATIONS = 'runPreparations';
const BOARD_SOURCE = 'workflow-board';

// MAIN's workspace reference comes only from the board's own root. It never selects the task scope.
function mainWorkspace(stateGraph, options, workItem) {
  if (options.source !== BOARD_SOURCE || !workItem?.id) return null;
  let card = stateGraph.get(`workflowCards/${workItem.id}`);
  if (card?.metadata?.mainRequest !== true || card.parentCardId || card.projectId) return null;
  if ((card.metadata.tracker?.revision ?? null) !== (workItem.inputRevision ?? null)) return null;
  let projectId = card.metadata.requestedProject;
  if (typeof projectId !== 'string' || !projectId.trim()) return null;
  let identity = projectTabsFor(stateGraph).resolveProjectIdentity({ projectId });
  if (identity.status !== 'resolved') return null;
  return stateGraph.get(`projects/${identity.projectId}`) ?? null;
}

function workItemOfChat(stateGraph, chat) {
  let goal = chat?.activeGoalId ? stateGraph.getChatGoal?.(chat.activeGoalId) : null;
  if (!goal) return null;
  return {
    id: goal.id,
    title: goal.title ?? null,
    acceptance: Array.isArray(goal.scenarios) ? goal.scenarios : [],
    inputRevision: null,
  };
}

/**
 * MAIN, an audit and a consultation keep their present rights. Every other run is held to the released files for the tools
 * that reach no others, and works under the limits of a working role when it has a stage or its chat was created by one.
 * @param {object} stateGraph
 * @param {object} args
 * @param {object} options
 * @returns {{working: boolean, linkedOnly: boolean}}
 */
function runLimits(stateGraph, args, { contextChatId, contextChat, source }) {
  // A caller of delegate_task can name the group role itself; the board's own is trusted.
  let main = (source === BOARD_SOURCE && args.resource_group_role === 'main')
    || Boolean(contextChatId && contextChatId === stateGraph.get('orchestrationMain')?.chatId);
  let exempt = main || ['audit', 'consult'].includes(args.stage);
  let staged = Boolean(args.stage) && args.stage !== 'delegate';
  return {
    working: !exempt && (staged || isWorkingChat(stateGraph, contextChatId, contextChat)),
    linkedOnly: !exempt,
  };
}

// Whether every provider that may run the task can be given a folder to read.
function appliesReadDirs({ route, resource_group_routes: routes }) {
  let providers = (route ? [route] : (routes ?? []).map(entry => entry.route)).map(item => item?.provider);
  return providers.length > 0 && providers.every(provider => provider === READ_DIRS_PROVIDER);
}

/**
 * The scope of a run with its tool record and readable folders.
 * @param {import('../google-workspace/task-scope.js').TaskScope} scope
 * @param {object} args
 * @param {object} options
 * @param {string[]} releasedFolders
 */
async function scopeWithAccess(scope, args, { connectedTools = null, toolMode = null, handedFolders = null, resultsFolder = null, sharedCopy = null }, releasedFolders) {
  // An orchestrator only reads, so the files of its card are held like handed-over ones.
  let handed = new Set([...handedFolders?.paths ?? [], ...scope.stage === 'orchestrate' ? resultsFolder?.reports ?? [] : []]);
  if (resultsFolder && scope.working && appliesReadDirs(args) && !readDirRefusal(resultsFolder.dir)) {
    args.read_dirs = [...new Set([...args.read_dirs ?? [], resultsFolder.dir])];
    if (scope.stage === 'orchestrate') handed.add(resultsFolder.dir);
  }
  return withRunAccess(sharedCopy ? { ...scope, sharedCopy } : scope, {
    tools: deriveToolRecord(args, {
      scope,
      catalog: await readCatalog(connectedTools),
      toolMode,
      releasedFolders,
      refusedFolders: handedFolders?.refused,
    }),
    folders: (Array.isArray(args.read_dirs) ? args.read_dirs : []).map(dir => ({
      path: dir,
      handedOver: handed.has(dir),
    })),
  });
}

/**
 * Google access of a route as data: the agents' product levels, the products it may write and whether the
 * task trackers are out of its scope.
 * @param {object|null} workspace the googleWorkspace plugin service
 */
function googleGrantOf(workspace) {
  if (!workspace?.permissions) return null;
  return (route) => {
    let scope = workspace.agentScope ?? null;
    let grant = scope?.enabled ? scope.grant(route) : null;
    let tools = route.working ? toolEntries(route.tools) : [];
    let unlisted = route.working && Boolean(route.tools?.groups.length) && !route.tools.groups.some(group => group.names.length);
    let unusable = product => unlisted || tools.length > 0
      && !tools.some(tool => tool.callable && tool.name.startsWith(agentToolName(product, '')));
    let levels = Object.fromEntries(PRODUCTS.map(product => [
      product,
      unusable(product) ? 'none' : workspace.permissions.agents[product],
    ]));
    return {
      ...levels,
      write: PRODUCTS.filter(product => levels[product] === 'write' && (!grant || grant.write.has(product))),
      trackerDenied: Boolean(scope?.enabled || (scope && route.working)),
      scope: scope?.enabled ? 'enforced' : 'off',
    };
  };
}

/**
 * Prepare the run context of a delegation and apply it to its arguments (mutates `args`): the stage role
 * prompt (unless the caller gave one), the team instructions and the run context.
 * @param {object} stateGraph
 * @param {object} args delegate_task arguments, route resolved
 * @param {object} options
 * @param {string|null} options.contextChatId
 * @param {object|null} options.contextChat
 * @param {string|null} options.projectId
 * @param {ReturnType<typeof cloudTeamMemory>|null} [options.teamMemory] default: the installation's
 * @param {object|null} [options.workspace] default: the google-workspace plugin service
 * @param {object} [options.config] portal config
 * @param {(() => Promise<import('../resource-policy/tool-record.js').Catalog>)|null} [options.connectedTools] the hub's catalog, for the tool record
 * @param {string|null} [options.toolMode] `plan` when the read-only delegate tool was called
 * @param {{paths: string[], refused: string[]}|null} [options.handedFolders] folders the board handed over to the card
 * @param {{dir: string, reports: string[]}|null} [options.resultsFolder] the folder of the card's own stored results, and the
 *   report folders among `read_dirs` of an orchestrator
 * @param {object|null} [options.sharedCopy] the checkout the run shares with other cards, for its guard
 * @returns {Promise<{ preparation: object, refusal: { reason: string, message: string }|null }>}
 */
export async function prepareDelegationContext(stateGraph, args, options) {
  let config = options.config ?? readConfig();
  let workspace = options.workspace !== undefined ? options.workspace : pluginServices.get('googleWorkspace') ?? null;
  let memory = null;
  let unavailable = null;
  try {
    memory = options.teamMemory !== undefined ? options.teamMemory : cloudTeamMemory({
      config,
    });
  } catch (error) {
    unavailable = error;
  }
  let workItem = args.work_item ?? workItemOfChat(stateGraph, options.contextChat);
  // Only the board knows which links have a trusted source; a goal's text can come from an agent.
  if (workItem && options.source !== BOARD_SOURCE) workItem = { ...workItem, linkedFiles: [] };
  let project = options.projectId ? stateGraph.get(`projects/${options.projectId}`) ?? {
    id: options.projectId,
  } : null;
  let globalMain = !project && options.contextChatId && options.contextChatId === stateGraph.get('orchestrationMain')?.chatId;
  let guard = claudeRunGuard({
    stage: args.stage ?? null,
    readOnly: args.read_only === true,
  });
  let capabilityGrant = intakeCapabilityGrant({
    config,
    role: args.agent_slug ?? null,
    projectId: options.projectId ?? null,
    request: args.capability_request ?? null,
    readOnly: guard.readOnly,
    parent: delegatingGrant(stateGraph, options.contextChat),
  });
  // One resolved scope per task: the preparation's access check, Agent Pool's run guard, the hub and a
  // consultation of the task all use it (task-scope.js).
  let scope = await scopeWithAccess(resolveTaskScope({
    config,
    role: args.agent_slug ?? null,
    stage: args.stage ?? null,
    projectId: options.projectId ?? null,
    workItem,
    readOnly: guard.readOnly,
    ...runLimits(stateGraph, args, options),
    capabilities: capabilityGrant,
  }), args, options, options.source === BOARD_SOURCE && workItem?.id ? sourcedFolders(stateGraph.get(`workflowCards/${workItem.id}`)) : []);
  let result = await prepareRunContext({
    route: {
      ...scope,
      verified: true,
    },
    args,
    ...(globalMain ? { mainWorkspace: mainWorkspace(stateGraph, options, workItem) } : {}),
    project: project ? {
      id: options.projectId,
      name: project.name ?? null,
      path: project.path ?? null,
      teamMemoryKey: project.teamMemoryKey ?? null,
    } : null,
    workItem,
    previous: options.contextChatId ? stateGraph.get(`${PREPARATIONS}/${options.contextChatId}`) ?? null : null,
    memory,
    routeAccess: workspace?.routeAccess ?? null,
    googleGrant: googleGrantOf(workspace),
    accessNotes: accessNotes(scope),
    orchestrateOnly: guard.orchestrateOnly,
    teamMemoryRoot: config.agentPortal?.teamMemoryRoot ?? null,
    skillsRoot: config.agentPortal?.skillsRoot ?? null,
    config: config.agentPortal?.teamMemory ?? {},
  });
  delete args.work_item;
  delete args.selected_skills;
  // The Portal delivers the stage skills it resolved; Agent Pool would inject them a second time.
  if (result.record.skills.resolvedBy !== 'agent-pool') delete args.stage_skills;
  delete args.preparation_trigger;
  delete args.capability_request;
  let refusal = result.refusal ?? (unavailable ? {
    reason: 'mandatory_context_unavailable',
    message: `Team Memory cannot be read: ${unavailable.message} Nothing was started.`,
  } : null);
  args.access_scope = scope;
  if (!refusal) {
    if (!args.system_prompt && result.agentPrompt) args.system_prompt = result.agentPrompt;
    if (result.teamInstructions) args.team_instructions = result.teamInstructions;
    if (result.runContext) args.run_context = result.runContext;
  }
  return {
    preparation: {
      ...result.record,
      scope: taskScopeSummary(scope),
      capabilityGrant,
      refusal,
    },
    refusal,
  };
}

/**
 * Keep the latest preparation of a chat.
 * @param {object} stateGraph
 * @param {string} chatId
 * @param {object} preparation
 * @returns {void}
 */
export function recordPreparation(stateGraph, chatId, preparation) {
  stateGraph.commit([
    {
      op: 'set',
      path: `${PREPARATIONS}/${chatId}`,
      value: preparation,
    },
  ], 'run-preparation');
}
