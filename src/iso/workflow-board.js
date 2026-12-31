import { normalizeChecklistLoop, normalizeChecklistRound } from './workflow-checklist.js';
import { cardPauses, newestCardRun, runPauseState } from './workflow-card-facts.js';
import { isRecordId } from './safe-keys.js';

export const WORKFLOW_BOARD_SCHEMA = 'workflow-board/v2';
export const WORKFLOW_CARD_SCHEMA = 'workflow-card/v2';
export const WORKFLOW_TRANSITION_SCHEMA = 'workflow-transition/v1';
export const WORKFLOW_CHECKS_SCHEMA = 'workflow-checks/v1';
export const WORKFLOW_RUN_SCHEMA = 'workflow-run/v1';
export const WORKFLOW_LEASE_SCHEMA = 'workflow-lease/v1';

export const DEFAULT_WORKFLOW_BOARD_ID = 'agent-workflow-default';

/** The reserved id of the permanent "Improvement proposals" card. Only the board service creates it. */
export const DISCUSSION_CARD_ID = 'improvement-proposals';

/**
 * Whether a card is the permanent discussion card. It holds proposals and is never work: it does not move, run,
 * queue, split or wait for an answer. The reserved id decides, so no caller can claim or drop the protection.
 * @param {{ id?: string }|null} [card]
 * @returns {boolean}
 */
export function isDiscussionCard(card) {
  return card?.id === DISCUSSION_CARD_ID;
}

/**
 * @param {object} card
 * @returns {boolean}
 */
export function isResultOnlyCard(card) {
  return card.metadata?.deliverable === 'result';
}

export const DEFAULT_WORKFLOW_COLUMN_IDS = [
  'ideas',
  'backlog',
  'ready',
  'in-progress',
  'quality-audit',
  'commit-publish',
  'done',
  'needs-decision',
  'rejected',
];

export const WORKFLOW_BOARD_MODES = [
  'passive',
  'armed',
  'autonomous',
  'manual',
  'paused',
  'draining',
  'stopped',
  'maintenance',
  'recovery_only',
];

export const WORKFLOW_BOARD_PICKUP_MODES = ['auto', 'manual', 'disabled'];
export const WORKFLOW_BOARD_RECOVERY_MODES = ['auto', 'manual', 'disabled'];
// Auto re-engagement of a dormant orchestrator on a queued (soft) return — distinct from `recovery`,
// which governs re-engaging stuck/escalated work. A return is new actionable work to pick up, so the
// return loop is on by default; hard-interrupts bypass this regardless (a blocked child cannot wait).
export const WORKFLOW_BOARD_RETURN_WAKE_MODES = ['auto', 'manual', 'disabled'];
export const WORKFLOW_BOARD_STOP_POLICIES = ['pause_scheduling', 'drain', 'stop_active', 'cancel_active'];
export const WORKFLOW_BOARD_PUBLISH_MODES = ['manual', 'after_audit', 'disabled'];
export const WORKFLOW_BOARD_CONTROL_ACTIONS = [
  'pause',
  'resume',
  'drain',
  'stop',
  'maintenance',
  'manual',
  'recovery_only',
  'arm',
];

export const WORKFLOW_TRANSITION_MODES = ['manual', 'auto', 'gated'];
export const WORKFLOW_TRANSITION_STATUSES = [
  'accepted',
  'blocked',
  'pendingApproval',
  'rolledBack',
];

export const RECOVERY_FLAGS = [
  'needs_resume',
  'needs_audit',
  'blocked',
  'recovering',
];

export const WORKFLOW_ESCALATION_SCHEMA = 'workflow-escalation/v1';
export const WORKFLOW_ESCALATION_KINDS = [
  'insufficient_permission',
  'insufficient_context',
  'needs_decision',
  // The orchestrator (and, as a loop-safety backstop, the board) parks a card for an explicit human
  // decision in the `await_human` column. Distinct from `needs_decision`/`rework`, which the board
  // re-engages the orchestrator on: a `needs_human` episode waits for a human answer, never auto-retries.
  'needs_human',
  'rework',
];

// A bounded, deduped set of button choices an escalation may carry for the human-decision UI. Each
// option is `{ id, label }`; a bare string becomes `{ id: <text>, label: <text> }`. The orchestrator
// emits these (its WORKFLOW_RETURN payload) so the inspector can render the question as buttons.
function normalizeEscalationOptions(input) {
  if (!Array.isArray(input)) return [];
  let seen = new Set();
  let out = [];
  for (let opt of input) {
    let label = typeof opt === 'string' ? textOrNull(opt) : textOrNull(opt?.label ?? opt?.title ?? opt?.text);
    if (!label) continue;
    let id = (opt && typeof opt === 'object' ? textOrNull(opt.id ?? opt.value) : null) ?? label;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label });
    if (out.length >= 8) break;
  }
  return out;
}

/**
 * Normalize a typed worker escalation. Returns null for an absent/unknown kind so an untyped
 * `blocked` result preserves today's behavior; the service parser decides the needs_decision
 * fallback only for a confirmed terminal blocked with no typed block. The record carries NO rights
 * fields (approvalMode / resourceGroup / assignedAgent) — permission stays board/approval-owned.
 */
export function normalizeWorkflowEscalation(input = {}, opts = {}) {
  let kind = textOrNull(input.kind);
  if (!kind || !WORKFLOW_ESCALATION_KINDS.includes(kind)) return null;
  let now = Number(opts.now);
  let raisedAt = Number.isFinite(now) ? now : Number(input.raisedAt ?? input.raised_at);
  return {
    schema: WORKFLOW_ESCALATION_SCHEMA,
    kind,
    detail: textOrNull(input.detail),
    suggestedResolution: textOrNull(input.suggestedResolution ?? input.suggested_resolution),
    options: normalizeEscalationOptions(input.options),
    proposedLane: textOrNull(input.proposedLane ?? input.proposed_lane),
    raisedBy: textOrNull(input.raisedBy ?? input.raised_by ?? opts.raisedBy),
    raisedAt: Number.isFinite(raisedAt) ? raisedAt : null,
    runId: textOrNull(input.runId ?? opts.runId),
    taskId: textOrNull(input.taskId ?? opts.taskId),
  };
}

export const WORKFLOW_ESCALATION_STATE_SCHEMA = 'workflow-escalation-state/v1';

/**
 * Normalize the durable per-card escalation episode stored on `card.metadata.escalation`.
 * This is the loop-safety record the channel reasons about: `attemptCount` is owned by the
 * re-engagement step (NOT the parser), `nextAttemptAt` gates backoff, and `humanEscalated` is the
 * terminal state once the attempt cap is hit. The parser only records the latest typed escalation
 * and appends to `history`; it must never advance `attemptCount`, or the cap becomes unreachable.
 */
export function normalizeWorkflowEscalationState(input = {}) {
  let state = objectOrEmpty(input);
  let last = normalizeWorkflowEscalation(state.lastEscalation ?? state.last_escalation ?? state);
  let attemptCount = Number(state.attemptCount ?? state.attempt_count);
  let firstAt = Number(state.firstAt ?? state.first_at);
  let lastAt = Number(state.lastAt ?? state.last_at);
  let nextAttemptAt = Number(state.nextAttemptAt ?? state.next_attempt_at);
  let history = Array.isArray(state.history) ? state.history : [];
  return {
    schema: WORKFLOW_ESCALATION_STATE_SCHEMA,
    kind: last?.kind ?? textOrNull(state.kind),
    detail: last?.detail ?? textOrNull(state.detail),
    lastEscalation: last,
    attemptCount: Number.isFinite(attemptCount) && attemptCount > 0 ? Math.floor(attemptCount) : 0,
    firstAt: Number.isFinite(firstAt) ? firstAt : null,
    lastAt: Number.isFinite(lastAt) ? lastAt : null,
    nextAttemptAt: Number.isFinite(nextAttemptAt) ? nextAttemptAt : null,
    humanEscalated: Boolean(state.humanEscalated ?? state.human_escalated),
    lastRunId: textOrNull(state.lastRunId ?? state.last_run_id),
    history: history
      .map(item => ({
        kind: textOrNull(item?.kind),
        detail: textOrNull(item?.detail),
        runId: textOrNull(item?.runId ?? item?.run_id),
        at: Number.isFinite(Number(item?.at)) ? Number(item.at) : null,
      }))
      .filter(item => item.kind)
      .slice(-12),
  };
}

/** A card carries a live escalation episode the channel may still act on. */
export function hasActiveEscalation(card = {}) {
  let state = card?.metadata?.escalation;
  return Boolean(state && (state.kind || state.lastEscalation) && !(state.humanEscalated ?? state.human_escalated));
}

// ── Unified waiting record (F2: one fact for five overlapping "is this card waiting" signals) ────
// The board historically expressed "waiting" five independent ways — dependency block, recovery
// flags, the escalation backoff window, the return inbox, and occupancy aging — each with its own
// clock and driver, which is where the AU stall bugs bred. `deriveWorkflowWaiting` folds the durable
// on-card state into one canonical record, so nothing re-derives "why is this card waiting" from each
// axis by hand. The source axes remain the durable facts; persisting `waiting` separately would create
// a second state copy. Runtime drivers consume this derived contract so "whose turn is it" is answered
// in one place. Returns null when the card is not waiting (running, fresh intake, or terminal-settled).
export const WORKFLOW_WAITING_SCHEMA = 'workflow-waiting/v1';
// Precedence encodes whose turn it is: a human's answer outranks a machine backoff outranks a queued
// orchestrator return outranks a run-error resume. `dependency` sits just under `human` (an upstream
// edge is nobody's turn until it releases). `capacity` is a queued card that Agent Pool did not start
// yet (host load, agent limit, concurrency limit, provider cooldown or a full resource group); the
// admission drain starts it when the host admits.
export const WORKFLOW_WAITING_REASONS = [
  'human',
  'hold',
  'dependency',
  'capacity',
  'backoff',
  'return',
  'paused',
  'run_error',
  'audit_hold',
  'commit_decision',
  'acceptance',
];

// A human reply return is minted by replyToCard with a stable `reply-<hash>` eventId — that prefix
// is the durable wire contract (AU06) the wake carve-outs key on.
const HUMAN_REPLY_EVENT_PREFIX = 'reply-';

function waitingRecord(reason, since, dueAt, owner, wakeOn, wake) {
  // Guard against Number(null)===0: a null/absent timestamp must stay null, not coerce to the epoch.
  let ms = (value) => {
    if (value === null || value === undefined || value === '') return null;
    let num = Number(value);
    return Number.isFinite(num) ? num : null;
  };
  return {
    schema: WORKFLOW_WAITING_SCHEMA,
    reason,
    since: ms(since),
    dueAt: ms(dueAt),
    owner,
    wakeOn,
    wake,
  };
}

const CAPACITY_WAIT_LIFECYCLES = [
  'queued',
  'admitting',
];

/**
 * Fold a card's durable waiting state into one
 * `{schema, reason, since, dueAt, owner, wakeOn, wake}` record, or null when the card is not
 * waiting. A capacity wait also carries Agent Pool's refusal `cause` (host_cpu, orchestrator_busy, ...),
 * its `attempts` and `message`. Pure and defensive — never throws on a partial card.
 * @param {object} card
 * @param {{ now?: number, inHumanLane?: boolean, isTerminal?: boolean, hasActiveRun?: boolean, maxBlockedAgeMs?: number, capacityWait?: object|null, auditPassed?: boolean, leaseExpired?: boolean, pendingResult?: {at: number}|null, childWait?: {at: number, titles: string[]}|null }} [opts]
 *   inHumanLane: the card rests in the board's await_human column (resolved by the caller, which sees
 *   the board). isTerminal / hasActiveRun: caller-supplied so a settled or actively-running card is
 *   never reported as waiting. maxBlockedAgeMs: the dependency escalation horizon, for `dueAt`.
 *   capacityWait: the card's queue entry record of an Agent Pool admission refusal. auditPassed: the card's
 *   audit (or its waiver) passed, so its failed-work flags are not run errors, except an expired lease
 *   (leaseExpired) and a live recovery.
 *   inHoldColumn: the card rests in the board's publish column, a stage that waits for an explicit commit.
 *   pendingResult: the delivered result of the card that the owner has not accepted yet.
 *   childWait: the open child cards a resting MAIN card waits for; a `dependency` wait with cause `child_cards`.
 */
// The wait class of a waiting record: what has to happen for the card to move again. Every class is a
// wait, never a failure (a refused route is a failure and is listed apart).
const CAPACITY_CAUSE_CLASSES = {
  context_unavailable: 'context',
  prompt_failed: 'recovery',
  start_failed: 'recovery',
  cli_missing: 'owner',
  orchestrator_busy: 'orchestrator',
  file_claims: 'dependency',
  cooldown: 'quota',
  quota: 'quota',
};
const WAIT_REASON_CLASSES = {
  dependency: 'dependency',
  audit_hold: 'approval',
  hold: 'approval',
  backoff: 'recovery',
  return: 'recovery',
  run_error: 'recovery',
  commit_decision: 'orchestrator',
  acceptance: 'approval',
  paused: 'owner',
};

/** Wait classes, in the order the owner reads them. */
export const WORKFLOW_WAIT_CLASSES = ['resource', 'quota', 'dependency', 'context', 'orchestrator', 'approval', 'owner', 'recovery'];

/**
 * @param {{reason: string, cause?: string}} waiting
 * @param {object} card
 * @returns {string}
 */
export function workflowWaitClass(waiting, card = {}) {
  if (waiting.reason === 'capacity') return CAPACITY_CAUSE_CLASSES[waiting.cause] ?? 'resource';
  if (waiting.reason === 'human') {
    // A run refused because its mandatory context does not fit or cannot be resolved parks for a person,
    // but what it waits for is context, not an approval.
    return objectOrEmpty(card.metadata).routeRefusal?.kind === 'context' ? 'context' : 'approval';
  }
  return WAIT_REASON_CLASSES[waiting.reason] ?? 'recovery';
}

/**
 * Whether a card waits for an answer or an approval of a person. A recorded commit decision and a reply the board has not
 * taken yet need no person.
 * @param {object|null} waiting
 * @param {object} card
 * @returns {boolean}
 */
export function waitsForPerson(waiting, card) {
  if (!waiting || waiting.wake?.humanReply) return false;
  return waiting.reason === 'human' || waiting.reason === 'hold' && !waiting.blockers && !card.metadata?.commitDecision;
}

/** The hold of a card that a person stopped or cancelled. It asks nobody, wherever the card rests. */
export const PERSON_STOP = 'stopped_by_person';

/**
 * @param {object} card
 * @param {object} opts Board and runtime facts, including a prior run awaiting its checkpoint.
 * @returns {(ReturnType<typeof deriveWaitingRecord> & {waitClass: string})|null}
 */
export function deriveWorkflowWaiting(card = {}, opts = {}) {
  let waiting = deriveWaitingRecord(card, opts);
  return waiting ? {
    ...waiting,
    waitClass: workflowWaitClass(waiting, card),
  } : null;
}

function isBlockedLifecycle(card) {
  return normalizeWorkflowLifecycle(card.lifecycle) === 'blocked';
}

function capacityWaitFor(card, opts) {
  let capacityWait = objectOrEmpty(opts.capacityWait);
  return capacityWait.reason && CAPACITY_WAIT_LIFECYCLES.includes(normalizeWorkflowLifecycle(card.lifecycle))
    ? capacityWait
    : null;
}

