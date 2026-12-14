import { tPortal } from '../../common/localization.js';
import { checkPassed } from '../../../src/iso/workflow-board.js';
import { agentName, latestRun } from './workflow-card-telemetry.js';
import { auditNextHintKey } from './workflow-card-inspector-model.js';
import { awaitsDecisionWithoutAudit } from './workflow-card-inspector-decision.js';
import { FAILED_RUN_STATUSES } from './workflow-card-presentation.js';

// The inspector's quality-audit section: the verdict (pass / reject / pending), the auditor and any signed
// reason, an orchestrator-kickback line when the auditor bounced the card, and a "next" hint derived from
// the card's current column and the board mode.

const AUDIT_COLUMN_ID = 'quality-audit';
// The escalation kinds the auditor uses to bounce a card back to the orchestrator.
const AUDIT_ESCALATION_KINDS = new Set(['insufficient_permission', 'insufficient_context', 'needs_decision', 'rework']);

function text(value, fallback = '') {
  let out = String(value ?? '').trim();
  return out || fallback;
}

// Read a check value off the raw projection card. The web normalizer flattens `card.checks` into a
// display array, but keeps the original object form on `card.raw.checks`, which is what the gate
// semantics reason about (a bare 'passed'/'failed' string or a `{status, signedBy, reason}` record).
function rawCheck(card, key) {
  let checks = card?.raw?.checks;
  if (!checks || typeof checks !== 'object') return undefined;
  return checks[key];
}

// A reject is an explicit failed audit status (string or `{status:'failed'}`). `checkPassed` already
// covers the pass side (and waivers); anything not pass and not an explicit fail is treated as pending.
function checkRejected(value) {
  if (value === false) return true;
  if (value === null || value === undefined || value === true) return false;
  if (typeof value === 'object') return checkRejected(value.status);
  return ['failed', 'fail', 'rejected', 'reject'].includes(String(value).trim().toLowerCase());
}

function escalationState(card) {
  let state = card?.metadata?.escalation ?? card?.raw?.metadata?.escalation;
  return state && typeof state === 'object' ? state : null;
}

// Does this card's escalation belong to the audit kickback flow (auditor rejected -> re-orchestrate)?
function hasAuditEscalation(card) {
  let state = escalationState(card);
  let kind = state?.kind || state?.lastEscalation?.kind;
  return Boolean(kind && AUDIT_ESCALATION_KINDS.has(String(kind)));
}

function auditRan(card) {
  let runs = Array.isArray(card?.runs) ? card.runs : [];
  return runs.some(run => text(run?.routing?.stage ?? run?.raw?.routing?.stage) === 'audit');
}

function showText(element, value) {
  element.textContent = value;
  element.hidden = !value;
}

// A card waiting in the decision lane before any audit ran: the section names the decision it waits for.
function renderAwaitedDecision(ref, card) {
  let escalation = escalationState(card);
  ref.auditSection.hidden = false;
  ref.lblAudit.setAttribute('heading', tPortal('inspector.decision'));
  ref.auditBadge.textContent = tPortal('inspector.decisionWaiting');
  ref.auditBadge.dataset.kind = 'warning';
  ref.auditBy.hidden = true;
  ref.auditReason.hidden = true;
  ref.auditReturned.hidden = true;
  showText(ref.auditDetail, text(escalation?.detail || escalation?.lastEscalation?.detail));
  showText(ref.auditNext, tPortal('inspector.decisionNext'));
}

/**
 * Render the audit section into the inspector refs. Shown whenever the card carries an audit verdict, is
 * parked in the audit column, or has an audit-related escalation; hidden otherwise.
 * @param {Record<string, HTMLElement>} ref
 * @param {object} card
 * @param {object|null} board
 */
export function renderInspectorAudit(ref, card, board) {
  let audit = rawCheck(card, 'audit');
  let waiver = rawCheck(card, 'auditWaiver');
  let passed = checkPassed(audit) || checkPassed(waiver);
  let inAuditColumn = (card.columnId || card.raw?.columnId) === AUDIT_COLUMN_ID;
  let escalated = hasAuditEscalation(card);
  // An audit-related escalation means the auditor bounced the card back to the orchestrator: that reads
  // as a rejection in the badge, matching the card's rework chip, even when the audit check object itself
  // is still empty (the proof-contract held it before any pass verdict was signed).
  // No audit ran (no verdict, no audit run): an escalation after a failed run is the run's failure.
  let runFailed = escalated && !passed && !checkRejected(audit) && !auditRan(card)
    && FAILED_RUN_STATUSES.has(text(latestRun(card)?.status).toLowerCase());
  let rejected = !passed && !runFailed && (checkRejected(audit) || escalated);

  if (!(passed || rejected || runFailed || inAuditColumn || escalated)) {
    ref.auditSection.hidden = true;
    return;
  }
  if (!passed && !checkRejected(audit) && awaitsDecisionWithoutAudit(card)) {
    renderAwaitedDecision(ref, card);
    return;
  }
  ref.auditSection.hidden = false;
  ref.lblAudit.setAttribute('heading', tPortal(runFailed ? 'inspector.runResult' : 'inspector.audit'));

  let verdict = passed ? ['inspector.auditPassed', 'status']
    : runFailed ? ['inspector.runFailedVerdict', 'error']
      : rejected ? ['inspector.auditRejected', 'error'] : ['inspector.auditPending', 'warning'];
  ref.auditBadge.textContent = tPortal(verdict[0]);
  ref.auditBadge.dataset.kind = verdict[1];

  // Auditor: prefer the recorded signer, fall back to the latest run's agent.
  let signedBy = audit && typeof audit === 'object' ? text(audit.signedBy) : '';
  let auditor = runFailed ? '' : signedBy || agentName(card, latestRun(card));
  showText(ref.auditBy, auditor ? tPortal('inspector.auditBy', { agent: auditor }) : '');
  showText(ref.auditReason, audit && typeof audit === 'object' ? text(audit.reason) : '');

  let escalation = escalationState(card);
  if ((rejected || escalated || runFailed) && escalation) {
    let attempt = Number(escalation.attemptCount);
    showText(ref.auditReturned, tPortal('inspector.auditReturned', {
      kind: text(escalation.kind || escalation.lastEscalation?.kind, '—'),
      attempt: Number.isFinite(attempt) && attempt > 0 ? attempt : 1,
    }));
    showText(ref.auditDetail, [
      text(escalation.detail || escalation.lastEscalation?.detail),
      text(escalation.lastEscalation?.suggestedResolution),
    ].filter(Boolean).join(' — '));
  } else {
    ref.auditReturned.hidden = true;
    ref.auditDetail.hidden = true;
  }

  let columnId = card.columnId || card.raw?.columnId;
  let nextHintKey = runFailed ? 'inspector.runFailedNext' : auditNextHintKey({
    passed,
    rejected,
    mode: text(board?.mode).toLowerCase(),
    action: board?.columns?.find(column => column.id === columnId)?.automation?.action,
  });
  showText(ref.auditNext, nextHintKey ? tPortal(nextHintKey) : '');
}
