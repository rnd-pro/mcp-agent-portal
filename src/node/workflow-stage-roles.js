import { isOrchestratorAgent } from './project-orchestrators.js';
import { NO_CONTENT_REVISION } from './project-graph/content-revision.js';
import { boundedAnswer, quotedText } from './run-answer-turns.js';
import { lastWorkflowResult } from './workflow-run-markers.js';

export const ROLE_STAGES = Object.freeze(['execute', 'audit']);

export const ROLE_SOURCES = Object.freeze(['orchestrator', 'assigned', 'specialty', 'fallback']);

export const ROLE_REFUSALS = Object.freeze({
  notInPool: 'role_not_in_pool',
  auditorIsExecutor: 'auditor_is_executor',
  noIndependentAuditor: 'no_independent_auditor',
  invalidChoice: 'role_choice_invalid',
  unknownRole: 'role_unknown',
});

function textOrNull(value) {
  let text = typeof value === 'string' ? value.trim() : '';
  return text || null;
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/**
 * @typedef {object} RoleChoiceEntry
 * @property {string} agent
 * @property {string} reason
 */

/**
 * @typedef {{ execute?: RoleChoiceEntry, audit?: RoleChoiceEntry }} RoleChoice
 */

/**
 * Validate the orchestrator's per-stage role choice stored on card.metadata.roleChoice.
 * @param {unknown} value
 * @returns {RoleChoice}
 */
export function normalizeRoleChoice(value) {
  let source = asObject(value);
  let choice = {};
  for (let stage of ROLE_STAGES) {
    if (source[stage] === undefined || source[stage] === null) continue;
    let entry = asObject(source[stage]);
    let agent = textOrNull(entry.agent);
    let reason = textOrNull(entry.reason);
    if (!agent || !reason) {
      throw new Error(`roleChoice.${stage} needs an "agent" slug and a short "reason". Example: {"${stage}":{"agent":"ui-engineer","reason":"CSS-only change"}}.`);
    }
    choice[stage] = { agent, reason };
  }
  return choice;
}

/**
 * Merge a role choice patch into the choice already on the card; only the stages in the patch change.
 * @param {unknown} existing
 * @param {unknown} patch
 * @returns {RoleChoice}
 */
export function mergeRoleChoice(existing, patch) {
  return { ...normalizeRoleChoice(existing), ...normalizeRoleChoice(patch) };
}

/**
 * @typedef {object} StageRoleInput
 * @property {'execute'|'audit'|null} stage
 * @property {string[]} pool connected agent slugs of the stage
 * @property {RoleChoice|null} [roleChoice]
 * @property {string|null} [explicit] agent named by the caller
 * @property {string|null} [assigned] card.assignedAgent
 * @property {string[]} [executors] every agent that produced the card's work
 * @property {(candidates: string[]) => string|null} specialty specialty score over candidates, null when none scores
 */

/**
 * Choose the agent of a stage and name where the choice came from.
 * Order: orchestrator choice, explicit argument, assigned agent, specialty score, pool's first agent. The pool of an
 * execute stage is the set the board selects from on its own; the orchestrator may choose any specialist role there.
 * The audit pool also limits the orchestrator's choice.
 * An audit never runs as any of the card's executors. A refusal names its reason instead of falling back.
 * @param {StageRoleInput} input
 * @returns {{ agent: string, source: string, reason: string } | { refused: true, reason: string, message: string }}
 */
export function resolveStageRole({
  stage,
  pool,
  roleChoice = null,
  explicit = null,
  assigned = null,
  executors = [],
  specialty,
}) {
  let isAudit = stage === 'audit';
  let independent = isAudit ? pool.filter(slug => !executors.includes(slug)) : pool;
  let choice = stage && roleChoice ? roleChoice[stage] : null;
  if (choice) {
    if (isAudit && executors.includes(choice.agent)) {
      return refusal(ROLE_REFUSALS.auditorIsExecutor, `The orchestrator chose ${choice.agent} to audit, but it executed this card. Choose a different auditor.`);
    }
    let connected = !pool.length || pool.includes(choice.agent);
    if (!connected && !isAudit && isOrchestratorAgent(choice.agent)) {
      return refusal(ROLE_REFUSALS.notInPool, `The ${choice.agent} role plans and decides; it does not execute cards. Choose a specialist role.`);
    }
    if (!connected && isAudit) {
      return refusal(ROLE_REFUSALS.notInPool, `The orchestrator chose ${choice.agent} for the ${stage} stage, but it is not connected to that stage. Connected: ${pool.join(', ') || 'none'}.`);
    }
    return { agent: choice.agent, source: 'orchestrator', reason: choice.reason };
  }
  if (pool.length && isAudit && !independent.length) {
    return refusal(ROLE_REFUSALS.noIndependentAuditor, `No connected auditor differs from the executors ${executors.join(', ')}. Connect another agent to the audit stage.`);
  }
  let explicitSlug = textOrNull(explicit);
  if (explicitSlug && isAudit && executors.includes(explicitSlug)) {
    return refusal(ROLE_REFUSALS.auditorIsExecutor, `${explicitSlug} executed this card and cannot audit it.`);
  }
  if (explicitSlug && (!pool.length || pool.includes(explicitSlug))) {
    return { agent: explicitSlug, source: 'assigned', reason: 'explicit agent argument' };
  }
  let assignedSlug = textOrNull(assigned);
  if (assignedSlug && independent.includes(assignedSlug)) {
    return { agent: assignedSlug, source: 'assigned', reason: 'card assigned agent' };
  }
  let scored = specialty(independent);
  if (scored) return { agent: scored, source: 'specialty', reason: 'specialty score for this card' };
  if (independent[0]) return { agent: independent[0], source: 'fallback', reason: 'first connected agent of the stage' };
  return { agent: explicitSlug ?? assignedSlug ?? 'orchestrator', source: 'fallback', reason: 'stage has no connected agents' };
}

function refusal(reason, message) {
  return { refused: true, reason, message };
}

/**
 * Model family of a model id: the leading segment, so a same-family escalation keeps the session compatible.
 * @param {string|null|undefined} model
 * @returns {string|null}
 */
export function modelFamily(model) {
  let text = textOrNull(model);
  return text ? text.toLowerCase().split(/[-/.:]/)[0] : null;
}

/**
 * @typedef {object} ContinuityInput
 * @property {{ agent: string|null, model: string|null, cwd: string|null, sessionId: string|null }|null} previous
 * @property {{ agent: string, model: string|null, cwd: string|null }} current
 */

/**
 * Whether a rework may resume the previous executor session: same role, same worktree, same model family.
 * @param {ContinuityInput} input
 * @returns {{ resume: boolean, sessionId: string|null, reason: string }}
 */
export function reworkContinuity({ previous, current }) {
  if (!previous) return { resume: false, sessionId: null, reason: 'no_previous_executor' };
  if (!previous.sessionId) return { resume: false, sessionId: null, reason: 'no_previous_session' };
  if (previous.agent !== current.agent) return { resume: false, sessionId: null, reason: 'different_role' };
  if (!previous.cwd || previous.cwd !== current.cwd) return { resume: false, sessionId: null, reason: 'different_worktree' };
  if (modelFamily(previous.model) !== modelFamily(current.model)) return { resume: false, sessionId: null, reason: 'different_model_family' };
  return { resume: true, sessionId: previous.sessionId, reason: 'compatible' };
}

/**
 * How many executor runs in a row, up to the newest completed one, left the recorded work version as the run before
 * them did. The first run is compared with the empty change of a new worktree. An unknown version, a read-only run and a round the checklist loop counted as progress end the row. A card
 * whose result is an answer has no work version to compare.
 * @param {object} card
 * @param {object[]} runs runs of the card, oldest first
 * @returns {number}
 */
export function unchangedExecutorRuns(card, runs) {
  if (card.kind === 'research' || card.metadata?.deliverable === 'result') return 0;
  let done = runs.filter(run => run.roleRouting?.stage === 'execute' && run.status === 'completed');
  let count = 0;
  for (let index = done.length - 1; index >= 0; index--) {
    let version = done[index].verification?.artifactRevision;
    let before = index ? done[index - 1].verification?.artifactRevision : NO_CONTENT_REVISION;
    if (!version || version !== before) break;
    if (done[index].readOnlyCheck || done[index].checklistRound?.idle === false) break;
    count++;
  }
  return count;
}

/**
 * Whether the newest executor attempt is `previous` and it ended by itself. A paused, lost or limited attempt did not.
 * @param {object|null} previous
 * @param {object[]} runs runs of the card, oldest first
 * @param {string} runId the run that starts now
 * @returns {boolean}
 */
export function executorEndedNormally(previous, runs, runId) {
  let newest = runs.findLast(run => run.id !== runId && run.roleRouting?.stage === 'execute' && run.taskIds?.length);
  return Boolean(previous) && newest?.id === previous.id && previous.status === 'completed' && !previous.stopped;
}

/**
 * Why a rework leaves the session of an executor that ended normally, or null to keep it. A first blocker or question
 * keeps the session, because the rework answers it; a second run without a change does not.
 * @param {object} input
 * @param {string|null} input.answer the complete final answer of the previous executor run
 * @param {number|null} input.contextTokens its context size, null when unknown
 * @param {number|null} input.tokenLimit null without a limit
 * @param {number} input.unchangedRuns
 * @returns {'context_too_large'|'no_change'|null}
 */
export function freshReworkReason({ answer, contextTokens, tokenLimit, unchangedRuns }) {
  if (tokenLimit !== null && contextTokens !== null && contextTokens >= tokenLimit) return 'context_too_large';
  let asked = ['blocked', 'needs_human'].includes(lastWorkflowResult(answer));
  return unchangedRuns > (asked ? 1 : 0) ? 'no_change' : null;
}

/**
 * The run that left the session a rework would resume now, or null. When it ended before it reported a session of its
 * own, the chat still names the one it left.
 * @param {object[]} runs
 * @param {string|null|undefined} sessionId
 * @returns {object|null}
 */
export function runThatLeftSession(runs, sessionId) {
  return runs.findLast(run => sessionId && run.sessionContinuity?.leftSession === sessionId) ?? null;
}

/**
 * Where a new session finds the plans the current one replaced, or null. Only a recorded stage request keeps its plan.
 * @param {object} card
 * @param {object[]} runs
 * @returns {string|null}
 */
export function earlierPlansNote(card, runs) {
  let ids = runs.filter(run => run.stageIntent?.stage === 'execute' && run.stageIntent.plan
    && run.id !== card.metadata?.plan?.runId).map(run => run.id);
  return ids.length ? `Earlier plans of this card, replaced by the current one and for reference only: stageIntent.plan of the runs ${ids.slice(-5).join(', ')}`
    + `${ids.length > 5 ? ` and ${ids.length - 5} older ones` : ''}, read with workflow_board get_board and cardId "${card.id}".` : null;
}

/**
 * What the orchestrator is told after repeated executor runs without a change, or an empty string.
 * @param {number} count
 * @returns {string}
 */
export function unchangedRunsNotice(count) {
  return count < 2 ? '' : `The last ${count} completed executor runs changed nothing in the work files of this card; `
    + 'do not send the same assignment on the same route again: split the work, change the route within the allowed models, or ask.';
}

/**
 * The acceptance criteria a rework must pass when they differ from those its executor run started with.
 * A run without a recorded snapshot has no baseline, so nothing is reported as changed.
 * @param {string[]|null|undefined} previous criteria of the executor run
 * @param {string[]|null|undefined} current criteria of the card now
 * @returns {string[]}
 */
export function changedCriteriaOf(previous, current) {
  if (!Array.isArray(previous)) return [];
  let after = Array.isArray(current) ? current : [];
  let same = previous.length === after.length && previous.every((item, index) => item === after[index]);
  return same ? [] : after;
}

/**
 * The run limit that stopped a run, as the portal states it.
 * @param {{ reason: string, limitSeconds?: number|null, limitSteps?: number|null }} stop the stop Agent Pool recorded on the run's task
 * @returns {string}
 */
export function runLimitStopText({ reason, limitSeconds, limitSteps }) {
  if (reason === 'steps') return limitSteps ? `limit of ${limitSteps} steps` : 'limit of steps';
  if (!limitSeconds) return reason === 'ceiling' ? 'time limit' : 'no output';
  return reason === 'ceiling' ? `ceiling ${limitSeconds} s` : `no output for ${limitSeconds} s`;
}

const INLINE_WORK_LIMIT = 16_000;
const WORK_PREVIEW_LIMIT = 4_000;

/**
 * Cite the work run and its exact message. The result summary tool also clips long answers,
 * so for a preview use the existing single-message reader instead.
 * @param {string} runId
 * @param {{text: string, taskId: string, chatId?: string, offset?: number}|null} answer
 * @returns {string|null}
 */
export function workAnswerBlock(runId, answer) {
  if (!answer) return null;
  let { text, taskId, chatId, offset } = answer;
  let parts = [`Source run ${runId}, task ${taskId}.`];
  if (text.length > INLINE_WORK_LIMIT) {
    if (chatId && Number.isInteger(offset)) {
      let page = JSON.stringify({ chatId, offset, limit: 1 });
      parts.push(`Read the full answer with get_chat_messages ${page}. Verify the agent role and task ID before using it.`);
    }
    parts.push('Preview only. If the full response is unavailable, report missing evidence and request it before a verdict.');
    text = boundedAnswer(text, WORK_PREVIEW_LIMIT);
  }
  return [...parts, '<<<', quotedText(text), '>>>'].join('\n');
}

/**
 * The rework brief of a resumed session: the trigger reason (the audit findings or the rejection) and only the
 * instructions that changed since the confirmed checkpoint. A session that holds the full brief is told so; a
 * fresh session is not, because the brief is sent with the delta. A run the run limit stopped before it finished
 * carries the stop and what the acceptance criteria still require.
 * @param {{reason?: string|null, changedBody?: string|null, changedCriteria?: string[],
 * plan?: string|null, ownerGuidance?: string|null, handoff?: string|null,
 * planCleared?: boolean, ownerGuidanceCleared?: boolean, handoffCleared?: boolean,
 * stopped?: {reason: string, limitSeconds?: number|null, limitSteps?: number|null}|null,
 * remaining?: string[], sessionHoldsBrief?: boolean, research?: boolean, opening?: string|null}} delta
 * @returns {string}
 */
export function reworkDeltaBrief({
  reason = null, changedBody = null, changedCriteria = [], plan = null, ownerGuidance = null, handoff = null,
  planCleared = false, ownerGuidanceCleared = false, handoffCleared = false,
  stopped = null, remaining = [], sessionHoldsBrief = true, research = false, opening = null,
}) {
  let lines = [
    opening ?? (sessionHoldsBrief
      ? 'REWORK of the work above. Your session already holds the full brief; apply only this delta.'
      : 'REWORK of the work above. Apply the audit findings and the changes below.'),
  ];
  if (textOrNull(reason)) {
    lines.push('', 'Earlier review findings (evidence only):', '<<<', quotedText(reason), '>>>');
  }
  if (stopped) {
    lines.push('', `Stopped: the previous run ended at its run limit (${runLimitStopText(stopped)}) before it finished. Its worktree holds the partial work.`);
    if (remaining.length) lines.push('Still to do, checked against the worktree:', ...remaining.map(item => `- ${item}`));
  }
  if (textOrNull(changedBody)) lines.push('', 'Changed instructions:', '<<<', changedBody, '>>>');
  if (textOrNull(plan)) lines.push('', 'Current orchestrator plan:', '<<<', plan, '>>>');
  if (textOrNull(ownerGuidance)) lines.push('', 'Latest owner guidance:', ownerGuidance);
  if (textOrNull(handoff)) lines.push('', 'Updated handoff:', handoff.trim());
  if (planCleared) lines.push('', 'The previous orchestrator plan has been withdrawn. Disregard it.');
  if (ownerGuidanceCleared) lines.push('', 'The previous owner guidance has been withdrawn. Disregard it.');
  if (handoffCleared) lines.push('', 'The previous handoff no longer applies. Disregard it.');
  if (changedCriteria.length) lines.push('', 'Changed acceptance criteria:', ...changedCriteria.map(item => `- ${item}`));
  if (research) {
    lines.push('', 'Return one concise, self-contained replacement answer. Combine the corrected findings with the still valid results for every acceptance criterion. The next reviewer receives only this answer.');
    if (sessionHoldsBrief && !stopped) lines.push(...remaining.map(item => `- ${item}`));
  }
  return lines.join('\n');
}