function deriveWaitingRecord(card = {}, opts = {}) {
  if (isDiscussionCard(card)) return null;
  if (opts.isTerminal === true || opts.hasActiveRun === true) return null;
  let now = Number(opts.now);
  let metadata = objectOrEmpty(card.metadata);
  let escalation = metadata.escalation ? normalizeWorkflowEscalationState(metadata.escalation) : null;
  let hasEpisode = Boolean(escalation && (escalation.kind || escalation.lastEscalation));
  let active = hasEpisode && !escalation.humanEscalated;

  // Wake carve-outs, computed once for every record: an unconsumed hard-interrupt (a blocked child's
  // question that cannot self-clear) and an unconsumed human reply (a person speaking, AU06) each
  // override a wait — the consuming driver reads them off the record instead of re-scanning the inbox.
  // While the owner is asked whether an unproven run has ended, only the answer to that question starts anything: an
  // earlier reply waits with it.
  let asksForEnd = escalation?.kind === 'needs_human' && metadata.ownerHoldQuestion?.key?.startsWith('stop:')
    && metadata.ownerHoldQuestion.at === escalation.lastAt;
  let returns = Array.isArray(metadata.returns) ? metadata.returns : [];
  let wake = {
    actionableReturn: returns.some(event => isWakeDrivingReturn(event)),
    hardInterrupt: returns.some(event => event?.hardInterrupt === true && !event?.consumedAt),
    humanReply: !asksForEnd && returns.some(event => event && !event.consumedAt && isWakeDrivingReturn(event)
      && typeof event.eventId === 'string' && event.eventId.startsWith(HUMAN_REPLY_EVENT_PREFIX)),
  };

  // 1. A person's turn — the single definition every driver consumes: the card rests in the board's
  //    await_human lane (the column archetype itself declares the human turn, escalation or not), or
  //    it carries a needs_human episode (live or already humanEscalated — a capped episode is still a
  //    person's to resolve). Never auto-clears; waits for a reply.
  let guard = metadata.orchestratorBlock;
  if ((opts.inHumanLane === true && guard?.cause !== PERSON_STOP) || (hasEpisode && escalation.kind === 'needs_human')) {
    return waitingRecord('human', escalation?.lastAt ?? escalation?.firstAt, null, 'human', 'human_reply', wake);
  }

  let transfer = opts.projectTransfer;
  if (transfer && !opts.pausedAbove && !cardPauses(card).length) {
    let action = transfer.taskIds.length
      ? 'Await the previous worker checkpoint or confirmed exit'
      : 'Confirm the previous dispatch against its admission receipt';
    return {
      ...waitingRecord('guard', transfer.suspension.requestedAt, null, 'orchestrator', 'resume', wake),
      cause: 'run_recovery',
      actor: 'Agent Pool',
      message: `${action} for run ${transfer.id} before starting revision ${transfer.suspension.supersededByRevision}.`,
      nextAction: action,
    };
  }
  if (guard) {
    return {
      ...waitingRecord('guard', guard.at, null, 'orchestrator', 'resume', wake),
      message: guard.detail,
      ...(guard.code ? { cause: guard.code, actor: guard.actor, nextAction: guard.nextAction } : {}),
    };
  }

  // 1b. An explicit hold — a stage parked the card for an owner action (the awaitingHuman marker of the column the
  //     card rests in, or the publish column). A marker left in another column is stale and holds nothing.
  let awaitingHuman = objectOrEmpty(metadata.awaitingHuman);
  if (opts.inHoldColumn === true || (awaitingHuman.stage && awaitingHuman.stage === card.columnId)) {
    return waitingRecord('hold', awaitingHuman.at ?? metadata.enteredColumnAt ?? null, null, 'human', 'owner_action', wake);
  }

  // 1c. A pause, the owner's or the workflow's, holds the card before any machine wait: it starts nothing, and its own
  //     run, if any, is still running to its checkpoint or already suspended there. Its block flag is not a run error.
  let pausedRun = newestCardRun(card);
  if (opts.pausedAbove === true || cardPauses(card).length || runPauseState(pausedRun)) {
    let paused = waitingRecord('paused', pausedRun?.suspension?.requestedAt ?? pausedRun?.updatedAt ?? null, null, 'owner', 'resume', wake);
    let covers = active && !isBlockedLifecycle(card) && !capacityWaitFor(card, opts) ? 'backoff' : null;
    return covers ? { ...paused, covers } : paused;
  }

  // 2. Upstream dependency — lifecycle blocked with the durable block clock.
  if (isBlockedLifecycle(card)) {
    let block = objectOrEmpty(metadata.dependencyBlock);
    let since = Number(block.blockedAt);
    let horizon = Number(opts.maxBlockedAgeMs);
    let dueAt = Number.isFinite(since) && Number.isFinite(horizon) ? since + horizon + (Number(block.limitedMs) || 0) : null;
    let waiting = waitingRecord('dependency', since, dueAt, 'upstream', 'upstream_release', wake);
    let declared = metadata.orchestratorWait;
    return declared && !declared.operation ? {
      ...waiting,
      message: [declared.reason, ...declared.rejected].join(' '),
      targets: declared.waitingFor,
      nextAction: 'Resume after the prerequisites finish.',
    } : waiting;
  }

  let operation = metadata.orchestratorWait?.operation;
  if (operation) {
    return {
      ...waitingRecord('dependency', metadata.orchestratorWait.at, null, 'upstream', 'return', wake),
      cause: operation.kind,
      actor: operation.actor,
      targets: [operation.id],
      message: metadata.orchestratorWait.reason,
      nextAction: `Return the result of ${operation.kind} ${operation.id} to the orchestrator.`,
    };
  }

  // 3. Host capacity — queued, and Agent Pool has not admitted it yet; the admission drain retries.
  let capacityWait = capacityWaitFor(card, opts);
  if (capacityWait) {
    let owner = { orchestrator_busy: 'orchestrator', file_claims: 'upstream' }[capacityWait.reason] ?? 'host';
    let { missingCli } = capacityWait;
    if (missingCli) {
      return {
        ...waitingRecord('capacity', capacityWait.since, capacityWait.retryAt, owner, 'capacity', wake),
        cause: 'cli_missing',
        provider: missingCli.provider,
        attempts: missingCli.attempts,
        message: missingCli.message,
      };
    }
    return {
      ...waitingRecord('capacity', capacityWait.since, capacityWait.retryAt, owner, 'capacity', wake),
      cause: capacityWait.reason,
      attempts: Number.isFinite(Number(capacityWait.attempts)) ? Number(capacityWait.attempts) : null,
      message: typeof capacityWait.message === 'string' ? capacityWait.message : null,
    };
  }

  // 4. Machine backoff — a live escalation the daemon re-engages on its retry timer.
  if (active) {
    let pendingWindow = Number.isFinite(escalation.nextAttemptAt)
      && (!Number.isFinite(now) || escalation.nextAttemptAt > now);
    return waitingRecord(
      'backoff',
      escalation.lastAt ?? escalation.firstAt,
      pendingWindow ? escalation.nextAttemptAt : null,
      'daemon',
      'timer',
      wake,
    );
  }

  // A card whose audit PASSED waits for the orchestrator's commit decision (commit_card) in its audit column. An
  // unconsumed actionable return during the wait sets wake.actionableReturn, and the re-engagement driver then moves
  // the card to ready and consumes that return once.
  let commitDecision = objectOrEmpty(metadata.commitDecisionPending);
  if (commitDecision.runId) {
    return waitingRecord('commit_decision', commitDecision.at ?? null, null, 'orchestrator', 'commit_decision', wake);
  }

  // 5. A queued, unconsumed wake-driving return waiting to re-engage the orchestrator.
  let pending = returns.find(event => isWakeDrivingReturn(event));
  if (pending) {
    return waitingRecord('return', pending.raisedAt ?? null, null, 'orchestrator', 'return', wake);
  }

  // 7. Run-error resume — recovery flags mark interrupted/failed work the daemon reconcile re-drives. A passed
  //    audit leaves no failed work: only a live recovery still counts, and its blockers hold the card for the owner.
  let recoveryFlags = normalizeRecoveryFlags(card.recoveryFlags);
  let interrupted = opts.auditPassed === true
    ? recoveryFlags.includes('recovering') || (opts.leaseExpired === true && recoveryFlags.includes('needs_resume'))
    : recoveryFlags.some(flag => flag !== 'needs_audit' || !opts.childWait);
  if (opts.auditPassed === true && !interrupted && card.blockers?.length) {
    return { ...waitingRecord('hold', null, null, 'owner', 'owner_action', wake), blockers: [...card.blockers] };
  }
  if (interrupted) {
    return waitingRecord('run_error', null, null, 'daemon', 'reconcile', wake);
  }

  // 8. Acceptance held for an independent audit the owner requested. A review still under way is the
  //    reviewer's turn; a finished audit that did not approve waits for the orchestrator to request a new one.
  let audit = objectOrEmpty(metadata.independentAudit);
  if (audit.status && audit.status !== 'approved') {
    let reviewerTurn = audit.status === 'pending' || audit.status === 'running';
    let owner = reviewerTurn ? 'reviewer' : 'orchestrator';
    let wakeOn = reviewerTurn ? 'review' : 'return';
    return waitingRecord('audit_hold', audit.requestedAt, null, owner, wakeOn, wake);
  }

  // 9. A delivered result: the card stays open until the owner accepts it or asks for changes.
  if (opts.pendingResult) {
    return waitingRecord('acceptance', opts.pendingResult.at, null, 'owner', 'owner_action', wake);
  }

  // 10. Open child cards: a child that closes, stops or asks wakes the card with a return.
  if (opts.childWait) {
    return {
      ...waitingRecord('dependency', opts.childWait.at, null, 'upstream', 'return', wake),
      cause: 'child_cards',
      message: opts.childWait.titles.join(', '),
    };
  }
  return null;
}

// ── Orchestrator return / subscription channel (event-driven control loop) ──────────────────────
// A child task reports back to the orchestrator via typed "return" events; the orchestrator is a
// dormant reducer woken by the board substrate only on ACTIONABLE returns. These are pure contracts;
// the node layer mints them on the reconcile path and drives the wake through the escalation channel.

export const WORKFLOW_RETURN_SCHEMA = 'workflow-return/v1';

export const WORKFLOW_RETURN_KINDS = [
  'completed', 'failed',                                  // terminal — run reached a final status
  'needs_decision', 'needs_context', 'needs_permission',  // intermediate — two-way
  'needs_human',                                          // intermediate — hard-interrupt, parks for a human
  'blocked',                                              // intermediate — hard-interrupt
  'partial', 'discovered', 'progress',                    // intermediate — soft
];
export const WORKFLOW_RETURN_TERMINAL_KINDS = ['completed', 'failed'];
export const WORKFLOW_RETURN_HARD_INTERRUPT_KINDS = ['needs_decision', 'needs_human', 'blocked', 'needs_permission'];
export const WORKFLOW_RETURN_COALESCE_ONLY_KINDS = ['progress', 'partial'];
export const WORKFLOW_RETURN_ACTIONABLE_KINDS =
  WORKFLOW_RETURN_KINDS.filter(kind => !WORKFLOW_RETURN_COALESCE_ONLY_KINDS.includes(kind));

// Folds a two-way return onto the existing escalation vocabulary for re-engagement.
const RETURN_KIND_TO_ESCALATION = {
  needs_decision: 'needs_decision',
  needs_context: 'insufficient_context',
  needs_permission: 'insufficient_permission',
  needs_human: 'needs_human',
  blocked: 'needs_decision',
};

/** Does a return of this kind warrant waking the orchestrator (vs. coalesce-only progress/partial)? */
export function isActionableReturn(kind) { return WORKFLOW_RETURN_ACTIONABLE_KINDS.includes(textOrNull(kind)); }
/** A hard-interrupt return wakes regardless of subscription (the child cannot proceed without a reply). */
export function isHardInterrupt(kind) { return WORKFLOW_RETURN_HARD_INTERRUPT_KINDS.includes(textOrNull(kind)); }
/** A terminal return — the child's run reached a final status. */
export function isTerminalReturn(kind) { return WORKFLOW_RETURN_TERMINAL_KINDS.includes(textOrNull(kind)); }

/**
 * Does an inbox return event drive a wake of ITS OWN card? Actionable + unconsumed, and either
 * intermediate (a still-running card that needs routing/a reply) or `routed` (a result delivered to this
 * card from a child/join). A bare self-completion terminal return (`completed`/`failed` minted by the
 * card's own run) is NOT wake-driving — it only flows to subscribers/owners, so a finished leaf does not
 * re-orchestrate itself (and a card cycling through audit does not churn on its own terminal returns).
 */
export function isWakeDrivingReturn(event) {
  if (!event || event.actionable !== true || event.consumedAt) return false;
  return event.terminal !== true || event.routed === true;
}

/**
 * Whether a return is a reply written on its card, by a person or an agent.
 * @param {any} event
 * @returns {boolean}
 */
export function isCardReply(event) {
  return Boolean(event?.payload?.commentId) && /^(agent-)?reply-/.test(event.eventId ?? '');
}

/**
 * Normalize a typed return event. Flags are denormalized so the hot path does zero table lookups.
 * Returns null on an unknown kind or a missing correlationId (the inbox key, frozen as the cardId).
 * @param {object} input
 * @param {{
 *   now?: number, seq?: number, correlationId?: string, runId?: string,
 *   taskId?: string, raisedBy?: string, eventId?: string, routed?: boolean
 * }} [opts]
 */
export function normalizeWorkflowReturnEvent(input = {}, opts = {}) {
  let source = objectOrEmpty(input);
  let kind = textOrNull(source.kind);
  if (!kind || !WORKFLOW_RETURN_KINDS.includes(kind)) return null;
  let correlationId = textOrNull(source.correlationId ?? source.correlation_id ?? opts.correlationId);
  if (!correlationId) return null;

  let now = Number(opts.now);
  let raisedAt = Number.isFinite(now) ? now : Number(source.raisedAt ?? source.raised_at);
  let seq = Number(source.seq ?? opts.seq);

  let terminal = WORKFLOW_RETURN_TERMINAL_KINDS.includes(kind);
  let hardInterrupt = WORKFLOW_RETURN_HARD_INTERRUPT_KINDS.includes(kind);
  let actionable = WORKFLOW_RETURN_ACTIONABLE_KINDS.includes(kind);
  let twoWayByKind = hardInterrupt || kind === 'needs_context';
  let needsResponse = actionable && (twoWayByKind || source.needsResponse === true || source.needs_response === true);

  return {
    schema: WORKFLOW_RETURN_SCHEMA,
    eventId: textOrNull(source.eventId ?? source.event_id ?? opts.eventId),
    kind, terminal, actionable, hardInterrupt, needsResponse,
    // `routed` marks a return DELIVERED to this card from elsewhere (a join completion routed to its
    // owner) rather than minted by the card's own run. A routed terminal return drives a wake; a bare
    // self-completion terminal return does not re-engage its own card (it only flows to subscribers).
    routed: source.routed === true || opts.routed === true,
    correlationId,
    escalationKind: RETURN_KIND_TO_ESCALATION[kind] ?? null,
    seq: Number.isFinite(seq) ? seq : null,
    detail: textOrNull(source.detail),
    payload: objectOrNull(source.payload),
    supersedes: textOrNull(source.supersedes ?? source.supersedes_id),
    runId: textOrNull(source.runId ?? source.run_id ?? opts.runId),
    taskId: textOrNull(source.taskId ?? source.task_id ?? opts.taskId),
    raisedBy: textOrNull(source.raisedBy ?? source.raised_by ?? opts.raisedBy),
    raisedAt: Number.isFinite(raisedAt) ? raisedAt : null,
  };
}

/** Does `incoming` supersede `prior` in the per-card return inbox? (coalesce/dedup, inv: ordering-safe) */
export function returnEventSupersedes(incoming, prior) {
  if (!incoming || !prior) return false;
  if (incoming.correlationId !== prior.correlationId) return false;
  if (incoming.supersedes && incoming.supersedes === prior.eventId) return true;
  if (isCardReply(prior)) return false;      // what someone wrote is read by a turn
  if (prior.needsResponse) return false;     // an unanswered question never auto-vanishes
  if (prior.terminal) return false;          // a late non-terminal cannot un-finish a run
  if (incoming.seq !== null && prior.seq !== null && incoming.seq < prior.seq) return false;
  let priorCoalesceOnly = !prior.actionable; // progress | partial
  return priorCoalesceOnly && (incoming.actionable || incoming.terminal);
}

/** Fold `incoming` into the bounded per-card return inbox, dropping superseded/stale entries. */
// Cap the return inbox to `limit` WITHOUT evicting an unanswered question (AU18). A blind slice(-limit)
// aged out an unconsumed needsResponse / hard-interrupt return when enough newer sibling returns arrived
// (fan-in of up to 64 children), silently dropping a question that must be answered. Keep every unconsumed
// two-way return, then fill the remaining budget with the most recent others, preserving order. If the
// outstanding questions or routed results exceed the limit, keep them through admission.
// An unread reply or one whose reading turn may still die stays in addition to the history.
function capReturnInbox(list, limit) {
  if (!Array.isArray(list) || list.length <= limit) return Array.isArray(list) ? list.slice(-limit) : [];
  let isProtected = (r) => Boolean(r && (isCardReply(r) ? !r.readAt || r.readBy
    : r.awaitingTurn || (!r.consumedAt && (r.needsResponse || r.hardInterrupt || (r.routed && r.actionable)))));
  // Replies stay in addition to the limit: they must not push out a result that no turn has read.
  let protectedCount = list.filter(r => isProtected(r) && !isCardReply(r)).length;
  let budget = Math.max(0, limit - protectedCount);
  let keptOthers = new Set(budget ? list.filter(r => !isProtected(r)).slice(-budget) : []);
  return list.filter(r => isProtected(r) || keptOthers.has(r));
}

export function coalesceReturnEvents(events, incoming, limit = 12) {
  let list = Array.isArray(events) ? events : [];
  if (!incoming) return capReturnInbox(list, limit);
  // Idempotent re-mint: an incoming whose eventId already sits in the inbox (e.g. the reconcile
  // re-parsed a stable WORKFLOW_RETURN marker on a still-running run) is a no-op — the orchestrator
  // wakes once per DISTINCT return, not once per reconcile pass.
  if (incoming.eventId
    && list.some(prior => prior.eventId === incoming.eventId && prior.correlationId === incoming.correlationId)) {
    return capReturnInbox(list, limit);
  }
  // A coalesce-only incoming is dropped when a terminal for its correlationId already landed.
  if (!incoming.actionable && !incoming.terminal && !isCardReply(incoming)
    && list.some(prior => prior.correlationId === incoming.correlationId && prior.terminal)) {
    return capReturnInbox(list, limit);
  }
  let kept = list.filter(prior => !returnEventSupersedes(incoming, prior));
  kept.push(incoming);
  return capReturnInbox(kept, limit);
}

