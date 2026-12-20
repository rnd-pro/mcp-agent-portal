import { checkPassed, deriveWorkflowWaiting, isRecoveryRecord } from '../../iso/workflow-board.js';

const ACTIVE_RUNS = new Set(['requested', 'running', 'recovering']);
const UNCERTAIN_REASONS = new Set(['write_uncertain', 'readback_unavailable', 'readback_mismatch']);
const ITEM_LIMIT = 20;

/** @typedef {'active'|'waiting'|'process_failure'|'verification_unavailable'|'rework'|'pending_reconciliation'} HealthState */
/**
 * @typedef {object} HealthItem
 * @property {string} cardId
 * @property {string} title
 * @property {string|null} owner
 * @property {HealthState} state
 * @property {string|null} waitReason
 * @property {string|null} recoveryAction
 */

/**
 * A journal entry with an unconfirmed write remains pending until the delivery owner reads it back.
 * @param {object} entry
 * @returns {boolean}
 */
function pendingDelivery(entry) {
  return entry?.status !== 'delivered' && (entry?.status === 'writing' || entry?.attempted === true
    || UNCERTAIN_REASONS.has(entry?.reason));
}

/**
 * Summarize the board's durable facts without driving admission, recovery or delivery.
 * @param {object} card
 * @param {{run?: object, lease?: object, board?: object, checks?: object, queue?: object,
 *   pending?: boolean, now: number}} context
 * @returns {HealthItem|null}
 */
function healthItem(card, { run, lease, board, checks, queue, pending, now }) {
  let column = board?.columns?.find(item => item.id === card.columnId);
  let action = column?.automation?.action;
  let terminal = action === 'close';
  let active = ACTIVE_RUNS.has(run?.status);
  let ownedLease = lease && (!lease.runId || lease.runId === run?.id) ? lease : null;
  let expired = Number(ownedLease?.leaseExpiresAt) > 0 && Number(ownedLease.leaseExpiresAt) < now;
  let waiting = deriveWorkflowWaiting(card, {
    now,
    isTerminal: terminal,
    hasActiveRun: active,
    inHumanLane: action === 'await_human',
    capacityWait: queue?.capacityWait,
    auditPassed: checkPassed(checks?.audit) || checkPassed(checks?.auditWaiver),
    leaseExpired: expired,
  });
  let audit = card.metadata?.independentAudit?.status;
  let state = null;
  let recoveryAction = null;
  if (pending) {
    state = 'pending_reconciliation';
    recoveryAction = 'read_delivery_receipt';
  } else if (terminal) {
    return null;
  } else if (['error', 'failed', 'lost'].includes(run?.status) && run?.lostReason === 'exited') {
    state = 'process_failure';
    recoveryAction = 'board_reconcile';
  } else if (!active && (run?.lostReason === 'quiet' || audit === 'stale' || audit === 'failed')) {
    state = 'verification_unavailable';
    recoveryAction = 'review_evidence';
  } else if (!active && (audit === 'changes_requested' || card.metadata?.escalation?.kind === 'rework')) {
    state = 'rework';
    recoveryAction = 'revise_work';
  } else if (expired) {
    state = 'waiting';
    recoveryAction = 'board_reconcile';
  } else if (waiting) {
    state = 'waiting';
    recoveryAction = waiting.wakeOn ?? null;
  } else if (active) {
    state = 'active';
  }
  if (!state) return null;
  return {
    cardId: card.id,
    title: card.title ?? card.id,
    owner: (!expired ? ownedLease?.leaseOwner : null) ?? (active && !expired ? run?.leaseOwner : null)
      ?? card.assignedAgent ?? card.owner ?? waiting?.owner ?? null,
    state,
    waitReason: pending ? 'delivery_unconfirmed' : expired ? 'lease_expired'
      : waiting?.reason ?? (state === 'process_failure' ? 'worker_exited' : null),
    recoveryAction,
  };
}

/**
 * Read-only projection for Runtime Control. No process, provider or mutation calls are made here.
 * @param {object} stateGraph
 * @param {{recoveryError?: string|null}} [options]
 * @returns {{items: HealthItem[], total: number, recheckError: string|null}}
 */
export function operationalHealth(stateGraph, { recoveryError = null } = {}) {
  let cards = stateGraph.get('workflowCards') ?? {};
  let boards = stateGraph.get('workflowBoards') ?? {};
  let leases = stateGraph.get('workflowLeases') ?? {};
  let checks = stateGraph.get('workflowChecks') ?? {};
  let runs = new Map();
  for (let run of Object.values(stateGraph.get('workflowRuns') ?? {})) {
    // Recovery records aggregate tasks and do not represent a stage run.
    if (!run?.cardId || isRecoveryRecord(run) || run.status === 'recovery_detected') continue;
    let previous = runs.get(run.cardId);
    if (!previous || Number(run.startedAt ?? 0) > Number(previous.startedAt ?? 0)
      || (run.startedAt === previous.startedAt && Number(run.updatedAt ?? 0) > Number(previous.updatedAt ?? 0))) {
      runs.set(run.cardId, run);
    }
  }
  let queues = new Map();
  for (let entry of Object.values(stateGraph.get('workflowQueueEntries') ?? {})) queues.set(entry.cardId, entry);
  let pending = new Set();
  for (let [key, entry] of Object.entries(stateGraph.get('docResultDeliveries') ?? {})) {
    let suffix = `:${entry?.runId}`;
    if (pendingDelivery(entry) && entry?.runId && key.endsWith(suffix)) pending.add(key.slice(0, -suffix.length));
  }
  let now = Date.now();
  let items = Object.values(cards).map(card => healthItem(card, {
    run: runs.get(card.id),
    lease: leases[card.id],
    board: boards[card.boardId],
    checks: checks[card.id]?.checks,
    queue: queues.get(card.id),
    pending: pending.has(card.id),
    now,
  })).filter(Boolean);
  let priority = {
    pending_reconciliation: 0, process_failure: 1, verification_unavailable: 2,
    rework: 3, waiting: 4, active: 5,
  };
  items.sort((a, b) => priority[a.state] - priority[b.state] || a.cardId.localeCompare(b.cardId));
  return { items: items.slice(0, ITEM_LIMIT), total: items.length, recheckError: recoveryError };
}
