import {
  formatChatGoalIntentPromptBlock,
  formatChatGoalPromptBlock,
  formatChatGoalQueuePromptBlock,
} from '../../iso/chat-goals.js';
import {
  DEFAULT_CHAT_AGENT,
  resolveChatCreationAgent,
  resolveChatDelegationAgent,
} from '../../iso/chat-orchestration.js';
import { prepareDelegationContext, recordPreparation } from '../team-memory/delegation-context.js';
import { withTurnTrigger } from '../team-memory/run-preparation.js';
import { activeGroup, executionOptions } from '../resource-policy/execution-groups.js';
import { resolveRoute } from '../resource-policy/resolve-route.js';
import { routeReasoningEffort } from '../resource-policy/route-effort.js';
import { prepareOrchestratorTurn } from '../orchestration/turn-context.js';
import { delegationTechnicalContext } from '../project-graph/delegation-step.js';
import { chatDelegationRefusal } from './chat-delegation-limits.js';
import { appendRunConfigurationEvents } from '../chat-events/config-events.js';
import { savedSessionOf } from '../session-id.js';
import { HISTORY_UNAVAILABLE_NOTICE, isMissingConversation } from './missing-conversation.js';
import { removalNotice } from '../workspace-lifecycle/conversation-removals.js';

export { DEFAULT_CHAT_AGENT, resolveChatCreationAgent };

export function isDelegateTool(toolName = '') {
  return toolName === 'delegate_task'
    || toolName === 'delegate_task_readonly'
    || toolName === 'mcp_agent-portal_delegate_task'
    || toolName === 'mcp_agent-portal_delegate_task_readonly';
}

function normalizeFiles(files) {
  if (!Array.isArray(files)) return [];
  return [...new Set(files.map(file => String(file || '').trim()).filter(Boolean))];
}

export function normalizeResourceGroup(value) {
  let normalized = String(value ?? '').trim();
  return normalized && normalized !== 'none' ? normalized : null;
}

function chatTitleFromPrompt(prompt = '') {
  let text = String(prompt || '').trim();
  return text.substring(0, 40) + (text.length > 40 ? '...' : '') || 'Delegated task';
}

function projectPathFromChat(sg, chat) {
  if (!chat?.projectId) return null;
  let project = sg.get(`projects/${chat.projectId}`);
  return project?.path || null;
}

function normalizeGoalMessageList(value) {
  if (!value) return [];
  let list = Array.isArray(value) ? value : [value];
  return list
    .filter((item) => item && typeof item === 'object')
    .filter((item) => item.id && (item.text || item.prompt || item.message));
}

function normalizeGoalMessageIds(value) {
  if (!value) return [];
  let list = Array.isArray(value) ? value : [value];
  return [...new Set(list.map(id => String(id || '').trim()).filter(Boolean))];
}

function extractGoalQueueArgs(args = {}) {
  let messages = [
    ...normalizeGoalMessageList(args.goalQueueMessages),
    ...normalizeGoalMessageList(args.goal_queue_messages),
    ...normalizeGoalMessageList(args.queuedGoalMessages),
    ...normalizeGoalMessageList(args.queued_goal_messages),
  ];
  let messageIds = normalizeGoalMessageIds(
    args.goalMessageIds
      || args.goal_message_ids
      || args.goalQueueMessageIds
      || args.goal_queue_message_ids,
  );
  delete args.goalQueueMessages;
  delete args.goal_queue_messages;
  delete args.queuedGoalMessages;
  delete args.queued_goal_messages;
  delete args.goalMessageIds;
  delete args.goal_message_ids;
  delete args.goalQueueMessageIds;
  delete args.goal_queue_message_ids;
  return { messages, messageIds };
}