// ── Per-card comment / note stream (Axis C: human-agent collaboration surface) ───────────────────
// An auditable, attributed, append-only stream of human/agent notes on a card. Distinct from the
// return inbox (machine control events) and the escalation episode (loop-safety state): comments are
// free-form collaboration the board never reasons about, only records and surfaces. Each entry is
// frozen with its author identity + role and the instant it was posted, so the stream is a durable
// audit trail. `reply` marks a comment that also fed the return inbox (a human answer routed to the
// orchestrator) so the two surfaces cross-reference without duplicating the text.
export const WORKFLOW_COMMENT_SCHEMA = 'workflow-comment/v1';
export const WORKFLOW_COMMENT_KINDS = ['comment', 'note', 'reply', 'system'];

/**
 * Normalize a single card comment. Returns null when there is no body AND no chosen option — an empty
 * note is not an auditable event. Carries NO control fields; a comment never moves a card or grants a
 * right. Attribution (`author`, `authorRole`) and `at` are frozen by the caller's principal + clock.
 * @param {object} input
 * @param {{ now?: number, id?: string, author?: string, authorRole?: string }} [opts]
 */
export function normalizeWorkflowComment(input = {}, opts = {}) {
  let source = objectOrEmpty(input);
  let body = textOrNull(source.body ?? source.text ?? source.message ?? source.comment);
  let optionId = textOrNull(source.optionId ?? source.option_id);
  if (!body && !optionId) return null;
  let kind = normalizeKnownValue(source.kind, WORKFLOW_COMMENT_KINDS, 'comment');
  let now = Number(opts.now);
  let at = Number.isFinite(now) ? now : Number(source.at ?? source.createdAt ?? source.created_at);
  return {
    schema: WORKFLOW_COMMENT_SCHEMA,
    id: textOrNull(opts.id ?? source.id),
    cardId: textOrNull(source.cardId ?? source.card_id),
    kind,
    body,
    optionId,
    replyTo: textOrNull(source.replyTo ?? source.reply_to),
    author: textOrNull(opts.author ?? source.author ?? source.raisedBy ?? source.raised_by),
    authorRole: textOrNull(opts.authorRole ?? source.authorRole ?? source.author_role),
    at: Number.isFinite(at) ? at : null,
  };
}

/**
 * Append a normalized comment to the bounded per-card display cache (`card.metadata.comments`). The
 * cache is a tail window (default 50) for cheap rendering; the unbounded audit trail lives in the
 * board event log (one `comment` transition event per post). Returns a new array (pure), oldest first.
 */
export function appendCardComment(comments, comment, limit = 50) {
  let list = Array.isArray(comments) ? comments : [];
  if (!comment) return list.slice(-limit);
  return [...list, comment].slice(-limit);
}

// ── Orchestrator subscription (when a child's return wakes the orchestrator) ─────────────────────
export const WORKFLOW_SUBSCRIPTION_SCHEMA = 'workflow-subscription/v1';
export const WORKFLOW_SUBSCRIPTION_MODES = ['final', 'stage', 'join'];
export const WORKFLOW_JOIN_POLICY_TYPES = ['all', 'any', 'quorum', 'all_settled'];
export const WORKFLOW_SUBSCRIPTION_ON_FAILURE = ['fail_fast', 'all_settled'];

/**
 * Normalize an orchestrator subscription. `join` is a FIXED-membership barrier over `members`,
 * realized as a synthetic dependent (releaseWhen: card_done); `completed` means subtree-complete,
 * not "this run exited", so fixed-member joins compose into a tree. Returns null for a memberless join.
 * @param {object} input
 */
export function normalizeWorkflowSubscription(input = {}) {
  let source = objectOrEmpty(input);
  let mode = normalizeKnownValue(source.mode, WORKFLOW_SUBSCRIPTION_MODES, 'final');
  let onFailure = normalizeKnownValue(source.onFailure ?? source.on_failure, WORKFLOW_SUBSCRIPTION_ON_FAILURE, 'fail_fast');
  // The synthetic join edge's release signal (S5). `card_done` is the safe default; `run_success`
  // releases as soon as a member's run succeeds (useful when members never reach a terminal column).
  let releaseWhen = normalizeKnownValue(source.releaseWhen ?? source.release_when, WORKFLOW_RELEASE_WHEN, 'card_done');
  if (mode !== 'join') return { schema: WORKFLOW_SUBSCRIPTION_SCHEMA, mode, onFailure, releaseWhen };
  let members = [...new Set(
    (Array.isArray(source.members) ? source.members : [])
      .map(member => textOrNull(member && typeof member === 'object' ? (member.cardId ?? member.id) : member))
      .filter(Boolean),
  )];
  if (!members.length) return null;
  let policy = objectOrEmpty(source.joinPolicy ?? source.join_policy);
  let type = normalizeKnownValue(policy.type, WORKFLOW_JOIN_POLICY_TYPES, 'all');
  let k = Number(policy.k);
  let quorumK = type === 'quorum' && Number.isFinite(k) && k >= 1 && k <= members.length ? Math.floor(k) : null;
  if (type === 'quorum' && quorumK === null) type = 'all';   // fail-safe: never under-wait
  // Per-root re-decomposition mints a fresh join per wave; an optional `wave` ordinal (>=1) tags this
  // subscription's join so the orchestrator's reuse guard distinguishes a still-live current-wave join
  // from a retired prior-wave one. Absent → unset (the single-wave path is unchanged).
  let wave = positiveIntegerOrUndefined(source.wave ?? source.waveSeq ?? source.wave_seq);
  return {
    schema: WORKFLOW_SUBSCRIPTION_SCHEMA, mode, onFailure, releaseWhen, members,
    joinPolicy: { type, ...(quorumK !== null ? { k: quorumK } : {}) },
    ...(wave !== undefined ? { wave } : {}),
  };
}

/**
 * Card lifecycle state machine (AD-4). Orthogonal to `columnId` and task status. The scheduler owns
 * every transition except `idle↔blocked`, which the dependency link/unlink path owns.
 */
export const WORKFLOW_CARD_LIFECYCLE_STATES = ['idle', 'blocked', 'queued', 'admitting', 'running'];

/** Normalize a card lifecycle value; absent/unknown/empty collapses to `idle`. */
export function normalizeWorkflowLifecycle(value) {
  let text = textOrNull(value);
  if (!text) return 'idle';
  return WORKFLOW_CARD_LIFECYCLE_STATES.includes(text) ? text : 'idle';
}

/** The two owners that may drive lifecycle transitions. */
export const WORKFLOW_LIFECYCLE_OWNERS = ['scheduler', 'dependency'];

const WORKFLOW_LIFECYCLE_TRANSITIONS = {
  scheduler: [
    ['idle', 'queued'],
    ['queued', 'admitting'],
    ['admitting', 'running'],
    ['running', 'idle'],
    ['admitting', 'queued'],
    ['running', 'queued'],
  ],
  dependency: [
    ['idle', 'blocked'],
    ['blocked', 'idle'],
  ],
};

/**
 * Is a lifecycle transition legal for the given owner? Same-state (from===to) is always allowed
 * (idempotent). The scheduler owns admission/rollback/re-drive; the `dependency` owner owns only
 * `idle↔blocked`. Any other (from, to) returns false.
 */
export function isWorkflowLifecycleTransitionAllowed(from, to, owner) {
  let f = normalizeWorkflowLifecycle(from);
  let t = normalizeWorkflowLifecycle(to);
  if (f === t) return true;
  let edges = WORKFLOW_LIFECYCLE_TRANSITIONS[owner];
  if (!edges) return false;
  return edges.some(([a, b]) => a === f && b === t);
}

/**
 * Board-native dependency release semantics (AD-5). `card_done` is the safe default; `run_success`
 * is documented unsafe under reworkable upstreams.
 */
export const WORKFLOW_RELEASE_WHEN = ['run_success', 'audit_passed', 'card_done'];
export const WORKFLOW_ON_UPSTREAM_FAILURE = ['block_and_escalate', 'release', 'cancel_self'];

/**
 * Normalize a `dependsOn` list into `{ cardId, releaseWhen, onUpstreamFailure }` entries. Accepts an
 * array of cardId strings (shorthand) or objects; entries without a cardId are dropped; unknown enum
 * values coerce to the default; entries dedupe by cardId (last wins).
 */
export function normalizeWorkflowDependsOn(input) {
  let source = Array.isArray(input) ? input : (input === undefined || input === null ? [] : [input]);
  let byCardId = new Map();
  for (let item of source) {
    let cardId = typeof item === 'object' && item !== null
      ? textOrNull(item.cardId ?? item.card_id ?? item.id)
      : textOrNull(item);
    if (!cardId) continue;
    let releaseWhen = normalizeKnownValue(
      typeof item === 'object' && item !== null ? (item.releaseWhen ?? item.release_when) : null,
      WORKFLOW_RELEASE_WHEN,
      'card_done',
    );
    let onUpstreamFailure = normalizeKnownValue(
      typeof item === 'object' && item !== null ? (item.onUpstreamFailure ?? item.on_upstream_failure) : null,
      WORKFLOW_ON_UPSTREAM_FAILURE,
      'block_and_escalate',
    );
    byCardId.set(cardId, { cardId, releaseWhen, onUpstreamFailure });
  }
  return [...byCardId.values()];
}

/**
 * Built-in gate vocabulary — the seed ids of the gate-predicate registry (`GATE_PREDICATES`). These
 * are always present. The registry is open via `registerWorkflowGate`, so config may also REFERENCE a
 * registered custom predicate id; a gate id that is neither built-in nor registered fails closed. Use
 * `isKnownWorkflowGate` / `listWorkflowGateIds` for membership — never compare against this array
 * directly, or registered customs would read as unknown.
 */
export const WORKFLOW_GATE_VOCABULARY = [
  'classified_and_project_scoped',
  'has_owner_and_acceptance',
  'no_active_blocker',
  'audit_pass_or_explicit_waiver',
  'clean_diff_and_hygiene',
  'rework_authorized',
  'decision_resolution',
];

/** Floor-gate classification (inv 9, 10). */
export const WORKFLOW_HYGIENE_GATES = ['clean_diff_and_hygiene'];
export const WORKFLOW_AUDIT_GATES = ['audit_pass_or_explicit_waiver'];
export const WORKFLOW_RECOVERY_GATES = ['rework_authorized'];

export function gateIsHygiene(gateId) {
  return WORKFLOW_HYGIENE_GATES.includes(gateId);
}

export function gateIsAudit(gateId) {
  return WORKFLOW_AUDIT_GATES.includes(gateId);
}

export function gateIsRecovery(gateId) {
  return WORKFLOW_RECOVERY_GATES.includes(gateId);
}

/**
 * Floor-gate monotonicity: `customGateIds` must be a superset of the floor (hygiene + audit) gates
 * present in `baseGateIds`. Adding non-floor gates is fine; dropping a floor gate is non-monotonic.
 */
export function isFloorGateMonotonic(baseGateIds, customGateIds) {
  let base = textArray(baseGateIds);
  let custom = new Set(textArray(customGateIds));
  return base
    .filter(gate => gateIsHygiene(gate) || gateIsAudit(gate))
    .every(gate => custom.has(gate));
}

/**
 * Column-automation action dispatch table — the closed vocabulary of column `automation.action` ids
 * and the runtime behavior class each one drives. `execution` actions spawn or require a run (so a card
 * in such a column can strand a recoverable run); `pendingChange` actions imply a worked card may hold
 * uncommitted working-tree changes that reserve file scope. The board normalizer stays permissive
 * (board-agnostic), so authoring is the validation boundary: `define_column` rejects an action absent
 * from this table fail-closed, mirroring how the gate registry rejects an unknown gate id.
 */
export const WORKFLOW_ACTION_DISPATCH = {
  classify: { kind: 'intake' },
  scope: { kind: 'intake' },
  orchestrate: { kind: 'execution', execution: true },
  execute: { kind: 'execution', execution: true, pendingChange: true },
  audit: { kind: 'execution', execution: true, pendingChange: true },
  publish: { kind: 'execution', execution: true, pendingChange: true },
  close: { kind: 'terminal' },
  await_human: { kind: 'human' },
};

/** Every built-in column action id, in dispatch order. */
export const WORKFLOW_COLUMN_ACTIONS = Object.keys(WORKFLOW_ACTION_DISPATCH);

/** Is this a known column action? Unknown actions are rejected at the authoring boundary. */
export function isKnownWorkflowAction(action) {
  return WORKFLOW_COLUMN_ACTIONS.includes(textOrNull(action));
}

/** Does this action spawn or require a run (an execution-class column that can strand a run)? */
export function workflowActionIsExecution(action) {
  return Boolean(WORKFLOW_ACTION_DISPATCH[textOrNull(action)]?.execution);
}

/** Does this action imply a worked card may hold uncommitted changes that reserve file scope? */
export function workflowActionHoldsPendingChange(action) {
  return Boolean(WORKFLOW_ACTION_DISPATCH[textOrNull(action)]?.pendingChange);
}

// The autonomy "volume slider" maps a level to a per-stage automation profile, keyed by column ACTION
// (so a renamed/reordered board still maps correctly). Each level cumulatively unlocks more auto-advance
// from the front of the pipeline: a human hands the card off at the first stage whose autoAdvance is
// false. L5 is full autonomy (every stage auto-advances, board self-merges). 'manual' returns null — it
// is the fully per-column custom board, so the preset overrides nothing.
const AUTONOMY_AUTO_ADVANCE_BY_LEVEL = {
  1: [],
  2: ['classify', 'scope'],
  3: ['classify', 'scope', 'orchestrate'],
  4: ['classify', 'scope', 'orchestrate', 'execute', 'audit'],
  5: ['classify', 'scope', 'orchestrate', 'execute', 'audit', 'publish'],
};

const AUTONOMY_PRESET_ACTIONS = ['classify', 'scope', 'orchestrate', 'execute', 'audit', 'publish'];

/**
 * Pure: describe the per-stage settings a numeric autonomy level implies, keyed by column action.
 * Returns `{ publishMode, columns: { <action>: { autoAdvance, mode } } }`. L5 publishes after audit
 * (auto-merge); L3/L4 keep `publishMode: 'manual'` (a human approves the merge). 'manual' returns null
 * — the board keeps each column's individually-set autoAdvance/mode untouched.
 */
export function autonomyPreset(level) {
  let normalized = normalizeAutonomyLevel(level, null);
  if (normalized === 'manual' || normalized === null) return null;
  let autoActions = new Set(AUTONOMY_AUTO_ADVANCE_BY_LEVEL[normalized] ?? []);
  let columns = {};
  for (let action of AUTONOMY_PRESET_ACTIONS) {
    let autoAdvance = autoActions.has(action);
    // An auto-advancing stage keeps its column's own configured mode (so full autonomy reproduces the
    // board's tuned defaults exactly); a non-advancing stage is forced to `manual` so the daemon never
    // auto-starts it and a human owns the hand-off.
    columns[action] = autoAdvance ? { autoAdvance } : { autoAdvance, mode: 'manual' };
  }
  return {
    publishMode: normalized >= 5 ? 'after_audit' : 'manual',
    columns,
  };
}

const DEFAULT_WORKFLOW_COLUMNS = [
  {
    // The explicit human entry point: new work (MCP intake, human-authored cards) lands here. A board
    // marks exactly the columns humans feed cards into; the default board's intake column is `ideas`.
    id: 'ideas',
    title: 'Ideas / Inbox',
    entryPoint: true,
    automation: { trigger: 'manual', action: 'classify', mode: 'gated' },
  },
  {
    id: 'backlog',
    title: 'Backlog',
    automation: { trigger: 'manual', action: 'scope', mode: 'gated', agents: ['orchestrator'] },
  },
  {
    id: 'ready',
    title: 'Tasks',
    automation: {
      trigger: 'on_enter',
      action: 'orchestrate',
      mode: 'auto',
      agents: ['orchestrator'],
    },
  },
  {
    id: 'in-progress',
    title: 'In Progress',
    automation: {
      trigger: 'lease_required',
      action: 'execute',
      mode: 'gated',
      agents: ['backend-engineer', 'ui-engineer', 'provider-engineer', 'tooling-engineer'],
    },
  },
  {
    id: 'quality-audit',
    title: 'Quality Audit',
    automation: {
      trigger: 'on_enter',
      action: 'audit',
      mode: 'gated',
      agents: ['qa-engineer', 'code-reviewer'],
    },
  },
  {
    id: 'commit-publish',
    title: 'Commit / Publish',
    automation: {
      trigger: 'manual',
      action: 'publish',
      mode: 'gated',
      agents: ['release-manager'],
      approvalMode: 'plan',
      // Not a capacity limit: publishing writes the shared base branch, one card at a time.
      parallelLimit: 1,
    },
  },
  {
    id: 'done',
    title: 'Done',
    automation: { trigger: 'manual', action: 'close', mode: 'manual', closeKind: 'success' },
  },
  {
    // Human-decision lane (non-terminal). A card lands here only when the orchestrator explicitly asks a
    // human (a `needs_human` escalation), or — as a loop-safety backstop — when board re-engagement is
    // exhausted. It is NOT an execution column (no run is spawned); the card waits for a human answer,
    // which routes it back to the orchestrator (→ ready) or to a terminal.
    id: 'needs-decision',
    title: 'Needs Decision',
    automation: { trigger: 'manual', action: 'await_human', mode: 'manual' },
  },
  {
    // Discard terminal: cancelled, human/orchestrator-rejected, and reaped runtime-debris cards. Distinct
    // from `done` via closeKind so success throughput and the audit history stay clean.
    id: 'rejected',
    title: 'Rejected',
    automation: { trigger: 'manual', action: 'close', mode: 'manual', closeKind: 'rejected' },
  },
];

