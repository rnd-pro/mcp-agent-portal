/**
 * Limits of chat settings an identified agent run may set. A chat's approval mode and resource group decide the
 * limits of the runs in that chat, so an agent run may set them only within its own limits. The baseline is
 * server-owned and never read from the payload, in this order: the verified caller's live run on a card, then the
 * record of its verified task (tasks/<id>, written by Agent Pool's created notification), and otherwise the most
 * restrictive usable limits (mode plan, active group). A request is checked once, before any side effect, by
 * guardChatRequest. Provider and model add no rule here: every launch still passes through the route resolver,
 * which applies the policy ceiling to explicit models.
 *
 * @module server/chat-limit-guard
 */

import { childLimitRefusal, approvalRank } from '../orchestration/card-limits.js';
import { resolveRoute } from '../resource-policy/resolve-route.js';
import { activeGroup } from '../resource-policy/execution-groups.js';
import { verifiedRunLimitsOf } from './agent-identity-resolver.js';
import { CALLER_TYPE } from './principal.js';
import { journalOrLog } from './caller-audit.js';
import { recordIdOf } from './caller-actions.js';

const CLEARING_VALUES = new Set([null, '', 'none']);

const FIELD_NAMES = Object.freeze({
  approvalMode: 'approval_mode',
  resourceGroup: 'resource_group',
});

const UNIDENTIFIED = Object.freeze({ type: CALLER_TYPE.UNIDENTIFIED, name: 'unidentified', taskId: null, runId: null });

/**
 * The limit values a chat request carries, under either spelling. Absent values stay undefined.
 * @param {object} [source]
 * @returns {{approval_mode: string|null|undefined, resource_group: string|null|undefined}}
 */
export function requestedChatLimits(source = {}) {
  return {
    approval_mode: source.approval_mode !== undefined ? source.approval_mode : source.approvalMode,
    resource_group: source.resource_group !== undefined ? source.resource_group : source.resourceGroup,
  };
}

/**
 * Limits recorded for a verified task. A mode Agent Pool did not record ('unknown' or absent) yields no limits.
 * @param {object} sg state graph
 * @param {string|null} taskId
 * @returns {{approvalMode: string, resourceGroup: string|null}|null}
 */
function taskRecordLimitsOf(sg, taskId) {
  if (!taskId) return null;
  let task = sg.get(`tasks/${taskId}`);
  if (approvalRank(task?.approvalMode) < 0) return null;
  return { approvalMode: task.approvalMode, resourceGroup: task.resourceGroup ?? null };
}

/**
 * The limits the caller's own run is bound by, and the policy values that bound an unlimited run.
 * @param {{taskId: string|null}} caller
 * @param {object} sg state graph
 * @param {string|null} projectId
 * @returns {{parent: {approvalMode: string|null, resourceGroup: string|null}, policyMode: string|null, activeGroup: string|null}}
 */
export function callerChatBaseline(caller, sg, projectId = null) {
  let policyMode = resolveRoute({ stage: 'execute', projectId }).ceiling.approvalMode ?? null;
  let parent = verifiedRunLimitsOf(caller.taskId) ?? taskRecordLimitsOf(sg, caller.taskId)
    ?? { approvalMode: 'plan', resourceGroup: null };
  return { parent, policyMode, activeGroup: activeGroup() ?? null };
}

/**
 * The value a chat holds after a request: absent or unchanged values pass without a new value, a cleared value
 * becomes the value the chat then runs with, and any other value is checked as given.
 * @param {string|null|undefined} requested
 * @param {string|null|undefined} stored
 * @param {string|null} resultingWhenCleared
 * @returns {string|null}
 */
function chatValueOf(requested, stored, resultingWhenCleared) {
  if (requested === undefined || requested === stored) return null;
  if (CLEARING_VALUES.has(requested)) return stored == null ? null : resultingWhenCleared;
  return requested;
}

/**
 * A limit value that is neither absent, null nor a string is refused before any comparison. Falsy non-strings such as
 * false or 0 would otherwise pass the chat check as "no value" and clear the stored limit.
 * @param {{approval_mode?: unknown, resource_group?: unknown}} requested
 * @param {{parent: {approvalMode: string|null, resourceGroup: string|null}, policyMode: string|null, activeGroup: string|null}} base
 * @returns {{field: string, allowed: string}|null}
 */
