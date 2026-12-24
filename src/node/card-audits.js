import { checkPassed } from '../iso/workflow-board.js';
import { independentAuditOf } from './owner-controls/independent-audit.js';
import { RUNNING_RUN_STATUSES } from './workflow-run-liveness.js';

/**
 * @typedef {object} CardAudit
 * @property {string} status `approved`, or why it is no approval
 * @property {'owner'|'board'} source
 * @property {string|null} artifactRevision null when it names none
 * @property {number} at of the verdict; an audit that still runs, and a refusal of unknown time, are the newest
 */

/** The audits of a card that do not approve it now: a verdict against it, one that went stale, and any that still runs. */
function refusalsOf(card, check, runs, checkedAt) {
  let owner = independentAuditOf(card);
  /** @type {CardAudit[]} */
  let refusals = [];
  if (owner && owner.status !== 'approved') {
    let open = ['pending', 'running'].includes(owner.status);
    refusals.push({
      ...owner,
      source: 'owner',
      artifactRevision: owner.artifactRevision ?? null,
      at: open ? Infinity : owner.staleAt ?? owner.completedAt ?? owner.requestedAt ?? Infinity,
    });
  }
  if (check !== undefined && check !== null && !checkPassed(check)) {
    refusals.push({
      status: typeof check === 'object' ? String(check.status ?? 'failed') : 'failed',
      source: 'board',
      artifactRevision: check.artifactRevision ?? null,
      at: [check.at, checkedAt].find(Number.isFinite) ?? Infinity,
    });
  }
  for (let run of runs) {
    if ((run.roleRouting?.stage ?? run.routing?.stage) !== 'audit' || !RUNNING_RUN_STATUSES.has(run.status)) continue;
    refusals.push({
      status: 'running',
      source: 'board',
      artifactRevision: run.auditRevision?.artifactRevision ?? null,
      at: Infinity,
    });
  }
  return refusals;
}

/**
 * The one audit that decides about a card: the newest verdict on the revision, whoever asked for the audit. At the same
 * time a refusal wins. A refusal that names no revision counts for each one, an approval only for the one it names.
 * @template {CardAudit} T
 * @param {object} input
 * @param {{metadata?: object}} input.card
 * @param {any} input.check the audit check of the board
 * @param {object[]} input.runs runs of the card
 * @param {Array<T|null>} input.approvals the approvals this caller accepts as proven
 * @param {string|null} [input.revision] null: any revision
 * @param {number|null} [input.checkedAt] when the checks were last written. A refusal without a time is not newer than
 *   that, so only an approval after it is proven to be the newer one.
 * @returns {T|CardAudit|null}
 */
export function decidingAudit({ card, check, runs, approvals, revision = null, checkedAt = null }) {
  let audits = [
    ...refusalsOf(card, check, runs, checkedAt).filter(audit => revision === null || !audit.artifactRevision || audit.artifactRevision === revision),
    ...approvals.filter(audit => audit !== null && (revision === null || audit.artifactRevision === revision)),
  ];
  return audits.reduce((newest, audit) => (newest && newest.at >= audit.at ? newest : audit), null);
}