// Per-root convergence cap (iterative re-decomposition). The optional board budget (Axis E) is opt-in
// and defaults to uncapped, so a happy-path re-decompose loop — which accrues nothing in attemptCount
// or reworkCycles — is otherwise UNBOUNDED. This cap is ALWAYS-ON (no configured:false escape): the
// DEFAULT constants always apply, bounding a root's growth across three dimensions. Sized generously so a genuinely large idea is
// not clipped prematurely; a board may raise (or lower) any dimension via automation.rootConvergence.
export const DEFAULT_ROOT_MAX_DEPTH = 6;     // ancestor-chain length under a root (decompose nesting)
export const DEFAULT_ROOT_MAX_FANOUT = 64;   // total descendants sharing the root
export const DEFAULT_ROOT_MAX_RUNS = 128;    // runs of one card under the root since its last progress
const DEFAULT_ROOT_LIMITS = {
  depth: DEFAULT_ROOT_MAX_DEPTH,
  fanout: DEFAULT_ROOT_MAX_FANOUT,
  runCount: DEFAULT_ROOT_MAX_RUNS,
};
// Anti-loop safety cap of the orchestrator return channel: how many times the board may return one card
// to the project orchestrator (audit FAIL rework, a refused route, an unreadable context, a failed result
// delivery, a blocked dependency) without the card's audit passing. Past it the board raises ONE owner
// escalation instead of waking the orchestrator again. A board may set automation.orchestratorReturnCap.
export const DEFAULT_ORCHESTRATOR_RETURN_CAP = 8;

const DEFAULT_WORKFLOW_BOARD_AUTOMATION = {
  pickup: 'auto',
  recovery: 'manual',
  returnWake: 'auto',
  stopPolicy: 'drain',
  publishMode: 'manual',
  // Global autonomy level: an integer 1..5, or the string 'manual' for a fully per-column custom
  // board. 5 is full autonomy (the default board ships at 5 via the L5 preset). The per-stage
  // settings a numeric level implies are described by `autonomyPreset(level)`.
  autonomyLevel: 5,
  defaultApprovalMode: 'plan',
  orchestratorReturnCap: DEFAULT_ORCHESTRATOR_RETURN_CAP,
  fallbackAgents: ['orchestrator'],
  // Only intake ideas can close on decomposition. Execution cards wait for audited delivery.
  decompositionClosesParent: true,
  // Autonomous boards may opt into a branch per card. In the project directory,
  // unfinished changes continue to reserve their files between runs.
  worktreeIsolation: false,
};

const DEFAULT_WORKFLOW_TRANSITIONS = [
  {
    from: 'ideas',
    to: 'backlog',
    gate: 'classified_and_project_scoped',
  },
  {
    from: 'backlog',
    to: 'ready',
    gate: 'has_owner_and_acceptance',
  },
  {
    from: 'ready',
    to: 'in-progress',
    gate: 'has_owner_and_acceptance',
    gates: ['has_owner_and_acceptance', 'no_active_blocker'],
  },
  {
    from: 'in-progress',
    to: 'quality-audit',
    gate: 'no_active_blocker',
  },
  {
    from: 'quality-audit',
    to: 'commit-publish',
    gate: 'audit_pass_or_explicit_waiver',
  },
  {
    from: 'commit-publish',
    to: 'done',
    gate: 'clean_diff_and_hygiene',
  },
  // Governed rework kickback. The forward DAG is happy-path only; a stuck stage routes back to
  // `ready` (the column that owns the orchestrate action) so the orchestrator re-routes by
  // escalation kind. The `rework_authorized` gate keeps this from being a free backward move:
  // it requires a recorded escalation episode or a failed audit, never an arbitrary regression.
  {
    from: 'in-progress',
    to: 'ready',
    gate: 'rework_authorized',
  },
  {
    from: 'quality-audit',
    to: 'ready',
    gate: 'rework_authorized',
  },
  // Human-decision lane. The board/orchestrator parks a card in `needs-decision` (a daemon-bypass move,
  // so no inbound transition is declared); the human's answer routes it back to the orchestrator
  // (→ ready, carrying the answer) or retires it to the reject terminal. Both exits stay governed.
  // Cancelled / runtime-debris / orchestrator-reject cards reach `rejected` via daemon bypass too, so
  // the only declared inbound edge to the reject terminal is this governed human one.
  {
    from: 'needs-decision',
    to: 'ready',
    gate: 'rework_authorized',
  },
  {
    from: 'needs-decision',
    to: 'rejected',
    gate: 'decision_resolution',
  },
];

/**
 * The built-in gate predicates that seed the registry. A predicate is `(card, checks, request) =>
 * { ok, reason }`; `ok` is the pass/fail verdict and `reason` the failure explanation.
 */
const BUILT_IN_GATE_PREDICATES = {
  classified_and_project_scoped: (card) => ({
    ok: hasText(card.projectId) && hasText(card.domain),
    reason: 'Card must have projectId and domain before leaving ideas.',
  }),
  has_owner_and_acceptance: (card) => ({
    ok: hasText(card.owner) && card.acceptanceCriteria.length > 0,
    reason: 'Card must have an owner and acceptance criteria.',
  }),
  no_active_blocker: (card) => ({
    ok: card.blockers.length === 0 && !card.recoveryFlags.includes('blocked'),
    reason: 'Card has an active blocker.',
  }),
  audit_pass_or_explicit_waiver: (card, checks) => ({
    ok: checkPassed(checks.audit) || checkPassed(checks.auditWaiver),
    reason: 'Quality audit must pass or have an explicit waiver.',
  }),
  clean_diff_and_hygiene: (card, checks) => ({
    ok: checkPassed(checks.cleanDiff) && (
      checkPassed(checks.hygiene)
      || checkPassed(checks.publicHygiene)
      || checkPassed(checks.packageHygiene)
    ),
    reason: 'Commit/publish requires clean diff plus hygiene check.',
  }),
  // Backward rework is allowed only with a governed reason: a live escalation episode the orchestrator
  // must re-route, an audit the auditor explicitly failed, or a board return-loop re-engagement waking a
  // dormant orchestrator with queued returns to deliver. `request.reworkAuthorized` is set ONLY by the
  // daemon board-self-drive (the service gates it on the daemon principal), never by a caller body.
  rework_authorized: (card, checks, request) => ({
    ok: hasActiveEscalation(card) || checkFailed(checks.audit) || request?.reworkAuthorized === true,
    reason: 'Rework to ready requires a recorded escalation, a failed audit, or a board re-engagement.',
  }),
  // A governed retirement to the reject terminal: like rework_authorized it requires a real reason —
  // an open escalation episode (the card sits in the human-decision lane), a failed audit, or an
  // authorized board/operator decision — never an arbitrary discard.
  decision_resolution: (card, checks, request) => ({
    ok: hasActiveEscalation(card) || checkFailed(checks.audit) || request?.reworkAuthorized === true,
    reason: 'Resolution to rejected requires an open escalation, a failed audit, or an authorized decision.',
  }),
};

/**
 * The gate-predicate registry: an open map seeded with every built-in predicate. Custom gates register
 * a predicate under a new id (`registerWorkflowGate`); the validator and evaluator resolve gate ids
 * through this map, so a registered gate is first-class everywhere a built-in is. A gate id absent from
 * the map fails closed.
 */
const GATE_PREDICATES = new Map(Object.entries(BUILT_IN_GATE_PREDICATES));

/**
 * Register (or override) a gate predicate. `id` is the gate id config references; `predicate` is
 * `(card, checks, request) => { ok, reason }`. Returns the id. Built-in ids may be overridden but the
 * built-in seed list (`WORKFLOW_GATE_VOCABULARY`) is unchanged — overriding only swaps the predicate.
 */
export function registerWorkflowGate(id, predicate) {
  let gateId = textOrNull(id);
  if (!gateId) throw new Error('registerWorkflowGate requires a non-empty gate id.');
  if (typeof predicate !== 'function') throw new Error(`registerWorkflowGate("${gateId}") requires a predicate function.`);
  GATE_PREDICATES.set(gateId, predicate);
  return gateId;
}

/** Resolve a gate predicate by id, or null if no built-in/registered predicate owns it. */
export function getWorkflowGate(id) {
  return GATE_PREDICATES.get(textOrNull(id)) ?? null;
}

/** Is this gate id known (built-in or registered)? Unknown ids fail closed. */
export function isKnownWorkflowGate(id) {
  return GATE_PREDICATES.has(textOrNull(id));
}