function resolveGoalQueueMessages(goal, queueArgs = {}) {
  let selected = [...(queueArgs.messages || [])];
  let ids = new Set(queueArgs.messageIds || []);
  if (ids.size && Array.isArray(goal?.queue)) {
    for (let item of goal.queue) {
      if (ids.has(item?.id)) selected.push(item);
    }
  }
  let seen = new Set();
  return selected.filter((item) => {
    let key = item.id || `${item.delivery || ''}:${item.text || item.prompt || item.message}`;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function inferDelegationPolicy(args = {}, context = {}) {
  let approvalMode = args.approval_mode || null;
  let resourceGroup = normalizeResourceGroup(args.resource_group);
  let source = 'agent_pool_default';
  if (context.explicitApprovalMode) source = 'explicit';
  else if (context.chatApprovalMode && approvalMode === context.chatApprovalMode) source = 'chat';
  else if (resourceGroup && !approvalMode) source = 'agent_pool_resource_group';

  let resourceGroupHintsReadOnly = Boolean(resourceGroup && /(?:read.?only|review|audit)/i.test(resourceGroup));
  let readOnly = approvalMode === 'plan'
    ? true
    : approvalMode
      ? false
      : resourceGroupHintsReadOnly ? true : null;

  return {
    accessMode: approvalMode,
    accessModeSource: source,
    readOnly,
    resourceGroup,
    routingOverride: Boolean(context.hasRoutingOverride),
    sessionInherited: Boolean(args.session_id && !context.hasRoutingOverride),
  };
}

function promptWithChatGoal(prompt, chat, sg, chatId, queueArgs = {}, { resumedRework = false } = {}) {
  let body = String(prompt || '');
  let activeGoal = chat?.activeGoalId ? sg.getChatGoal(chat.activeGoalId) : null;
  if (activeGoal) {
    let parts = [];
    if (!resumedRework && !body.includes('[Active Goal]')) parts.push(formatChatGoalPromptBlock(activeGoal));
    let queueBlock = formatChatGoalQueuePromptBlock(
      activeGoal,
      resolveGoalQueueMessages(activeGoal, queueArgs),
    );
    if (queueBlock && !body.includes('[Goal Queue]')) parts.push(queueBlock);
    parts.push(body);
    return parts.filter(Boolean).join('\n\n');
  }
  if (!chat?.goalIntentActive || body.includes('[Goal Intent]')) return body;
  let goalIntentBlock = formatChatGoalIntentPromptBlock({
    chatId,
    projectId: chat.projectId || '',
  });
  return `${goalIntentBlock}\n\n${body}`;
}

/**
 * Prepare delegate_task arguments so every chat-bound entry point follows the
 * same orchestration defaults.
 *
 * @param {object} proxyManager
 * @param {string} toolName
 * @param {object} args
 * @param {object} [options]
 * @param {import('../state-graph.js').StateGraph} [options.stateGraph]
 * @param {string} [options.source]
 * @param {string|null} [options.approvalRole] the role the board resolved for its stage run (stageApprovalRole)
 * @param {object|null} [options.authorization] the approval on the board's card for a model above the approved tier
 * @param {object|null} [options.teamMemory] Team Memory in Google Workspace (default: the installation's, null
 *   when it is not configured)
 * @param {object|null} [options.workspace] the google-workspace plugin service (default: the running one)
 * @returns {Promise<{ args: object, chatId: string|null, parentChatId: string|null, createdChat: object|null, preparation: object }>}
 */
// A delegation the limits refuse: no chat is created and Agent Pool refuses the refused route on launch.
function refusedDelegation(next, refusal, { explicitChatId, parentChatId }) {
  next.route = {
    refused: true,
    deterministic: false,
    provider: null,
    model: null,
    tier: null,
    stage: next.stage ?? null,
    source: 'policy',
    kind: 'delegation_limit',
    reason: refusal.reason,
    message: refusal.message,
    limit: refusal.limit,
    value: refusal.value,
    resolvedBy: 'portal',
  };
  delete next.project_id;
  delete next.chatId;
  delete next.parentChatId;
  return { args: next, chatId: explicitChatId, parentChatId, createdChat: null, delegationRefusal: refusal };
}

function workItemKeyOf(workItem) {
  if (!workItem) return null;
  if (typeof workItem === 'string') return workItem;
  let key = workItem.id ?? workItem.key ?? workItem.cardId ?? null;
  return key ? String(key) : null;
}

export async function prepareDelegateTaskCall(proxyManager, toolName, args = {}, options = {}) {
  let next = { ...(args || {}) };
  if (!isDelegateTool(toolName)) {
    return { args: next, chatId: next.chat_id || next.chatId || null, parentChatId: next.parent_chat_id || next.parentChatId || null, createdChat: null };
  }
  // Only this function resolves a route; a caller's own would reach Agent Pool with a role or an approval it names itself.
  for (let key of ['route', 'resource_group_routes', 'approvalRole', 'approval_role', 'modelAuthorization', 'model_authorization']) delete next[key];
  let queueArgs = extractGoalQueueArgs(next);
  let requestedPrompt = next.prompt;

  let sg = options.stateGraph;
  if (!sg) {
    let mod = await import('../state-graph.js');
    sg = mod.getStateGraph();
  }

  let source = options.source || 'mcp';
  let explicitChatId = next.chat_id || next.chatId || null;
  let parentChatId = next.parent_chat_id || next.parentChatId || null;
  let explicitAgent = next.agent_slug || next.agent || null;
  let explicitApprovalMode = next.approval_mode || null;
  let explicitResourceGroupValue = next.resource_group ?? next.resourceGroup;
  let hasResourceGroupOverride = explicitResourceGroupValue !== undefined
    && explicitResourceGroupValue !== null
    && String(explicitResourceGroupValue).trim() !== '';
  next.resource_group = normalizeResourceGroup(explicitResourceGroupValue);
  delete next.resourceGroup;
  let createdChat = null;
  let contextChatId = explicitChatId;
  let contextChat = explicitChatId ? sg.readWorkingChat(explicitChatId) : null;
  let isChildDelegation = Boolean(parentChatId && !explicitChatId);
  let limitRefusal = chatDelegationRefusal(sg, {
    parentChatId,
    chatId: explicitChatId,
    projectId: next.project_id ?? (parentChatId ? sg.readWorkingChat(parentChatId)?.projectId : null) ?? null,
  });
  if (limitRefusal) return refusedDelegation(next, limitRefusal, { explicitChatId, parentChatId });

  if (isChildDelegation) {
    let parentChat = sg.readWorkingChat(parentChatId) || sg.get(`chats/${parentChatId}`) || null;
    let inheritedForDefaultAgent = !explicitAgent;
    let childAgent = explicitAgent || DEFAULT_CHAT_AGENT;
    let childResourceGroup = next.resource_group
      || (inheritedForDefaultAgent && !hasResourceGroupOverride ? normalizeResourceGroup(parentChat?.resource_group) : null);
    let childApprovalMode = next.approval_mode || (inheritedForDefaultAgent ? parentChat?.approval_mode : null) || null;
    // One logical chat per participant and task: a follow-up of the same task (rework, re-review) resumes the
    // chat of that parent, agent and work item; a new task gets a fresh chat.
    let workItemKey = workItemKeyOf(next.work_item);
    let existingChild = workItemKey && next.new_session !== true
      ? sg.listChats().find(chat => chat.parentChatId === parentChatId
        && chat.agent === childAgent
        && chat.workItemKey === workItemKey)
      : null;
    let child = existingChild || sg.createChat({
      workItemKey,
      name: chatTitleFromPrompt(next.prompt),
      adapter: 'pool',
      agent: childAgent,
      provider: childResourceGroup ? null : (next.provider || null),
      model: childResourceGroup ? null : (next.model || null),
      reasoningEffort: childResourceGroup ? null : (next.reasoningEffort ?? next.reasoning_effort ?? null),
      serviceTier: childResourceGroup ? null : (next.serviceTier ?? next.service_tier ?? null),
      approval_mode: childApprovalMode,
      resource_group: childResourceGroup,
      parentChatId,
      projectId: parentChat?.projectId || null,
      activeGoalId: parentChat?.activeGoalId || null,
      goalIntentActive: Boolean(parentChat?.goalIntentActive),
      goalQueueMode: parentChat?.goalQueueMode || null,
    }, source);
    createdChat = sg.readWorkingChat(child.id) || { id: child.id };
    next.chat_id = child.id;
    contextChatId = child.id;
    contextChat = createdChat;
  }

  if (!contextChat && parentChatId) {
    contextChat = sg.readWorkingChat(parentChatId) || sg.get(`chats/${parentChatId}`) || null;
    contextChatId = parentChatId;
  }

  next.agent_slug = resolveChatDelegationAgent({ explicitAgent, contextChat });
  delete next.agent;

  // A provider or model equal to the chat's own is the chat's route, not an override: the chat's session
  // continues (a board stage re-run passes the card's route every time).
  let hasRoutingOverride = Boolean(
    (next.provider && next.provider !== contextChat?.provider)
    || (next.model && next.model !== contextChat?.model)
    || hasResourceGroupOverride
  );
  if (!next.approval_mode && contextChat?.approval_mode) next.approval_mode = contextChat.approval_mode;
  if (!hasResourceGroupOverride && !next.resource_group && contextChat?.resource_group) {
    next.resource_group = normalizeResourceGroup(contextChat.resource_group);
  }
  if (!hasResourceGroupOverride && !next.resource_group && !next.provider && !next.model
    && !contextChat?.provider && !contextChat?.model) {
    next.resource_group = activeGroup();
  }
  let freshSession = next.new_session === true;
  delete next.new_session;
  if (
    !next.session_id
    && !next.sessionId
    && savedSessionOf(contextChat)
    && !hasRoutingOverride
    && !freshSession
  ) {
    next.session_id = savedSessionOf(contextChat);
  }
  if (!next.cwd) {
    next.cwd = projectPathFromChat(sg, contextChat)
      || (proxyManager?.projectRoot && proxyManager.projectRoot !== '/' ? proxyManager.projectRoot : process.env.HOME);
  }

  if (next.resource_group) {
    delete next.provider;
    delete next.model;
    delete next.reasoningEffort;
    delete next.reasoning_effort;
    delete next.serviceTier;
    delete next.service_tier;
  } else {
    if (!next.provider && contextChat?.provider) next.provider = contextChat.provider;
    if (!next.model && contextChat?.model) next.model = contextChat.model;
    // `default` is the unset value of a chat's effort setting: it names no effort, so it leaves the group's binding to decide.
    if (next.reasoningEffort === 'default') delete next.reasoningEffort;
    if (next.reasoning_effort === 'default') delete next.reasoning_effort;
    if (next.reasoningEffort == null && next.reasoning_effort == null
      && contextChat?.reasoningEffort != null && contextChat.reasoningEffort !== 'default') {
      next.reasoningEffort = contextChat.reasoningEffort;
    }
    if (next.serviceTier == null && next.service_tier == null && contextChat?.serviceTier != null) {
      next.serviceTier = contextChat.serviceTier;
    }
  }

  // The page can still name a lost conversation after the chat went on in a new one.
  if (source === 'chat' && next.session_id && !hasRoutingOverride && savedSessionOf(contextChat)
    && isMissingConversation(sg, contextChatId, next.session_id)) {
    next.session_id = savedSessionOf(contextChat);
  }

  // The rule for finished work removed the conversation on purpose: the start says so and goes on in a fresh one. An
  // approved recovery names its session, and only another decision may replace it.
  let removed = next.session_id && options.preserveSession !== true ? await removalNotice(next.session_id) : null;
  if (!removed && next.session_id && source === 'chat' && isMissingConversation(sg, contextChatId, next.session_id)) {
    removed = HISTORY_UNAVAILABLE_NOTICE;
  }
  if (removed) delete next.session_id;

  if (contextChat) {
    // A rework that resumes its executor session already holds the goal; its prompt is the delta only.
    let resumedRework = next.preparation_trigger === 'rework' && Boolean(next.session_id);
    next.prompt = promptWithChatGoal(next.prompt, contextChat, sg, contextChatId, queueArgs, { resumedRework });
  }
  let files = normalizeFiles(next.files);
  if (files.length) next.files = files;
  else delete next.files;
  // Project Graph findings for the checkout at its working revision (model-free); a caller's own
  // focus_graph is kept as it is.
  let technicalContext = null;
  if (!next.focus_graph && !next.focusGraph) {
    let step = await delegationTechnicalContext(next, options.technicalContext);
    technicalContext = step.record;
    next.prompt = step.prompt;
    if (step.focusGraph) next.focus_graph = step.focusGraph;
  }
  if (removed) next.prompt = `${removed}\n\n${next.prompt}`;
  delete next.chatId;
  delete next.parentChatId;
  if (!next.resource_group) delete next.resource_group;
  // The route of the run from the resource policy (src/node/resource-policy/): global, project, role,
  // stage and task layers. Agent Pool checks it at launch and never re-resolves it. A resource group
  // picks its own profiles in Agent Pool, which checks each against the same policy.
  let projectId = next.project_id ?? contextChat?.projectId ?? null;
  // A standing model approval applies only to the role the board resolved, and only when the run takes that role.
  let approvalRole = options.approvalRole === next.agent_slug ? options.approvalRole : null;
  if (next.resource_group) {
    let role = next.stage || (contextChat?.parentChatId ? 'subagent' : 'orchestrate');
    if (next.stage === 'delegate') role = 'subagent';
    let mainChatId = sg.get('orchestrationMain')?.chatId;
    next.resource_group_role ??= mainChatId && contextChatId === mainChatId ? 'main' : role;
    let profiles = executionOptions(next.resource_group, role, next.resource_group_role, next.agent_slug ?? next.agent);
    if (profiles.length) {
      // Apply project ceilings to every attempt, including a fallback after an earlier provider fails.
      next.resource_group_routes = profiles.map(({ provider, model }) => ({
        provider,
        model,
        route: resolveRoute({
          stage: next.stage ?? null,
          role: next.agent_slug,
          approvalRole,
          projectId,
          provider,
          model,
          complexity: next.complexity,
          authorization: options.authorization ?? null,
        }),
      }));
    }
  } else {
    next.route = resolveRoute({
      stage: next.stage ?? null,
      role: next.agent_slug ?? null,
      approvalRole,
      projectId,
      complexity: next.complexity ?? null,
      provider: next.provider ?? null,
      model: next.model ?? null,
      escalation: next.escalation ?? null,
      authorization: options.authorization ?? null,
    });
    // An effort the caller or the chat names wins over the active group's role binding.
    if (next.reasoningEffort == null && next.reasoning_effort == null) Object.assign(next.route, routeReasoningEffort(next.route));
  }
  if (options.resolveStagePrompt) {
    let resolvedPrompt = await options.resolveStagePrompt(next);
    if (typeof requestedPrompt !== 'string' || !next.prompt.includes(requestedPrompt)) {
      throw new Error('Cannot bind the stage protocol to the delegated prompt.');
    }
    next.prompt = next.prompt.replace(requestedPrompt, () => resolvedPrompt);
    requestedPrompt = resolvedPrompt;
  }
  // Roles, project context, permissions, task and skills from the current policy and Team Memory, at every
  // intake (src/node/team-memory/run-preparation.js).
  let { preparation, refusal: preparationRefusal } = await prepareDelegationContext(sg, next, {
    ...options,
    connectedTools: options.connectedTools ?? proxyManager?.connectedTools ?? null,
    toolMode: toolName.endsWith('_readonly') ? 'plan' : null,
    contextChatId,
    contextChat,
    projectId,
  });
  // A MAIN or project orchestrator turn: checkpoint restore, compaction and the context budget.
  let { turnContext, refusal: contextRefusal } = prepareOrchestratorTurn({
    stateGraph: sg,
    orchestration: options.orchestration ?? proxyManager?.workflowBoardService?.orchestration ?? null,
    args: next,
    chatId: contextChatId,
    chatPrompt: requestedPrompt,
    preserveSession: options.preserveSession === true,
  });
  preparation = withTurnTrigger(preparation, turnContext);
  // Agent Pool refuses a refused route on every launch path, so a run whose mandatory context cannot be
  // resolved or does not fit never starts; the board parks its card with the reason.
  let refusal = preparationRefusal ?? contextRefusal;
  if (refusal) {
    next.route = {
      refused: true,
      deterministic: false,
      provider: null,
      model: null,
      tier: null,
      stage: next.stage ?? null,
      source: 'policy',
      kind: 'context',
      reason: refusal.reason,
      message: refusal.message,
      transient: refusal.transient === true,
      ...(refusal.mandatoryTokens ? {
        mandatoryTokens: refusal.mandatoryTokens,
        limitTokens: refusal.limitTokens,
      } : {}),
      resolvedBy: 'portal',
    };
  }
  let previousPreparation = contextChatId ? sg.get(`runPreparations/${contextChatId}`) ?? null : null;
  if (contextChatId) recordPreparation(sg, contextChatId, preparation);
  appendRunConfigurationEvents(sg, {
    chatId: contextChatId,
    args: next,
    preparation,
    previousPreparation,
    turnContext,
    createdChat,
    parentChatId,
    chatSessionId: contextChat?.sessionId ?? null,
    routingOverride: hasRoutingOverride,
    historyMissing: Boolean(removed),
  });
  delete next.project_id;
  delete next.complexity;
  delete next.escalation;
  let delegationPolicy = inferDelegationPolicy(next, {
    explicitApprovalMode,
    chatApprovalMode: contextChat?.approval_mode || null,
    hasRoutingOverride,
  });
  return { args: next, chatId: next.chat_id || contextChatId || null, parentChatId, createdChat, delegationPolicy, turnContext, preparation, technicalContext };
}

const RG_NOT_FOUND_RE = /❌\s+Resource group\s+`([^`]+)`\s+not found\./;
const RG_AT_CAPACITY_RE = /⚠️\s+Resource group\s+`([^`]+)`\s+is at capacity\s+\((\d+)\/(\d+)\s+active tasks?\)/;
const RG_AVAILABLE_HEADER_RE = /Available resource groups\s*\(\d+\):/;
const RG_ALT_LINE_RE = /^\s*-\s*`([^`]+)`\s*(?:\((.+)\))?/;

function parseAvailableGroupLines(text) {
  let section = text.split(RG_AVAILABLE_HEADER_RE)[1];
  if (!section) return [];
  let results = [];
  let lines = section.trim().split('\n');
  for (let line of lines) {
    let match = line.match(RG_ALT_LINE_RE);
    if (!match) continue;
    let entry = { name: match[1] };
    let details = match[2] || '';

    let providerMatch = details.match(/provider:\s*([^,)]+)/);
    if (providerMatch) entry.provider = providerMatch[1].trim();

    let modelMatch = details.match(/model:\s*([^,)]+)/);
    if (modelMatch) entry.model = modelMatch[1].trim();

    let capMatch = details.match(/capacity:\s*(\d+)\/(\d+)/);
    if (capMatch) {
      entry.capacity = {
        active: parseInt(capMatch[1], 10),
        max: parseInt(capMatch[2], 10),
      };
    }

    let fallbackMatch = details.match(/fallback:\s*(.+)/);
    if (fallbackMatch) {
      entry.fallbackProfiles = fallbackMatch[1]
        .split(' -> ')
        .map((s) => s.trim())
        .filter(Boolean);
    }

    results.push(entry);
  }
  return results;
}

/**
 * Parse resource group failure diagnostics from an Agent Pool delegate_task
 * error response. Returns structured data that can be surfaced safely through
 * public Agent Portal tools without exposing raw Agent Pool internals.
 *
 * @param {string} errorText
 * @returns {object|null}
 */
export function parseResourceGroupDiagnostics(errorText = '') {
  let text = String(errorText || '');
  let notFoundMatch = text.match(RG_NOT_FOUND_RE);
  if (notFoundMatch) {
    let availableGroups = parseAvailableGroupLines(text);
    return {
      errorKind: 'not_found',
      groupName: notFoundMatch[1],
      reason: `The requested resource group is not configured in this workspace.`,
      availableGroups,
      availableCount: availableGroups.length,
    };
  }

  let capacityMatch = text.match(RG_AT_CAPACITY_RE);
  if (capacityMatch) {
    let availableGroups = parseAvailableGroupLines(text);
    return {
      errorKind: 'at_capacity',
      groupName: capacityMatch[1],
      capacity: {
        active: parseInt(capacityMatch[2], 10),
        max: parseInt(capacityMatch[3], 10),
      },
      reason: `The requested resource group has no available capacity.`,
      availableGroups,
      availableCount: availableGroups.length,
    };
  }

  return null;
}

export function extractResourceGroupDiagnostics(result = {}) {
  let text = result?.content?.[0]?.text || '';
  return parseResourceGroupDiagnostics(text);
}

export default {
  DEFAULT_CHAT_AGENT,
  isDelegateTool,
  prepareDelegateTaskCall,
  resolveChatCreationAgent,
};