function nonStringLimitRefusal(requested, base) {
  let fields = [
    ['approval_mode', base.parent.approvalMode ?? base.policyMode ?? 'none'],
    ['resource_group', base.parent.resourceGroup ?? base.activeGroup ?? 'none'],
  ];
  for (let [field, allowed] of fields) {
    let value = requested[field];
    if (value === undefined || value === null || typeof value === 'string') continue;
    return { field, allowed };
  }
  return null;
}

/**
 * Whether an identified agent run may set a chat's limits as requested.
 * @param {object} input
 * @param {{type: string, name: string, taskId: string|null}} input.caller
 * @param {object} input.sg state graph
 * @param {string|null} [input.projectId]
 * @param {{approval_mode?: string|null, resource_group?: string|null}} [input.stored] the chat's current values
 * @param {{approval_mode?: string|null|undefined, resource_group?: string|null|undefined}} input.requested
 * @returns {{field: string, allowed: string}|null} the refusal, null when allowed
 */
export function chatLimitRefusal({ caller, sg, projectId = null, stored = {}, requested }) {
  if (caller?.type !== CALLER_TYPE.AGENT_RUN) return null;
  let base = callerChatBaseline(caller, sg, projectId);
  let typed = nonStringLimitRefusal(requested, base);
  if (typed) return typed;
  let child = {
    approvalMode: chatValueOf(requested.approval_mode, stored.approval_mode, base.policyMode),
    resourceGroup: chatValueOf(requested.resource_group, stored.resource_group, base.activeGroup),
  };
  let refusal = childLimitRefusal({
    parent: base.parent,
    policyMode: base.policyMode,
    activeGroup: base.activeGroup,
    child,
  });
  if (refusal.ok) return null;
  return { field: FIELD_NAMES[refusal.field], allowed: refusal.allowed };
}

/**
 * Refuse a chat request an identified agent run may not make and journal the refusal: one row, field name as the
 * reason, no prompt or secret. Returns null when the request may proceed, and nothing is written in that case.
 * An absent caller is unidentified: it keeps today's rights, as the owner's stdio and CLI paths always did.
 * @param {object} input
 * @param {object} input.sg state graph, also the journal
 * @param {object|null|undefined} input.caller
 * @param {string|null} [input.projectId]
 * @param {string|null} [input.chatId] the chat the request changes, null for a new chat
 * @param {object} [input.stored] the chat's current record
 * @param {object} input.requested see requestedChatLimits
 * @returns {{error: string, refusal: {field: string, allowed: string}}|null}
 */
export function guardChatLimits({ sg, caller, projectId = null, chatId = null, stored = {}, requested }) {
  let who = caller ?? UNIDENTIFIED;
  let refusal = chatLimitRefusal({ caller: who, sg, projectId, stored, requested });
  if (!refusal) return null;
  journalOrLog(sg, {
    caller: who,
    action: 'settings.limits',
    target: `chat:${recordIdOf(chatId, 'new')}`,
    result: 'refused',
    reason: refusal.field,
  });
  return {
    error: `Agent run "${who.name}" may not set chat ${refusal.field} above its own limits: the allowed value is "${refusal.allowed}".`,
    refusal,
  };
}

function projectIdForPath(sg, projectPath) {
  let projects = sg.get('projects') ?? {};
  return Object.entries(projects).find(([, project]) => project?.path === projectPath)?.[0] ?? null;
}

/**
 * The one limit check of a chat request, run before any side effect: a request for an existing chat is checked
 * against that chat, a request for a new chat against the registered project of its cwd (never registering one).
 * @param {object} input
 * @param {object} input.sg state graph
 * @param {object|null|undefined} input.caller
 * @param {{chatId?: string, cwd?: string, approval_mode?: string, approvalMode?: string, resource_group?: string, resourceGroup?: string}} input.params
 * @param {string|null} [input.projectRoot] the cwd used when the request names none
 * @returns {{error: string, refusal: {field: string, allowed: string}}|null}
 */
export function guardChatRequest({ sg, caller, params = {}, projectRoot = null }) {
  let chat = params.chatId ? sg.readChatSnapshot(params.chatId) : null;
  let projectId = chat ? (chat.projectId ?? null) : projectIdForPath(sg, params.cwd || projectRoot);
  return guardChatLimits({
    sg,
    caller,
    projectId,
    chatId: chat ? params.chatId : null,
    stored: chat ?? {},
    requested: requestedChatLimits(params),
  });
}