/** Every currently-known gate id (built-in + registered), insertion-ordered. */
export function listWorkflowGateIds() {
  return [...GATE_PREDICATES.keys()];
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function checkFailed(value) {
  if (value === false) return true;
  if (value === null || value === undefined || value === true) return false;
  if (typeof value === 'object') return checkFailed(value.status);
  return ['failed', 'fail', 'error', 'blocked', 'rejected'].includes(String(value).trim().toLowerCase());
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function textOrNull(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') {
    let preferred = value.reason ?? value.message ?? value.title ?? value.description ?? value.code ?? value.status;
    if (preferred !== undefined && preferred !== null) return textOrNull(preferred);
    try {
      let text = JSON.stringify(value);
      return text && text !== '{}' ? text : null;
    } catch {
      return null;
    }
  }
  let text = String(value).trim();
  return text.length > 0 ? text : null;
}

/**
 * The distinct non-empty texts of a value or a list of values, in order.
 * @param {unknown} value
 * @returns {string[]}
 */
export function textArray(value) {
  let source = Array.isArray(value) ? value : (value === undefined || value === null ? [] : [value]);
  let items = source
    .map(item => textOrNull(item))
    .filter(Boolean);
  return [...new Set(items)];
}

function positiveVersion(value, fallback = 1) {
  let version = Number(value);
  if (!Number.isFinite(version) || version < 1) return fallback;
  return Math.floor(version);
}

function nonNegativeIntOrNull(value) {
  let n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

function nonNegativeNumberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  let n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// Token usage of a run or runtime task, as Agent Pool reports it: the breakdown of `tokens` (the run's
// own usage, sub-agents and helper calls included), the sub-agents' and the helper calls' shares of it,
// the tool calls the run guard refused (Agent Pool claude-run-guard.js), and consultations the run
// initiated, kept apart from its own tokens. Null when nothing was reported (unknown).
export const WORKFLOW_USAGE_FIELDS = [
  'input',
  'output',
  'cacheRead',
  'cacheWrite',
  'subagents',
  'subagentTokens',
  'helperTokens',
  'consultations',
  'consultTokens',
  'guardRefusals',
];

/**
 * Per-model usage `{ [model]: { tokens, costUsd } }` from Agent Pool's `stats.models` (or an already
 * normalized map). Null when no model reported anything.
 * @param {unknown} value
 * @returns {Record<string, {tokens: number, costUsd: number|null}>|null}
 */
function normalizeModelUsage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  let models = {};
  for (let [model, usage] of Object.entries(value)) {
    let tokens = nonNegativeIntOrNull(usage?.tokens ?? usage?.total);
    if (!textOrNull(model) || tokens === null) continue;
    models[model] = {
      tokens,
      costUsd: nonNegativeNumberOrNull(usage?.costUsd),
    };
  }
  return Object.keys(models).length ? models : null;
}

export function normalizeWorkflowUsage(value) {
  if (!value || typeof value !== 'object') return null;
  let usage = {};
  for (let field of WORKFLOW_USAGE_FIELDS) {
    let count = nonNegativeIntOrNull(value[field]);
    if (count !== null) usage[field] = count;
  }
  // The size of the session's context after the run. It is a state, so it is never added up.
  let contextTokens = nonNegativeIntOrNull(value.contextTokens);
  if (contextTokens) usage.contextTokens = contextTokens;
  let models = normalizeModelUsage(value.models);
  if (models) usage.models = models;
  let subagentItems = normalizeSubagentItems(value.subagentItems);
  if (subagentItems) usage.subagentItems = subagentItems;
  let consultationTaskIds = textArray(value.consultationTaskIds).slice(0, USAGE_NODES_KEPT);
  if (consultationTaskIds.length) usage.consultationTaskIds = consultationTaskIds;
  return Object.keys(usage).length ? usage : null;
}

// The execution tree nodes inside a run (Agent Pool stats): its native sub-agents and the consultations
// it started, at most USAGE_NODES_KEPT of each.
const USAGE_NODES_KEPT = 20;

function normalizeSubagentItems(value) {
  if (!Array.isArray(value)) return null;
  let items = value.filter(item => textOrNull(item?.id)).slice(0, USAGE_NODES_KEPT).map(item => ({
    id: textOrNull(item.id),
    type: textOrNull(item.type),
    description: textOrNull(item.description),
    tokens: nonNegativeIntOrNull(item.tokens),
  }));
  return items.length ? items : null;
}

/**
 * Add one normalized usage record to a running total (the counted fields and the per-model map; a model
 * cost turns unknown once one part of it is unknown). Mutates and returns `total`.
 * @param {object} total
 * @param {object|null} usage
 * @returns {object}
 */
export function addWorkflowUsage(total, usage) {
  if (!usage) return total;
  for (let field of WORKFLOW_USAGE_FIELDS) {
    let count = nonNegativeIntOrNull(usage[field]);
    if (count !== null) total[field] = (total[field] ?? 0) + count;
  }
  for (let [model, part] of Object.entries(normalizeModelUsage(usage.models) ?? {})) {
    let current = total.models?.[model];
    total.models ??= {};
    total.models[model] = current ? {
      tokens: current.tokens + part.tokens,
      costUsd: current.costUsd === null || part.costUsd === null ? null : current.costUsd + part.costUsd,
    } : part;
  }
  return total;
}

/** Complexity levels the model routing policy reads (Agent Pool src/runner/model-routing.js). */
export const WORKFLOW_COMPLEXITY_LEVELS = ['low', 'normal', 'high'];

const WORKFLOW_ROUTING_TEXT_FIELDS = [
  'provider', 'model', 'tier', 'stage', 'role', 'projectId', 'complexity', 'source', 'reason',
  'message', 'kind', 'subagentModel', 'resolvedBy', 'billing', 'billingPolicy', 'reasoningEffort',
  'requestedReasoningEffort', 'reasoningEffortSource',
];
const WORKFLOW_ROUTING_SOURCE_FIELDS = ['provider', 'model', 'tier', 'maxTier', 'approvalMode', 'limits'];

/**
 * The model routing decision recorded on a run: what ran (or was refused) and why. Null when absent.
 * @param {unknown} value
 * @returns {object|null}
 */
export function normalizeWorkflowRouting(value) {
  if (!value || typeof value !== 'object') return null;
  let routing = {};
  for (let field of WORKFLOW_ROUTING_TEXT_FIELDS) {
    let text = textOrNull(value[field]);
    if (text) routing[field] = text;
  }
  let given = /** @type {{ authorization?: { source?: string } }} */ (value).authorization;
  let authorization = normalizeModelAuthorization(given);
  let approvalSource = textOrNull(given?.source);
  if (authorization) {
    routing.authorization = {
      ...authorization,
      ...(approvalSource ? { source: approvalSource } : {}),
    };
  }
  if (value.refused === true) routing.refused = true;
  if (value.deterministic === true) routing.deterministic = true;
  if (value.orchestrateOnly === true) routing.orchestrateOnly = true;
  if (value.readOnly === true) routing.readOnly = true;
  if (/** @type {{ fallback?: boolean }} */ (value).fallback === true) routing.fallback = true;
  if (/** @type {{ transient?: boolean }} */ (value).transient === true) routing.transient = true;
  // The policy layer of each value (resource policy: global, project, role, stage, task), the ceilings
  // and the run limits the route was checked against.
  let sources = Object.fromEntries(WORKFLOW_ROUTING_SOURCE_FIELDS
    .map(field => [field, textOrNull(value.sources?.[field])])
    .filter(([, layer]) => layer));
  if (Object.keys(sources).length) routing.sources = sources;
  let maxTier = textOrNull(value.ceiling?.maxTier);
  let approvalMode = textOrNull(value.ceiling?.approvalMode);
  if (maxTier || approvalMode) {
    routing.ceiling = {
      maxTier,
      approvalMode,
    };
  }
  let softSeconds = positiveIntegerOrUndefined(value.limits?.softSeconds);
  let hardSeconds = positiveIntegerOrUndefined(value.limits?.hardSeconds);
  if (softSeconds && hardSeconds) {
    routing.limits = {
      softSeconds,
      hardSeconds,
    };
  }
  return Object.keys(routing).length ? routing : null;
}

/**
 * An owner's authorization for a model above the approved tier: who approved it, why and, when given, the
 * recorded decision. Null without an approver or a reason.
 * @param {unknown} value
 * @returns {{approvedBy: string, reason: string, decision?: string}|null}
 */
export function normalizeModelAuthorization(value) {
  if (!value || typeof value !== 'object') return null;
  let record = /** @type {{ approvedBy?: string, approved_by?: string, reason?: string, decision?: string }} */ ({ ...value });
  let approvedBy = textOrNull(record.approvedBy ?? record.approved_by);
  let reason = textOrNull(record.reason);
  let decision = textOrNull(record.decision);
  return approvedBy && reason ? { approvedBy, reason, ...(decision ? { decision } : {}) } : null;
}

function normalizeKnownValue(value, supported, fallback) {
  let text = textOrNull(value);
  if (!text) return fallback;
  return supported.includes(text) ? text : fallback;
}

function positiveIntegerOrUndefined(value) {
  let number = Number(value);
  if (!Number.isFinite(number) || number < 1) return undefined;
  return Math.floor(number);
}

export function checkPassed(value) {
  if (value === true) return true;
  if (value === false || value === null || value === undefined) return false;
  if (typeof value === 'object') return checkPassed(value.status);
  let status = String(value).trim().toLowerCase();
  return ['passed', 'pass', 'ok', 'clean', 'complete', 'waived', 'waiver'].includes(status);
}

function objectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function objectOrNull(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/**
 * Route a new root using the column policy and the origin established by the service.
 * @param {{automation?: {action?: string, coordinator?: string}} | undefined} column
 * @param {boolean} [fromTracker] supplied by the trusted dispatcher
 * @returns {boolean}
 */
export function mainCoordinatesRoot(column, fromTracker = false) {
  let policy = column?.automation;
  return policy?.action === 'orchestrate'
    && (policy.coordinator === 'main' || (policy.coordinator === 'tracker_main' && fromTracker));
}

export function normalizeWorkflowAutomation(input = {}) {
  let automation = objectOrEmpty(input);
  let normalized = {
    trigger: textOrNull(automation.trigger),
    coordinator: ['main', 'tracker_main'].includes(automation.coordinator) ? automation.coordinator : undefined,
    executionTarget: textOrNull(automation.executionTarget),
    consultation: textOrNull(automation.consultation),
    escalation: textOrNull(automation.escalation),
    action: textOrNull(automation.action),
    // Terminal flavor for an `action: 'close'` column. `success` (or absent) is the happy-path Done
    // terminal; `rejected` is the discard terminal (cancelled / rejected / runtime-debris). Lets the
    // service resolve the two terminals apart without hardcoding a column id (the board stays data-driven).
    closeKind: textOrNull(automation.closeKind ?? automation.close_kind),
    mode: textOrNull(automation.mode),
    // Per-column autonomy knob: when a card's work in THIS column finishes, may the daemon
    // auto-advance it onward / auto-start its stage? Default true preserves the current full-auto
    // behavior; false leaves the card for a human (the daemon does not auto-advance it).
    autoAdvance: (automation.autoAdvance ?? automation.auto_advance) === undefined
      ? true
      : Boolean(automation.autoAdvance ?? automation.auto_advance),
    agent: textOrNull(automation.agent ?? automation.agentSlug ?? automation.agent_slug),
    agents: textArray(automation.agents ?? automation.agentPool ?? automation.agent_pool),
    // Skills of the stage, by name from the skill catalog, added to the stage agent's role context.
    skills: textArray(automation.skills),
    approvalMode: textOrNull(automation.approvalMode) ?? textOrNull(automation.approval_mode),
    resourceGroup: textOrNull(automation.resourceGroup) ?? textOrNull(automation.resource_group),
    // Opt-in cap on the runs of the column; absent, Agent Pool's host and provider admission decides.
    parallelLimit: positiveIntegerOrUndefined(automation.parallelLimit ?? automation.parallel_limit),
    // Occupancy WIP cap (Axis C): bounds how many cards may OCCUPY the column at once — including a
    // card that finished its run but was not advanced — whereas parallelLimit bounds only the
    // concurrently RUNNING agents. Opt-in per column; absent → uncapped.
    occupancyLimit: Number.isFinite(Number(automation.occupancyLimit ?? automation.occupancy_limit))
      ? Math.max(1, Math.floor(Number(automation.occupancyLimit ?? automation.occupancy_limit)))
      : undefined,
    // Stale/aging budget (Axis C): max wall-clock a worked card may occupy this column after its run
    // ends before it escalates. Opt-in per column; absent → the service module default; an explicit 0
    // disables aging for the column.
    staleAgeMs: Number.isFinite(Number(automation.staleAgeMs ?? automation.stale_age_ms))
      ? Math.max(0, Math.floor(Number(automation.staleAgeMs ?? automation.stale_age_ms)))
      : undefined,
    enabled: automation.enabled === undefined ? undefined : Boolean(automation.enabled),
  };
  return Object.fromEntries(Object.entries(normalized).filter(([, value]) => {
    if (value === undefined || value === null) return false;
    if (Array.isArray(value) && value.length === 0) return false;
    return true;
  }));
}

export function normalizeWorkflowBoardMode(value, fallback = 'armed') {
  return normalizeKnownValue(value, WORKFLOW_BOARD_MODES, fallback);
}

// Daemon floor-sign waiver (separated-duty escape, inv 47; default OFF). In autonomous mode the
// daemon both executes a card and reconciles its release tail, so signing that card's own
// audit/hygiene floor would be an executor signing its own work. This opt-in, per-board waiver
// authorizes that self-sign and records the human approver who accepted it, so the bypass stays
// attributable. Absent or approver-less input → no waiver (separated duty stays enforced).
function normalizeDaemonFloorSignWaiver(input) {
  let waiver = objectOrNull(input);
  if (!waiver) return undefined;
  let approver = textOrNull(waiver.approver ?? waiver.approvedBy ?? waiver.approved_by);
  if (!approver) return undefined;
  let normalized = { approver };
  let reason = textOrNull(waiver.reason);
  if (reason) normalized.reason = reason;
  let at = Number(waiver.at);
  if (Number.isFinite(at) && at > 0) normalized.at = at;
  return normalized;
}

// Board-level cumulative cost budget (Axis E). Concurrency limits cap how many runs execute at once
// but not how much they spend in total, so a wide/deep decompose tree can burn unbounded tokens and
// wall-clock. This normalizes an opt-in ceiling across three cumulative dimensions; an absent or
// non-positive value on a dimension means that dimension is uncapped. Absent budget entirely → the
// prior unbounded behaviour, so existing boards are unaffected until a budget is authored.
function normalizeWorkflowBoardBudget(input) {
  let budget = objectOrNull(input);
  if (!budget) return undefined;
  let tokens = positiveIntegerOrUndefined(budget.tokens ?? budget.maxTokens ?? budget.max_tokens);
  let wallClockMs = positiveIntegerOrUndefined(
    budget.wallClockMs ?? budget.wall_clock_ms ?? budget.maxWallClockMs ?? budget.max_wall_clock_ms,
  );
  let runCount = positiveIntegerOrUndefined(
    budget.runCount ?? budget.run_count ?? budget.maxRuns ?? budget.max_runs,
  );
  let normalized = {};
  if (tokens !== undefined) normalized.tokens = tokens;
  if (wallClockMs !== undefined) normalized.wallClockMs = wallClockMs;
  if (runCount !== undefined) normalized.runCount = runCount;
  return Object.keys(normalized).length ? normalized : undefined;
}

// Pure breach check: compare cumulative spend against a normalized board budget. The limit is a hard
// ceiling — a dimension breaches once spend reaches it (>=), so the dimension's last admission is the
// one that meets the cap and no further admission is granted. Returns the breached dimensions so the
// caller can refuse admission, pause the board, and escalate with an attributable reason. An absent
// or empty budget is never breached (uncapped), preserving the prior unbounded behaviour.
export function evaluateWorkflowBoardBudget(budget, spend = {}) {
  let normalized = normalizeWorkflowBoardBudget(budget);
  if (!normalized) return { ok: true, configured: false, budget: null, breaches: [] };
  let breaches = [];
  for (let dimension of ['tokens', 'wallClockMs', 'runCount']) {
    let limit = normalized[dimension];
    if (limit === undefined) continue;
    let spent = Number(spend?.[dimension]);
    if (!Number.isFinite(spent)) spent = 0;
    if (spent >= limit) breaches.push({ dimension, limit, spent });
  }
  return { ok: breaches.length === 0, configured: true, budget: normalized, breaches };
}

// The limits a board sets itself. Boards used to store the built-in defaults, so a value equal to its default is no
// choice: the resource policy decides that dimension. Undefined when the board sets none.
function boardRootConvergence(input) {
  let limits = normalizeWorkflowRootConvergence(input);
  let own = Object.entries(limits).filter(([dimension, limit]) => limit !== DEFAULT_ROOT_LIMITS[dimension]);
  return own.length ? Object.fromEntries(own) : undefined;
}

// Normalize an optional override for the per-root convergence cap. UNLIKE the budget there is no
// configured:false / uncapped state — a missing or non-positive dimension falls back to its DEFAULT
// constant, so the bound is on even on an unauthored full-autonomy board.
function normalizeWorkflowRootConvergence(input) {
  let source = objectOrEmpty(input);
  let depth = positiveIntegerOrUndefined(source.depth ?? source.maxDepth ?? source.max_depth);
  let fanout = positiveIntegerOrUndefined(source.fanout ?? source.maxFanout ?? source.max_fanout);
  let runCount = positiveIntegerOrUndefined(source.runCount ?? source.run_count ?? source.maxRuns ?? source.max_runs);
  return {
    depth: depth ?? DEFAULT_ROOT_LIMITS.depth,
    fanout: fanout ?? DEFAULT_ROOT_LIMITS.fanout,
    runCount: runCount ?? DEFAULT_ROOT_LIMITS.runCount,
  };
}

// Pure breach check for the per-root convergence cap. Each dimension is a hard ceiling — it breaches
// once spend reaches it (>=), mirroring evaluateWorkflowBoardBudget exactly. The limits come from a
// normalized rootConvergence record (always present via the DEFAULT constants), so — unlike the budget
// — there is no uncapped branch: an unauthored board still bounds every root. Returns the breached
// dimensions so the caller can refuse admission and preserve the wave with an attributable wait.
export function evaluateRootConvergence({ depth, fanout, runCount } = {}, override) {
  let limits = normalizeWorkflowRootConvergence(override);
  let spend = { depth, fanout, runCount };
  let breaches = [];
  for (let dimension of ['depth', 'fanout', 'runCount']) {
    let limit = limits[dimension];
    let spent = Number(spend[dimension]);
    if (!Number.isFinite(spent)) spent = 0;
    if (spent >= limit) breaches.push({ dimension, limit, spent });
  }
  return { ok: breaches.length === 0, limits, breaches };
}

// Cheap idea-realization rollup keyed on rootCardId. Counts the root plus every descendant sharing
// `metadata.rootCardId` (root-as-self fallback when a card's rootCardId is unstamped), bucketed by
// terminal status: `done` = resting in a success-close column, `rejected` = in the reject-close
// terminal, `blocked` = lifecycle 'blocked', `active` = everything else (still in flight). Terminal-
// column classification is passed in (`terminalActions`: a Map/object columnId → { action, closeKind }
// derived from board.columns by the caller), so this helper stays Node-safe and board-agnostic — it
// never hardcodes a column id. Surfaced into the orchestrator's re-engagement prompt and the board
// projection as the evidence for a realized-vs-redecompose call.
export function summarizeRealizationByRoot(cards, rootCardId, { terminalActions } = {}) {
  let root = textOrNull(rootCardId);
  let list = Array.isArray(cards) ? cards : [];
  let actionOf = (columnId) => {
    if (!columnId) return null;
    if (terminalActions instanceof Map) return terminalActions.get(columnId) ?? null;
    return objectOrEmpty(terminalActions)[columnId] ?? null;
  };
  let summary = { root, total: 0, done: 0, rejected: 0, active: 0, blocked: 0 };
  for (let card of list) {
    let source = objectOrEmpty(card);
    let id = textOrNull(source.id);
    if (!id) continue;
    let cardRoot = textOrNull(objectOrEmpty(source.metadata).rootCardId) ?? id;
    if (cardRoot !== root) continue;
    summary.total += 1;
    let action = actionOf(textOrNull(source.columnId));
    let isClose = action?.action === 'close';
    if (isClose && textOrNull(action.closeKind) === 'rejected') summary.rejected += 1;
    else if (isClose) summary.done += 1;
    else if (normalizeWorkflowLifecycle(source.lifecycle) === 'blocked') summary.blocked += 1;
    else summary.active += 1;
  }
  return summary;
}

// The global autonomy "volume slider": an integer 1..5 (clamped) or the literal 'manual'. Absent or
// unrecognized input falls back to full autonomy (5), matching the default board.
function normalizeAutonomyLevel(value, fallback = 5) {
  if (textOrNull(value) === 'manual') return 'manual';
  let level = Number(value);
  if (!Number.isFinite(level)) return fallback;
  return Math.min(5, Math.max(1, Math.floor(level)));
}

export function normalizeWorkflowBoardAutomation(input = {}) {
  let automation = objectOrEmpty(input);
  let fallbackAgents = textArray(
    automation.fallbackAgents ?? automation.fallback_agents ?? automation.agents,
  );
  let daemonFloorSignWaiver = normalizeDaemonFloorSignWaiver(
    automation.daemonFloorSignWaiver ?? automation.daemon_floor_sign_waiver,
  );
  let budget = normalizeWorkflowBoardBudget(automation.budget ?? automation.costBudget ?? automation.cost_budget);
  let rootConvergence = boardRootConvergence(
    automation.rootConvergence ?? automation.root_convergence,
  );
  let checklistLoop = normalizeChecklistLoop(automation.checklistLoop);
  let globalParallelLimit = positiveIntegerOrUndefined(
    automation.globalParallelLimit ?? automation.global_parallel_limit,
  );
  let leaseTtlMs = positiveIntegerOrUndefined(
    automation.leaseTtlMs ?? automation.lease_ttl_ms,
  );
  let orchestratorReturnCap = positiveIntegerOrUndefined(
    automation.orchestratorReturnCap ?? automation.orchestrator_return_cap,
  );
  return {
    pickup: normalizeKnownValue(
      automation.pickup ?? automation.pickupMode ?? automation.pickup_mode,
      WORKFLOW_BOARD_PICKUP_MODES,
      DEFAULT_WORKFLOW_BOARD_AUTOMATION.pickup,
    ),
    recovery: normalizeKnownValue(
      automation.recovery ?? automation.recoveryMode ?? automation.recovery_mode,
      WORKFLOW_BOARD_RECOVERY_MODES,
      DEFAULT_WORKFLOW_BOARD_AUTOMATION.recovery,
    ),
    returnWake: normalizeKnownValue(
      automation.returnWake ?? automation.return_wake,
      WORKFLOW_BOARD_RETURN_WAKE_MODES,
      DEFAULT_WORKFLOW_BOARD_AUTOMATION.returnWake,
    ),
    stopPolicy: normalizeKnownValue(
      automation.stopPolicy ?? automation.stop_policy,
      WORKFLOW_BOARD_STOP_POLICIES,
      DEFAULT_WORKFLOW_BOARD_AUTOMATION.stopPolicy,
    ),
    publishMode: normalizeKnownValue(
      automation.publishMode ?? automation.publish_mode,
      WORKFLOW_BOARD_PUBLISH_MODES,
      DEFAULT_WORKFLOW_BOARD_AUTOMATION.publishMode,
    ),
    autonomyLevel: normalizeAutonomyLevel(
      automation.autonomyLevel ?? automation.autonomy_level,
      DEFAULT_WORKFLOW_BOARD_AUTOMATION.autonomyLevel,
    ),
    defaultApprovalMode: textOrNull(automation.defaultApprovalMode ?? automation.default_approval_mode)
      ?? DEFAULT_WORKFLOW_BOARD_AUTOMATION.defaultApprovalMode,
    orchestratorReturnCap: orchestratorReturnCap ?? DEFAULT_WORKFLOW_BOARD_AUTOMATION.orchestratorReturnCap,
    fallbackAgents: fallbackAgents.length
      ? fallbackAgents
      : [...DEFAULT_WORKFLOW_BOARD_AUTOMATION.fallbackAgents],
    decompositionClosesParent: (automation.decompositionClosesParent ?? automation.decomposition_closes_parent) === undefined
      ? DEFAULT_WORKFLOW_BOARD_AUTOMATION.decompositionClosesParent
      : Boolean(automation.decompositionClosesParent ?? automation.decomposition_closes_parent),
    worktreeIsolation: (automation.worktreeIsolation ?? automation.worktree_isolation) === undefined
      ? DEFAULT_WORKFLOW_BOARD_AUTOMATION.worktreeIsolation
      : Boolean(automation.worktreeIsolation ?? automation.worktree_isolation),
    // The board's own per-root convergence limits, independent of the optional `budget`. The cap itself is always on.
    ...(rootConvergence ? { rootConvergence } : {}),
    // Opt-in cap on the runs of the board; absent, Agent Pool's host and provider admission decides.
    ...(globalParallelLimit ? { globalParallelLimit } : {}),
    ...(leaseTtlMs ? { leaseTtlMs } : {}),
    ...(daemonFloorSignWaiver ? { daemonFloorSignWaiver } : {}),
    ...(budget ? { budget } : {}),
    ...(checklistLoop ? { checklistLoop } : {}),
  };
}

export function normalizeRecoveryFlags(flags = []) {
  return textArray(flags).filter(flag => RECOVERY_FLAGS.includes(flag));
}

export function normalizeWorkflowEntityRefs(input = {}) {
  return {
    goalId: textOrNull(input.goalId ?? input.goal_id),
    chatId: textOrNull(input.chatId ?? input.chat_id),
    taskIds: textArray(input.taskIds ?? input.task_ids),
    files: textArray(input.files ?? input.filePaths ?? input.file_paths),
  };
}

// A column's explicit human-entry marker: does the board feed new human/intake work into this column?
// Default false — a board names its entry columns explicitly (the default board marks `ideas`).
export function normalizeColumnEntryPoint(value) {
  return Boolean(value);
}

/**
 * Apply a numeric autonomy level's preset to a board in place-ish (returns a new board object). For a
 * numeric level it writes the preset publishMode, sets each column's automation.autoAdvance, and (where
 * the preset names a mode) automation.mode, keyed by column action; it also stamps board.automation
 * .autonomyLevel. 'manual' only stamps autonomyLevel='manual' and leaves the columns untouched (custom).
 * Pure transform — the caller persists the result.
 */
export function applyAutonomyLevel(board = {}, level) {
  let normalized = normalizeAutonomyLevel(level, 5);
  let preset = autonomyPreset(normalized);
  if (!preset) {
    return {
      ...board,
      automation: { ...objectOrEmpty(board.automation), autonomyLevel: 'manual' },
    };
  }
  let columns = (Array.isArray(board.columns) ? board.columns : []).map((column) => {
    let action = textOrNull(column?.automation?.action);
    let setting = action ? preset.columns[action] : null;
    if (!setting) return column;
    return {
      ...column,
      automation: {
        ...objectOrEmpty(column.automation),
        autoAdvance: setting.autoAdvance,
        ...(setting.mode ? { mode: setting.mode } : {}),
      },
    };
  });
  return {
    ...board,
    automation: {
      ...objectOrEmpty(board.automation),
      publishMode: preset.publishMode,
      autonomyLevel: normalized,
    },
    columns,
  };
}

// An AUTONOMOUS board must be able to re-engage its own escalations: the escalation driver is the
// only owner of audit-fail rework and typed blocks, and it is gated on `recovery`. Absent an
// explicit choice, an autonomous board therefore defaults `recovery` to 'auto' — otherwise the
// factory board freezes every escalated card while the stale sweep exempts it (escalation carried).
// An explicit value always wins, so a semi-autonomous board (self-driving pipeline, human-owned
// recovery) stays expressible. Every other mode keeps the human-owned 'manual' default.
function automationDefaultsForMode(mode, automation) {
  let source = objectOrEmpty(automation);
  let explicitRecovery = source.recovery ?? source.recoveryMode ?? source.recovery_mode;
  if (mode !== 'autonomous' || explicitRecovery !== undefined) return source;
  return { ...source, recovery: 'auto' };
}

export function createDefaultWorkflowBoard(opts = {}) {
  let now = opts.now ?? Date.now();
  let id = textOrNull(opts.id) ?? DEFAULT_WORKFLOW_BOARD_ID;
  let mode = normalizeWorkflowBoardMode(opts.mode, 'autonomous');
  let board = {
    schema: WORKFLOW_BOARD_SCHEMA,
    id,
    title: textOrNull(opts.title) ?? 'Agent Workflow',
    mode,
    automation: normalizeWorkflowBoardAutomation(automationDefaultsForMode(mode, opts.automation)),
    columns: DEFAULT_WORKFLOW_COLUMNS.map(column => ({
      ...column,
      entryPoint: normalizeColumnEntryPoint(column.entryPoint),
      automation: normalizeWorkflowAutomation(column.automation),
    })),
    transitions: DEFAULT_WORKFLOW_TRANSITIONS.map((transition) => ({
      ...transition,
      gates: textArray(transition.gates ?? transition.gate),
    })),
    version: positiveVersion(opts.version),
    createdAt: opts.createdAt ?? now,
    updatedAt: opts.updatedAt ?? now,
  };
  // The default board ships at FULL autonomy: the L5 preset (every stage auto-advances, board
  // self-merges via publishMode 'after_audit'). An explicit opts.mode/automation still wins above.
  return applyAutonomyLevel(board, board.automation.autonomyLevel);
}

/**
 * Build a board object from an explicit column/transition spec — the multi-board generalization of
 * `createDefaultWorkflowBoard`. Pure: it shapes and normalizes the board but does NOT validate the
 * graph or persist it (the service runs `validateWorkflowTransitionGraph` and commits). A spec that
 * omits its own `columns`/`transitions` falls back to the default 7-column graph under the requested
 * id, so an id-only spec still yields an operable, named board rather than an empty (invalid) one.
 */
export function createWorkflowBoard(spec = {}) {
  let now = spec.now ?? Date.now();
  let id = textOrNull(spec.id);
  if (!id) throw new Error('createWorkflowBoard requires a board id.');
  let columns = Array.isArray(spec.columns) ? spec.columns : null;
  let transitions = Array.isArray(spec.transitions) ? spec.transitions : null;
  if (!columns || !transitions) {
    return createDefaultWorkflowBoard({
      id,
      now,
      title: spec.title,
      mode: spec.mode,
      automation: spec.automation,
      version: spec.version,
      createdAt: spec.createdAt,
      updatedAt: spec.updatedAt,
    });
  }
  let mode = normalizeWorkflowBoardMode(spec.mode, 'armed');
  return {
    schema: WORKFLOW_BOARD_SCHEMA,
    id,
    title: textOrNull(spec.title) ?? id,
    mode,
    automation: normalizeWorkflowBoardAutomation(automationDefaultsForMode(mode, spec.automation)),
    columns: columns.map((column) => {
      let columnId = textOrNull(column?.id);
      if (!columnId) throw new Error('createWorkflowBoard column requires an id.');
      return {
        id: columnId,
        title: textOrNull(column.title) ?? columnId,
        entryPoint: normalizeColumnEntryPoint(column.entryPoint ?? column.entry_point),
        automation: normalizeWorkflowAutomation(objectOrEmpty(column.automation)),
      };
    }),
    transitions: transitions.map((transition) => {
      let from = textOrNull(transition?.from);
      let to = textOrNull(transition?.to);
      if (!from || !to) throw new Error('createWorkflowBoard transition requires from and to.');
      return { from, to, gates: textArray(transition.gates ?? transition.gate) };
    }),
    version: positiveVersion(spec.version),
    createdAt: spec.createdAt ?? now,
    updatedAt: spec.updatedAt ?? now,
  };
}

export function normalizeWorkflowChecksInput(input = {}, opts = {}) {
  let now = opts.now ?? Date.now();
  let cardId = textOrNull(opts.cardId ?? input.cardId ?? input.card_id);
  if (!cardId) throw new Error('Workflow checks require cardId.');
  let checks = input.checks && typeof input.checks === 'object' ? input.checks : input;
  return {
    schema: WORKFLOW_CHECKS_SCHEMA,
    cardId,
    checks: { ...checks },
    updatedAt: opts.updatedAt ?? input.updatedAt ?? now,
    updatedBy: textOrNull(opts.actor ?? input.updatedBy ?? input.updated_by) ?? 'system',
  };
}

export function normalizeWorkflowCardInput(input = {}, opts = {}) {
  input = { ...input };
  let now = opts.now ?? Date.now();
  let id = textOrNull(opts.id ?? input.id);
  if (!id) throw new Error('Workflow card requires id.');
  if (!isRecordId(id)) throw new Error(`Workflow card id "${id}" is invalid: it must name one card, without a slash.`);
  let title = textOrNull(input.title);
  if (!title) throw new Error('Workflow card requires title.');
  // Board-agnostic: the normalizer accepts any non-empty columnId (default `ideas`). It cannot know a
  // board's column set, so a custom column added via define_column is honored here; the service
  // validates `columnId ∈ board.columns` at the card-creation chokepoint (createOrUpdateCard / the
  // decompose child path), which is where the board is in scope.
  let columnId = textOrNull(input.columnId ?? input.column_id) ?? 'ideas';
  // Occupancy aging clock (Axis C): stamp the instant a card ENTERS a column so the stale/aging
  // escalation has a per-card start time, independent of the dependency-block clock. The stamp is
  // keyed to the column it refers to (`enteredColumn`): a column change — or a card that has no prior
  // stamp — restamps to `now`; a same-column edit preserves it, so a metadata-only write never resets
  // the clock. Every card write funnels through this normalizer spreading the prior card, so this is
  // the single source of truth for the stamp.
  let metadata = objectOrEmpty(input.metadata);
  let priorEnteredAt = Number(metadata.enteredColumnAt ?? metadata.entered_column_at);
  if (metadata.enteredColumn !== columnId || !Number.isFinite(priorEnteredAt)) {
    metadata = { ...metadata, enteredColumn: columnId, enteredColumnAt: now };
  }
  return {
    schema: WORKFLOW_CARD_SCHEMA,
    id,
    boardId: textOrNull(input.boardId ?? input.board_id) ?? DEFAULT_WORKFLOW_BOARD_ID,
    columnId,
    title,
    kind: textOrNull(input.kind) ?? 'work-item',
    priority: textOrNull(input.priority),
    body: textOrNull(input.body ?? input.description ?? input.summary),
    parentCardId: textOrNull(input.parentCardId ?? input.parent_card_id),
    projectId: textOrNull(input.projectId ?? input.project_id),
    domain: textOrNull(input.domain),
    cwd: textOrNull(input.cwd ?? input.workingDirectory ?? input.working_directory ?? input.metadata?.cwd),
    owner: textOrNull(input.owner),
    assignedAgent: textOrNull(input.assignedAgent ?? input.assigned_agent ?? input.agent ?? input.agentSlug ?? input.agent_slug),
    resourceGroup: textOrNull(input.resourceGroup) ?? textOrNull(input.resource_group),
    provider: textOrNull(input.provider),
    model: textOrNull(input.model),
    complexity: WORKFLOW_COMPLEXITY_LEVELS.includes(textOrNull(input.complexity)) ? textOrNull(input.complexity) : null,
    modelAuthorization: normalizeModelAuthorization(input.modelAuthorization ?? input.model_authorization),
    approvalMode: textOrNull(input.approvalMode) ?? textOrNull(input.approval_mode),
    acceptanceCriteria: textArray(input.acceptanceCriteria ?? input.acceptance_criteria),
    context: textArray(input.context),
    routingHints: textArray(input.routingHints ?? input.routing_hints),
    blockers: textArray(input.blockers),
    files: textArray(
      input.files
        ?? input.filePaths
        ?? input.file_paths
        ?? input.entityRefs?.files
        ?? input.entity_refs?.files
        ?? input.metadata?.files,
    ),
    automation: normalizeWorkflowAutomation(input.automation),
    entityRefs: normalizeWorkflowEntityRefs(input.entityRefs ?? input.entity_refs ?? {}),
    metadata,
    lifecycle: normalizeWorkflowLifecycle(input.lifecycle),
    dependsOn: normalizeWorkflowDependsOn(input.dependsOn ?? input.depends_on),
    recoveryFlags: normalizeRecoveryFlags(input.recoveryFlags ?? input.recovery_flags),
    version: positiveVersion(input.version ?? opts.version),
    createdAt: input.createdAt ?? input.created_at ?? opts.createdAt ?? now,
    updatedAt: opts.updatedAt ?? input.updatedAt ?? input.updated_at ?? now,
    createdBy: textOrNull(input.createdBy ?? input.created_by ?? opts.actor) ?? 'system',
    updatedBy: textOrNull(opts.actor ?? input.updatedBy ?? input.updated_by) ?? 'system',
  };
}

export function normalizeWorkflowTransitionRequest(input = {}) {
  let cardId = textOrNull(input.cardId ?? input.card_id);
  if (!cardId) throw new Error('Workflow transition requires cardId.');
  let toColumnId = textOrNull(input.toColumnId ?? input.to_column_id);
  if (!toColumnId) throw new Error('Workflow transition requires toColumnId.');
  let expectedVersion = input.expectedVersion ?? input.expected_version;
  let version = expectedVersion === undefined || expectedVersion === null
    ? null
    : positiveVersion(expectedVersion, 0);
  return {
    boardId: textOrNull(input.boardId ?? input.board_id) ?? DEFAULT_WORKFLOW_BOARD_ID,
    cardId,
    fromColumnId: textOrNull(input.fromColumnId ?? input.from_column_id),
    toColumnId,
    actor: textOrNull(input.actor) ?? 'system',
    mode: normalizeKnownValue(input.mode, WORKFLOW_TRANSITION_MODES, 'manual'),
    reason: textOrNull(input.reason),
    force: Boolean(input.force ?? input.finalize),
    entityRefs: normalizeWorkflowEntityRefs(input.entityRefs ?? input.entity_refs ?? {}),
    expectedVersion: version,
  };
}

export function normalizeWorkflowTransitionEvent(input = {}, opts = {}) {
  let now = opts.now ?? Date.now();
  let id = textOrNull(opts.id ?? input.id);
  if (!id) throw new Error('Workflow transition event requires id.');
  let status = normalizeKnownValue(input.status, WORKFLOW_TRANSITION_STATUSES, 'blocked');
  return {
    schema: WORKFLOW_TRANSITION_SCHEMA,
    id,
    eventType: textOrNull(input.eventType ?? input.event_type ?? input.type) ?? 'transition',
    boardId: textOrNull(input.boardId ?? input.board_id) ?? DEFAULT_WORKFLOW_BOARD_ID,
    cardId: textOrNull(input.cardId ?? input.card_id),
    fromColumnId: textOrNull(input.fromColumnId ?? input.from_column_id),
    toColumnId: textOrNull(input.toColumnId ?? input.to_column_id),
    actor: textOrNull(input.actor) ?? 'system',
    mode: normalizeKnownValue(input.mode, WORKFLOW_TRANSITION_MODES, 'manual'),
    reason: textOrNull(input.reason),
    entityRefs: normalizeWorkflowEntityRefs(input.entityRefs ?? input.entity_refs ?? {}),
    expectedVersion: input.expectedVersion ?? input.expected_version ?? null,
    cardVersion: input.cardVersion ?? input.card_version ?? null,
    status,
    gateResult: input.gateResult ?? input.gate_result ?? { ok: status === 'accepted', checks: [], failures: [] },
    sideEffects: Array.isArray(input.sideEffects) ? input.sideEffects : [],
    approvalRequired: Boolean(input.approvalRequired ?? input.approval_required),
    rollbackColumnId: textOrNull(input.rollbackColumnId ?? input.rollback_column_id),
    createdAt: input.createdAt ?? input.created_at ?? now,
  };
}

const RECOVERY_RECORD_PREFIX = 'recovery-';

/**
 * The id of a card's recovery record: the bookkeeping the recovery reconcile keeps per card. It lists every
 * task of the card, so it is not a run of its own and carries no usage.
 * @param {string} cardSlug
 * @returns {string}
 */
export function recoveryRecordId(cardSlug) {
  return `${RECOVERY_RECORD_PREFIX}${cardSlug}`;
}

/**
 * @param {object|null|undefined} run
 * @returns {boolean}
 */
export function isRecoveryRecord(run) {
  return String(run?.id ?? '').startsWith(RECOVERY_RECORD_PREFIX);
}

// Agent Pool takes a later reset for an unknown one.
const LONGEST_PROVIDER_LIMIT_MS = 8 * 24 * 60 * 60 * 1000;

export function normalizeWorkflowRunInput(input = {}, opts = {}) {
  let now = opts.now ?? Date.now();
  let id = textOrNull(opts.id ?? input.id);
  if (!id) throw new Error('Workflow run requires id.');
  let cardId = textOrNull(input.cardId ?? input.card_id);
  if (!cardId) throw new Error('Workflow run requires cardId.');
  return {
    schema: WORKFLOW_RUN_SCHEMA,
    id,
    boardId: textOrNull(input.boardId ?? input.board_id) ?? DEFAULT_WORKFLOW_BOARD_ID,
    cardId,
    // The place of its card, stored when the card is deleted: the run and the card's progress still count there.
    deletedCard: input.deletedCard ? {
      rootCardId: textOrNull(input.deletedCard.rootCardId),
      above: textArray(input.deletedCard.above),
      deletedAt: nonNegativeNumberOrNull(input.deletedCard.deletedAt),
      doneAt: nonNegativeNumberOrNull(input.deletedCard.doneAt),
      ownerInputAt: nonNegativeNumberOrNull(input.deletedCard.ownerInputAt),
    } : null,
    /** @type {string|null} Admission identity supplied when the run was dispatched. */
    admissionId: textOrNull(input.admissionId ?? input.admission_id),
    transitionId: textOrNull(input.transitionId ?? input.transition_id),
    ...(Array.isArray(input.runtimeResultIds) ? { runtimeResultIds: textArray(input.runtimeResultIds) } : {}),
    launch: input.launch ? {
      trigger: textOrNull(input.launch.trigger),
      actor: textOrNull(input.launch.actor),
      runId: textOrNull(input.launch.runId),
      ...(input.launch.wakeActor ? { wakeActor: textOrNull(input.launch.wakeActor) } : {}),
      ...(input.launch.runIds?.length ? { runIds: textArray(input.launch.runIds) } : {}),
      ...(input.launch.eventIds?.length ? { eventIds: textArray(input.launch.eventIds) } : {}),
    } : null,
    leaseOwner: textOrNull(input.leaseOwner ?? input.lease_owner),
    dispatchPrincipal: textOrNull(input.dispatchPrincipal),
    taskIds: textArray(input.taskIds ?? input.task_ids),
    status: textOrNull(input.status) ?? 'running',
    startedAt: input.startedAt ?? input.started_at ?? now,
    updatedAt: opts.updatedAt ?? input.updatedAt ?? input.updated_at ?? now,
    completedAt: input.completedAt ?? input.completed_at ?? null,
    // Why the run failed or did not start; null for any other run.
    error: textOrNull(input.error)?.slice(0, 400) ?? null,
    // Why the liveness watchdog ended the run: `exited` (worker process gone) or `quiet` (silent past the limit).
    lostReason: textOrNull(input.lostReason ?? input.lost_reason),
    // The named wait of a run whose worker process still runs after the delegate soft timeout (workflow-run-liveness.js).
    liveWorkerWait: input.liveWorkerWait && typeof input.liveWorkerWait === 'object'
      ? {
        ...input.liveWorkerWait,
      }
      : null,
    tokens: nonNegativeIntOrNull(input.tokens ?? input.token_total ?? input.totalTokens),
    usage: normalizeWorkflowUsage(input.usage),
    // API-equivalent cost in USD the CLI reported for the run; null when it reported none (unknown, not 0).
    cost: nonNegativeNumberOrNull(input.cost),
    routing: normalizeWorkflowRouting(input.routing),
    chatId: textOrNull(input.chatId ?? input.chat_id),
    // The project orchestrator session this run is a turn of (project-orchestrators.js), else null.
    projectOrchestrator: textOrNull(input.projectOrchestrator ?? input.project_orchestrator),
    // The task input revision the run was started for (card.metadata.tracker.revision); a result for an
    // older revision is fenced at settle instead of advancing the card.
    inputRevision: nonNegativeIntOrNull(input.inputRevision ?? input.input_revision),
    // The outcomes of child cards an orchestrator turn could read when it started (child-outcomes.js); null when unknown.
    childOutcomes: Array.isArray(input.childOutcomes) ? textArray(input.childOutcomes) : null,
    // The acceptance criteria the run started against; a rework reports the ones that changed since.
    acceptanceCriteria: textArray(input.acceptanceCriteria ?? input.acceptance_criteria),
    // How the run's context was prepared (team-memory/run-preparation.js): role, Team Memory revisions,
    // mandatory and selected skills, access check and preparation cost.
    preparation: normalizeRunPreparation(input.preparation),
    // The Project Graph technical context step of the run (project-graph/technical-findings.js summary):
    // phase, revision, commands and findings counts, or null when the stage has none.
    technicalContext: input.technicalContext && typeof input.technicalContext === 'object' ? { ...input.technicalContext } : null,
    verification: input.verification && typeof input.verification === 'object'
      ? { ...input.verification } : null,
    auditRevision: input.auditRevision && typeof input.auditRevision === 'object'
      ? { ...input.auditRevision } : null,
    // A read-only stage run's checkout check (workflow-read-only-check.js): the pinned working revision,
    // the revision when it ended and whether it changed; null for other runs.
    readOnlyCheck: normalizeReadOnlyCheck(input.readOnlyCheck),
    // The folders handed over to the run with their fingerprints at its start, and those that changed until its end.
    folderCheck: normalizeFolderCheck(input.folderCheck),
    // The stage agent and its source (orchestrator, assigned, specialty or fallback) with the reason it was chosen.
    roleRouting: input.roleRouting && typeof input.roleRouting === 'object' ? { ...input.roleRouting } : null,
    // The chat that carried the run's session at delegation (chatId is backfilled later from the runtime task).
    sessionChatId: textOrNull(input.sessionChatId ?? input.session_chat_id),
    // The working directory the run executed in, and whether a rework resumed the previous executor session.
    workingDir: textOrNull(input.workingDir ?? input.working_dir),
    sessionContinuity: input.sessionContinuity && typeof input.sessionContinuity === 'object' ? { ...input.sessionContinuity } : null,
    // How the checklist loop started this executor run and what it decided at its end; null without the loop.
    checklistRound: normalizeChecklistRound(input.checklistRound),
    // Fingerprints of the guidance dispatched to this executor session, or null for older runs.
    guidanceFingerprints: normalizeGuidanceFingerprints(input.guidanceFingerprints),
    stageProtocol: ['tool', 'directive'].includes(input.stageProtocol) ? input.stageProtocol : null,
    stageScopeRevision: textOrNull(input.stageScopeRevision),
    requestedSessionId: textOrNull(input.requestedSessionId),
    readOnly: input.readOnly === true,
    approvalMode: textOrNull(input.approvalMode),
    routedStage: textOrNull(input.routedStage),
    deliveryUnknown: input.deliveryUnknown === true,
    diagnostic: input.diagnostic === true,
    recoveryFor: textOrNull(input.recoveryFor),
    recoveryDecision: textOrNull(input.recoveryDecision),
    stageIntent: input.stageIntent && typeof input.stageIntent === 'object' ? { ...input.stageIntent } : null,
    // The models the run used against its route (Agent Pool's observed-model check): requested and
    // actual models, deviations, unauthorized models and the action taken; null before it reports.
    routeCheck: normalizeRunRouteCheck(input.routeCheck),
    // The reasoning effort the run asked for against the one its runner reported; the effective value is
    // null where the runner cannot report it (never the requested value).
    effortCheck: normalizeRunEffortCheck(input.effortCheck),
    // An owner pause of the running stage: when the suspension was asked for and when the run reached
    // its safe checkpoint (the session to resume); null for a run that was never paused while live.
    suspension: normalizeRunSuspension(input.suspension),
    // A stop or cancel whose end Agent Pool did not confirm: the run is not stopped, the request is kept; null otherwise.
    stopRequest: normalizeRunStopRequest(input.stopRequest),
    criticalReason: textOrNull(input.criticalReason),
    // Nothing was started, because the packed conversation of the run's chat could not be unpacked.
    unpackFailed: input.unpackFailed === true,
    // The worker processes of the run's tasks, remembered when they were first seen: a silent run is proven
    // ended by these records even after its task record is gone.
    workerProcesses: normalizeStopProcesses(input.workerProcesses),
    // The run limit stop Agent Pool recorded on the run's task, kept after the task is purged; null when none.
    stopped: normalizeRunStop(input.stopped),
    // The session a resumed run answered in instead of the ordered one (Agent Pool's report, checked when it is recorded).
    sessionChange: input.sessionChange && typeof input.sessionChange === 'object' ? { ...input.sessionChange } : null,
    // The provider limit that ended a run whose card the board restarts by itself: a wait, not a failure.
    providerLimit: normalizeProviderLimit(input.providerLimit, input.completedAt ?? now),
  };
}

/**
 * @param {unknown} value
 * @returns {{plan: string|null, humanReply: string|null, handoff?: string|null}|null}
 */
function normalizeGuidanceFingerprints(value) {
  if (!value || typeof value !== 'object') return null;
  let fields = /** @type {{plan?: unknown, humanReply?: unknown, handoff?: unknown}} */ (value);
  let valid = item => item === null || (typeof item === 'string' && /^[a-f0-9]{64}$/.test(item));
  if (![fields.plan, fields.humanReply].every(valid)) return null;
  if (fields.handoff !== undefined && !valid(fields.handoff)) return null;
  return {
    plan: /** @type {string|null} */ (fields.plan),
    humanReply: /** @type {string|null} */ (fields.humanReply),
    ...(fields.handoff !== undefined ? { handoff: /** @type {string|null} */ (fields.handoff) } : {}),
  };
}

/**
 * A provider's reported limit, or null when its reset is not a plausible time.
 * @param {{ until?: any }|null|undefined} limit
 * @param {number} endedAt when the run ended
 * @returns {{ until: number }|null}
 */
export function normalizeProviderLimit(limit, endedAt) {
  let until = limit?.until;
  return Number.isFinite(until) && until - endedAt < LONGEST_PROVIDER_LIMIT_MS ? { until } : null;
}

function normalizeRunStop(value) {
  let stop = /** @type {{ reason?: unknown, limitSeconds?: unknown, limitSteps?: unknown, elapsedSeconds?: unknown } | null} */ (value);
  if (!stop || typeof stop !== 'object' || !textOrNull(stop.reason)) return null;
  return {
    reason: textOrNull(stop.reason),
    limitSeconds: Number(stop.limitSeconds) || null,
    ...(Number(stop.limitSteps) ? { limitSteps: Number(stop.limitSteps) } : {}),
    elapsedSeconds: Number(stop.elapsedSeconds) || null,
  };
}

function normalizeRunRouteCheck(value) {
  if (!value || typeof value !== 'object' || !(value.checked || textOrNull(value.requested))) return null;
  return {
    requested: textOrNull(value.requested ?? value.expected),
    actual: textArray(value.actual ?? value.models),
    deviations: textArray(value.deviations),
    unauthorized: textArray(value.unauthorized),
    action: textOrNull(value.action),
  };
}

function normalizeRunEffortCheck(value) {
  if (!value || typeof value !== 'object') return null;
  let requested = textOrNull(value.requested);
  let effective = textOrNull(value.effective);
  if (!requested && !effective) return null;
  return {
    requested,
    effective,
    mismatch: Boolean(requested && effective && requested !== effective),
  };
}

function normalizeRunSuspension(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    reason: textOrNull(value.reason),
    ...(textOrNull(value.drainId) ? { drainId: textOrNull(value.drainId) } : {}),
    requestedAt: value.requestedAt ?? null,
    taskIds: textArray(value.taskIds),
    reachedAt: value.reachedAt ?? null,
    ...(value.pendingRequest === true ? { pendingRequest: true } : {}),
    ...(Number.isInteger(value.supersededByRevision)
      ? { supersededByRevision: value.supersededByRevision } : {}),
    ...(value.settledAt ? { settledAt: value.settledAt } : {}),
    ...(value.byPerson === true ? { byPerson: true } : {}),
    ...(value.resumedAt ? { resumedAt: value.resumedAt } : {}),
    ...(value.lostInPause === true ? { lostInPause: true } : {}),
    sessionId: textOrNull(value.sessionId),
  };
}

function normalizeRunStopRequest(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    action: textOrNull(value.action),
    at: value.at ?? null,
    state: textOrNull(value.state) ?? 'unconfirmed',
    taskIds: textArray(value.taskIds),
    error: textOrNull(value.error)?.slice(0, 400) ?? null,
    processes: normalizeStopProcesses(value.processes),
    calls: Number.isInteger(value.calls) && value.calls >= 0 ? value.calls : 0,
    lastCallAt: value.lastCallAt ?? null,
    // When the hold became due for a person, stamped once so that later passes do not move it.
    personDueAt: Number.isFinite(value.personDueAt) ? value.personDueAt : null,
    // A person's answer to the open stop question while no process was recorded: the hold counts as ended only
    // while that stays true, and the answer records who gave it.
    released: normalizeStopRelease(value.released),
  };
}

