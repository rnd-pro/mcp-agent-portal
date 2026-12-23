// The Portal side of a delegation's run preparation: gathers the inputs of prepareRunContext from the state
// graph, the portal config and the google-workspace plugin, resolves the task's access scope with its
// capability grant (resource-policy/capability-grant.js), applies the result to the delegate_task
// arguments and keeps the latest record per chat (`runPreparations/<chatId>`), against which the next
// preparation names its triggers.
import { claudeRunGuard } from '../../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';
import { readConfig } from '../config-store.js';
import { pluginServices } from '../plugins/plugin-services.js';
import { PRODUCTS } from '../google-workspace/permissions.js';
import { resolveTaskScope, taskScopeSummary } from '../google-workspace/task-scope.js';
import { delegatingGrant, intakeCapabilityGrant } from '../resource-policy/capability-grant.js';
import { prepareRunContext } from './run-preparation.js';
import { cloudTeamMemory } from './team-memory-agents.js';

const PREPARATIONS = 'runPreparations';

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
 * Google access of a route as data: the agents' product levels, the products it may write and whether the
 * task trackers are out of its scope.
 * @param {object|null} workspace the googleWorkspace plugin service
 */
function googleGrantOf(workspace) {
  if (!workspace?.permissions) return null;
  return (route) => {
    let scope = workspace.agentScope ?? null;
    let grant = scope?.enabled ? scope.grant(route) : null;
    let levels = Object.fromEntries(PRODUCTS.map(product => [
      product,
      workspace.permissions.agents[product],
    ]));
    return {
      ...levels,
      write: PRODUCTS.filter(product => levels[product] === 'write' && (!grant || grant.write.has(product))),
      trackerDenied: Boolean(scope?.enabled),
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
  let project = options.projectId ? stateGraph.get(`projects/${options.projectId}`) ?? {
    id: options.projectId,
  } : null;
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
  let scope = resolveTaskScope({
    config,
    role: args.agent_slug ?? null,
    stage: args.stage ?? null,
    projectId: options.projectId ?? null,
    workItem,
    readOnly: guard.readOnly,
    capabilities: capabilityGrant,
  });
  let result = await prepareRunContext({
    route: {
      ...scope,
      verified: true,
    },
    args,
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