function normalizeStopRelease(value) {
  if (!value || typeof value !== 'object') return null;
  return { at: value.at ?? null, by: textOrNull(value.by) };
}

function normalizeStopProcesses(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter(item => Number.isInteger(item?.pid) && item.pid > 0)
    .map(item => ({
      pid: item.pid,
      startedAt: item.startedAt ?? null,
      name: textOrNull(item.name),
      state: ['ended', 'alive', 'unknown'].includes(item.state) ? item.state : 'unknown',
    }));
}

function normalizeReadOnlyCheck(value) {
  if (!value || typeof value !== 'object' || !textOrNull(value.before)) return null;
  return {
    cwd: textOrNull(value.cwd),
    before: textOrNull(value.before),
    after: textOrNull(value.after),
    changed: typeof value.changed === 'boolean' ? value.changed : null,
    ...(Array.isArray(value.files) ? { files: textArray(value.files) } : {}),
    ...(textOrNull(value.content) ? { content: textOrNull(value.content) } : {}),
    ...(value.stagingOnly === true ? { stagingOnly: true } : {}),
  };
}

function normalizeFolderCheck(value) {
  if (!Array.isArray(value?.folders) || !value.folders.length) return null;
  return {
    folders: value.folders.map(folder => ({
      path: textOrNull(folder?.path),
      before: textOrNull(folder?.before),
      complete: folder?.complete === true,
    })),
    changed: Array.isArray(value.changed) ? textArray(value.changed) : null,
    unchecked: textArray(value.unchecked),
  };
}

function normalizeRunPreparation(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    at: value.at ?? null,
    contextRevision: textOrNull(value.contextRevision),
    triggers: textArray(value.triggers),
    source: textOrNull(value.source),
    role: textOrNull(value.role),
    stage: textOrNull(value.stage),
    revisions: value.revisions && typeof value.revisions === 'object' ? {
      ...value.revisions,
    } : {},
    skills: {
      mandatory: textArray(value.skills?.mandatory),
      selected: textArray(value.skills?.selected),
      optional: textArray(value.skills?.optional),
      delivered: textArray(value.skills?.delivered),
      linked: textArray(value.skills?.linked),
      resolvedBy: textOrNull(value.skills?.resolvedBy),
      reasons: Array.isArray(value.skills?.reasons) ? value.skills.reasons
        .map(item => ({
          name: textOrNull(item?.name),
          source: textOrNull(item?.source),
          reason: textOrNull(item?.reason),
        }))
        .filter(item => item.name) : [],
      emptyReason: textOrNull(value.skills?.emptyReason),
    },
    teamInstructions: textArray(value.teamInstructions),
    access: value.access && typeof value.access === 'object' ? value.access : null,
    // The summary of the task's resolved access scope (google-workspace/task-scope.js).
    scope: value.scope && typeof value.scope === 'object' ? {
      ...value.scope,
    } : null,
    refusal: value.refusal && typeof value.refusal === 'object' ? value.refusal : null,
    cost: value.cost && typeof value.cost === 'object' ? {
      ...value.cost,
    } : null,
  };
}

export function normalizeWorkflowLeaseInput(input = {}, opts = {}) {
  let now = opts.now ?? Date.now();
  let cardId = textOrNull(input.cardId ?? input.card_id ?? opts.cardId);
  if (!cardId) throw new Error('Workflow lease requires cardId.');
  return {
    schema: WORKFLOW_LEASE_SCHEMA,
    cardId,
    runId: textOrNull(input.runId ?? input.run_id),
    leaseOwner: textOrNull(input.leaseOwner ?? input.lease_owner),
    leaseExpiresAt: input.leaseExpiresAt ?? input.lease_expires_at ?? null,
    updatedAt: opts.updatedAt ?? input.updatedAt ?? input.updated_at ?? now,
  };
}

export function getWorkflowTransition(board, fromColumnId, toColumnId) {
  let transitions = Array.isArray(board?.transitions) ? board.transitions : [];
  return transitions.find(item => item.from === fromColumnId && item.to === toColumnId) ?? null;
}

export function evaluateWorkflowTransitionGates({ board, card, checks = {}, request }) {
  let failures = [];
  let transition = getWorkflowTransition(board, card.columnId, request.toColumnId);
  if (!transition) {
    failures.push({
      gate: 'transition_allowed',
      reason: `Transition ${card.columnId} -> ${request.toColumnId} is not allowed.`,
    });
    return { ok: false, checks: [], failures };
  }

  let gateIds = textArray(transition.gates ?? transition.gate);
  let results = [];
  for (let gate of gateIds) {
    let check = getWorkflowGate(gate);
    if (!check) {
      failures.push({ gate, reason: `Unknown transition gate "${gate}".` });
      continue;
    }
    let result = check(card, checks, request);
    results.push({ gate, ok: result.ok });
    if (!result.ok) failures.push({ gate, reason: result.reason });
  }

  return { ok: failures.length === 0, checks: results, failures };
}

function transitionGateIds(transition) {
  return textArray(transition?.gates ?? transition?.gate);
}

function edgeIsRecoveryGated(gates) {
  return gates.some(gate => gateIsRecovery(gate));
}

function edgeIsHygieneGated(gates) {
  return gates.some(gate => gateIsHygiene(gate));
}

function edgeIsAuditGated(gates) {
  return gates.some(gate => gateIsAudit(gate));
}

/**
 * Longest-path topo rank over an adjacency map. Sources (no inbound) start at 0; each node's rank is
 * the max rank of its predecessors + 1 (Kahn order). If a cycle blocks Kahn from draining, the
 * remaining nodes fall back to a stable index order so the classifier never throws — the validator
 * reports the cycle separately.
 */
function computeStageRank(columnIds, forwardEdges) {
  let indegree = new Map(columnIds.map(id => [id, 0]));
  let adjacency = new Map(columnIds.map(id => [id, []]));
  for (let edge of forwardEdges) {
    if (!adjacency.has(edge.from) || !indegree.has(edge.to)) continue;
    adjacency.get(edge.from).push(edge.to);
    indegree.set(edge.to, indegree.get(edge.to) + 1);
  }
  let rank = new Map(columnIds.map(id => [id, 0]));
  let queue = columnIds.filter(id => indegree.get(id) === 0);
  let processed = 0;
  while (queue.length) {
    let node = queue.shift();
    processed += 1;
    for (let next of adjacency.get(node)) {
      rank.set(next, Math.max(rank.get(next), rank.get(node) + 1));
      indegree.set(next, indegree.get(next) - 1);
      if (indegree.get(next) === 0) queue.push(next);
    }
  }
  if (processed < columnIds.length) {
    // Cycle present: assign remaining (still-blocked) nodes a stable index-based rank.
    columnIds.forEach((id, index) => {
      if (indegree.get(id) > 0) rank.set(id, index);
    });
  }
  return rank;
}

/**
 * Shared transition-graph classifier (AD-6). Computes the forward subgraph `G_f` (all edges except
 * recovery edges), topological `stageRank` over `G_f`, the terminal set, and per-edge classification
 * (`forward`/`recovery`, `backward`, `destructive`). A **recovery edge** is recovery-gated AND
 * strictly rank-decreasing; rank is established over the non-recovery-gated edges so the definition is
 * well-founded. No column name is hardcoded — terminals come from `automation.action === 'close'`.
 */
export function classifyWorkflowGraph(board) {
  let columns = Array.isArray(board?.columns) ? board.columns : [];
  let columnIds = columns.map(column => column.id).filter(Boolean);
  let transitions = Array.isArray(board?.transitions) ? board.transitions : [];

  let terminals = new Set(
    columns.filter(column => column?.automation?.action === 'close').map(column => column.id),
  );

  let rawEdges = transitions
    .map((transition) => {
      let gates = transitionGateIds(transition);
      return {
        from: textOrNull(transition.from),
        to: textOrNull(transition.to),
        gates,
        recoveryGated: edgeIsRecoveryGated(gates),
      };
    })
    .filter(edge => edge.from && edge.to);

  // Rank basis: non-recovery-gated edges. Recovery-gated edges are the only recovery candidates.
  let rankBasisEdges = rawEdges.filter(edge => !edge.recoveryGated);
  let stageRank = computeStageRank(columnIds, rankBasisEdges);
  let rankOf = (columnId) => (stageRank.has(columnId) ? stageRank.get(columnId) : -1);

  let edges = rawEdges.map((edge) => {
    let fromRank = rankOf(edge.from);
    let toRank = rankOf(edge.to);
    let rankDecreasing = toRank < fromRank;
    let edgeClass = edge.recoveryGated && rankDecreasing ? 'recovery' : 'forward';
    let backward = rankDecreasing;
    let destructive = backward && (terminals.has(edge.from));
    return { from: edge.from, to: edge.to, gates: edge.gates, edgeClass, backward, destructive };
  });

  let edgeClassIndex = new Map(edges.map(edge => [`${edge.from}\x00${edge.to}`, edge.edgeClass]));

  return {
    stageRank,
    terminals,
    edges,
    rankOf,
    isTerminal: (columnId) => terminals.has(columnId),
    edgeClass: (from, to) => edgeClassIndex.get(`${from}\x00${to}`) ?? null,
  };
}

/**
 * Formal transition-graph validation (AD-6, inv 11). Returns `{ ok, errors, classifier }`. The forward
 * subgraph `G_f` (edges classified `forward`) must be acyclic; every terminal `t` must have a hygiene
 * inbound edge-cut (P1) and audit-domination (P2); reachability (no dead-end non-terminals, every
 * terminal reachable + non-orphan); and every referenced gate must be in the closed vocabulary.
 */
export function validateWorkflowTransitionGraph(board) {
  let classifier = classifyWorkflowGraph(board);
  let errors = [];
  let columns = Array.isArray(board?.columns) ? board.columns : [];
  let columnIds = columns.map(column => column.id).filter(Boolean);
  let terminals = classifier.terminals;
  let forwardEdges = classifier.edges.filter(edge => edge.edgeClass === 'forward');

  // (4) Unknown gate fails closed.
  for (let edge of classifier.edges) {
    for (let gate of edge.gates) {
      if (!isKnownWorkflowGate(gate)) {
        errors.push({ code: 'unknown_gate', detail: `Transition ${edge.from} -> ${edge.to} references unknown gate "${gate}".` });
      }
    }
  }

  // (1) G_f acyclic — Kahn over forward edges; if it cannot drain, a forward cycle exists.
  let indegree = new Map(columnIds.map(id => [id, 0]));
  let adjacency = new Map(columnIds.map(id => [id, []]));
  let inbound = new Map(columnIds.map(id => [id, []]));
  for (let edge of forwardEdges) {
    if (!adjacency.has(edge.from) || !indegree.has(edge.to)) continue;
    adjacency.get(edge.from).push(edge.to);
    inbound.get(edge.to).push(edge);
    indegree.set(edge.to, indegree.get(edge.to) + 1);
  }
  let working = new Map(indegree);
  let queue = columnIds.filter(id => working.get(id) === 0);
  let visitedOrder = [];
  while (queue.length) {
    let node = queue.shift();
    visitedOrder.push(node);
    for (let next of adjacency.get(node)) {
      working.set(next, working.get(next) - 1);
      if (working.get(next) === 0) queue.push(next);
    }
  }
  let hasForwardCycle = visitedOrder.length < columnIds.length;
  if (hasForwardCycle) {
    errors.push({ code: 'forward_cycle', detail: 'Forward subgraph G_f contains a cycle.' });
  }

  // Sources = columns with no inbound forward edge.
  let sources = columnIds.filter(id => inbound.get(id).length === 0);

  // Forward reachability from the source set.
  let reachable = new Set();
  let stack = [...sources];
  while (stack.length) {
    let node = stack.pop();
    if (reachable.has(node)) continue;
    reachable.add(node);
    for (let next of adjacency.get(node) ?? []) stack.push(next);
  }

  // (3) Reachability: dead-end non-terminals; unreachable/orphan terminals.
  for (let id of columnIds) {
    let isTerminal = terminals.has(id);
    let outbound = adjacency.get(id) ?? [];
    if (!isTerminal && outbound.length === 0) {
      errors.push({ code: 'dead_end_column', detail: `Non-terminal column "${id}" has no outbound forward edge.` });
    }
    if (isTerminal) {
      if (inbound.get(id).length === 0) {
        errors.push({ code: 'dead_end_column', detail: `Terminal column "${id}" is an orphan (no inbound forward edge).` });
      }
      if (!reachable.has(id)) {
        errors.push({ code: 'unreachable_terminal', detail: `Terminal column "${id}" is not reachable from any source.` });
      }
    }
  }

  // A recovery-classed (kickback) edge into a terminal escapes the P1 hygiene inbound-cut and the P2
  // audit-domination check, both of which scan only forward edges — so a card could reach the close
  // column crossing no hygiene/audit gate while the validator still returns ok. A `rework_authorized`
  // kickback into a `close` column is also semantically invalid (you do not rework INTO done), so
  // reject any recovery-classed edge whose `to` is a terminal.
  for (let edge of classifier.edges) {
    if (edge.edgeClass === 'recovery' && terminals.has(edge.to)) {
      errors.push({ code: 'recovery_edge_into_terminal', detail: `Recovery edge ${edge.from} -> ${edge.to} targets terminal column "${edge.to}"; a kickback into a close column is invalid.` });
    }
  }

  // (2) Per-terminal floor-gate properties. The hygiene/audit floor invariants guarantee that nothing
  // SHIPS without crossing audit + hygiene — they guard the success terminal only. A reject terminal
  // (`closeKind: 'rejected'`) is the opposite of shipping: a governed discard reached by daemon bypass
  // (cancelled / debris / orchestrator-reject) or the human-decision exit, so P1/P2 do not apply to it.
  let columnById = new Map(columns.map(column => [column.id, column]));
  let isRejectTerminal = (columnId) =>
    textOrNull(columnById.get(columnId)?.automation?.closeKind) === 'rejected';
  for (let terminal of terminals) {
    if (isRejectTerminal(terminal)) continue;
    let inboundEdges = inbound.get(terminal) ?? [];
    // P1 — hygiene inbound edge-cut: every inbound forward edge must be hygiene-gated.
    if (inboundEdges.length > 0 && !inboundEdges.every(edge => edgeIsHygieneGated(edge.gates))) {
      errors.push({ code: 'hygiene_cut_incomplete', detail: `Terminal column "${terminal}" has an inbound forward edge without a hygiene gate.` });
    }
    // P2 — audit domination: every forward path source -> terminal passes an audit-gated edge.
    if (!auditDominatesTerminal(terminal, sources, adjacency, inbound)) {
      errors.push({ code: 'audit_not_dominating', detail: `Audit-gated edges do not dominate terminal column "${terminal}".` });
    }
  }

  return { ok: errors.length === 0, errors, classifier };
}

/**
 * F3 — board liveness contract (ADVISORY, never blocks). `validateWorkflowTransitionGraph` proves the
 * graph is structurally operable; this layer surfaces the TERMINATION gaps the AU stall audit found:
 * a self-driving board whose escalation loop or human parks have nowhere to land. Each is a warning,
 * not an error, because a minimal human-run board (no execution stage) legitimately omits them — the
 * point is to make the gap visible at authoring time, not to forbid it. Returns `{ ok, warnings }`
 * where `ok` means "no liveness gap" and each warning is `{ code, detail }`.
 *
 * Codes:
 *   no_human_lane      — execution columns exist but no `await_human` column: a needs_human escalation
 *                        (a worker asking a person) has no lane to park in (AU06).
 *   no_reject_terminal — an escalation/recovery path exists but no `closeKind:'rejected'` terminal:
 *                        an exhausted, unrecoverable card can never reach a discard terminal (AU19).
 *   no_terminal_path   — a non-terminal column cannot reach ANY terminal following forward+recovery
 *                        edges: a card there is structurally trapped.
 */
export function validateBoardLiveness(board) {
  let classifier = classifyWorkflowGraph(board);
  let columns = Array.isArray(board?.columns) ? board.columns : [];
  let warnings = [];

  let executionColumns = columns.filter(column => workflowActionIsExecution(textOrNull(column?.automation?.action)));
  let hasHumanLane = columns.some(column => textOrNull(column?.automation?.action) === 'await_human');
  let hasRejectTerminal = columns.some(column =>
    textOrNull(column?.automation?.action) === 'close'
    && textOrNull(column?.automation?.closeKind) === 'rejected');
  let hasRecoveryEdge = classifier.edges.some(edge => edge.edgeClass === 'recovery');

  if (executionColumns.length && !hasHumanLane) {
    warnings.push({
      code: 'no_human_lane',
      detail: 'Board has execution columns but no await_human lane; a needs_human escalation has nowhere to park.',
    });
  }
  if ((executionColumns.length || hasRecoveryEdge) && !hasRejectTerminal) {
    warnings.push({
      code: 'no_reject_terminal',
      detail: 'Board has an escalation/recovery path but no rejected close terminal; an exhausted card cannot terminate.',
    });
  }

  // Co-reachability: from each non-terminal column, can a terminal be reached following ANY edge
  // (forward or recovery)? Reverse-BFS from the terminal set over all edges is O(V+E).
  let adjacencyInto = new Map(columns.map(column => [column.id, []]));
  for (let edge of classifier.edges) {
    if (adjacencyInto.has(edge.to)) adjacencyInto.get(edge.to).push(edge.from);
  }
  let canReachTerminal = new Set(classifier.terminals);
  let stack = [...classifier.terminals];
  while (stack.length) {
    let node = stack.pop();
    for (let predecessor of adjacencyInto.get(node) ?? []) {
      if (!canReachTerminal.has(predecessor)) {
        canReachTerminal.add(predecessor);
        stack.push(predecessor);
      }
    }
  }
  for (let column of columns) {
    if (classifier.isTerminal(column.id)) continue;
    if (!canReachTerminal.has(column.id)) {
      warnings.push({
        code: 'no_terminal_path',
        detail: `Non-terminal column "${column.id}" cannot reach any terminal following forward or recovery edges.`,
      });
    }
  }

  return { ok: warnings.length === 0, warnings };
}

/**
 * Audit-domination check: does every forward path from any source to `terminal` traverse at least one
 * audit-gated edge? Walk forward edges from the sources but stop descending through audit-gated edges
 * (they satisfy domination on that path). If the terminal is still reachable without crossing an audit
 * gate, domination fails.
 */
function auditDominatesTerminal(terminal, sources, adjacency, inbound) {
  let auditEdgeTargets = new Set();
  for (let [, edges] of inbound) {
    for (let edge of edges) {
      if (edgeIsAuditGated(edge.gates)) auditEdgeTargets.add(`${edge.from}\x00${edge.to}`);
    }
  }
  let reachedWithoutAudit = new Set();
  let stack = sources.filter(id => id !== terminal);
  while (stack.length) {
    let node = stack.pop();
    if (reachedWithoutAudit.has(node)) continue;
    reachedWithoutAudit.add(node);
    if (node === terminal) return false;
    for (let next of adjacency.get(node) ?? []) {
      // Crossing an audit-gated edge satisfies domination on this path; do not descend through it.
      if (auditEdgeTargets.has(`${node}\x00${next}`)) continue;
      stack.push(next);
    }
  }
  return !reachedWithoutAudit.has(terminal);
}

/**
 * One-time forward migration of a card to schema v2 (AD-8). Stamps the v2 schema, fills `lifecycle`
 * (default `idle`) and `dependsOn` (default `[]`) when absent, preserves every other field.
 * Idempotent and pure (no clock dependence beyond the passed-in card).
 */
export function migrateWorkflowCardToV2(card) {
  let source = objectOrEmpty(card);
  return {
    ...source,
    schema: WORKFLOW_CARD_SCHEMA,
    lifecycle: normalizeWorkflowLifecycle(source.lifecycle),
    dependsOn: normalizeWorkflowDependsOn(source.dependsOn ?? source.depends_on),
  };
}

// The parallel limits every board used to be created with, by column id and action.
const FORMER_BOARD_PARALLEL_LIMIT = 8;
const FORMER_STAGE_PARALLEL_LIMITS = {
  ready: {
    action: 'orchestrate',
    limit: 4,
  },
  'in-progress': {
    action: 'execute',
    limit: 4,
  },
  'quality-audit': {
    action: 'audit',
    limit: 2,
  },
};

/**
 * One-time forward migration of a board that stored the former default parallel limits: they were saved
 * with every board, so they stand for no choice and would remain as silent caps. A limit with another
 * value was set on purpose and stays. A limit chosen equal to a former default looks the same as the
 * default and is cleared too; `cleared` names each one, so it can be recorded and set again.
 * @param {object} board
 * @returns {{board: object, cleared: {columnId: string|null, limit: number}[]}} columnId null: the board limit
 */
export function clearFormerParallelLimits(board) {
  let source = objectOrEmpty(board);
  let cleared = [];
  let automation = { ...objectOrEmpty(source.automation) };
  if (Number(automation.globalParallelLimit) === FORMER_BOARD_PARALLEL_LIMIT) {
    cleared.push({
      columnId: null,
      limit: FORMER_BOARD_PARALLEL_LIMIT,
    });
    delete automation.globalParallelLimit;
  }
  let columns = (Array.isArray(source.columns) ? source.columns : []).map((column) => {
    let former = Object.hasOwn(FORMER_STAGE_PARALLEL_LIMITS, column?.id) ? FORMER_STAGE_PARALLEL_LIMITS[column.id] : null;
    let current = objectOrEmpty(column?.automation);
    if (!former || current.action !== former.action || Number(current.parallelLimit) !== former.limit) return column;
    cleared.push({
      columnId: column.id,
      limit: former.limit,
    });
    let next = { ...current };
    delete next.parallelLimit;
    return {
      ...column,
      automation: next,
    };
  });
  return {
    board: cleared.length ? { ...source, automation, columns } : source,
    cleared,
  };
}

/**
 * One-time forward migration of a board to schema v2 (AD-8, inv 17). Stamps the v2 schema and
 * normalizes columns/transitions to the current shape — FILL-ONLY: a user-customized column or
 * transition value is never overwritten; only missing v2 fields are added. Idempotent.
 */
export function migrateWorkflowBoardToV2(board) {
  let source = objectOrEmpty(board);
  let columns = Array.isArray(source.columns) ? source.columns : [];
  let transitions = Array.isArray(source.transitions) ? source.transitions : [];
  return {
    ...source,
    schema: WORKFLOW_BOARD_SCHEMA,
    columns: columns.map(column => ({
      ...column,
      entryPoint: normalizeColumnEntryPoint(column?.entryPoint ?? column?.entry_point),
      automation: { ...objectOrEmpty(column?.automation) },
    })),
    transitions: transitions.map(transition => ({
      ...transition,
      gates: textArray(transition?.gates ?? transition?.gate),
    })),
  };
}
