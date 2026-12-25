import { commandRunOn } from '../../../packages/agent-pool-mcp/src/operations/checkout-commit.js';
import { checkPassed } from '../../iso/workflow-board.js';
import { decidingAudit } from '../card-audits.js';
import { auditHolds, independentAuditOf } from '../owner-controls/independent-audit.js';
import { isSuccessfulClose } from '../workflow-card-delivery.js';
import { RightRefusal, storedRecord } from './rights.js';

/** The commands that must have succeeded for the commit, started through `agent-pool op run` at the top of a clean checkout. */
export const REQUIRED_TESTS = Object.freeze([
  Object.freeze(['npm', 'test']),
]);

/**
 * @typedef {object} RuntimeAuthorization
 * @property {string|null} cardId the card that asks for the change
 * @property {string} taskId MAIN's task
 * @property {string|null} commit the commit that runs afterwards
 * @property {{id: string, by: string|null}} [audit]
 * @property {string[]} [testRunIds] operation leases
 *
 * @typedef {{testRunIds: string[], newestOperation: string|null}} ProvenTests
 */

/** @param {any} runtime @returns {string|null} the newest finished operation, read before a proof to say what it saw */
export function newestOperation(runtime) {
  return runtime.operationHistory().at(-1)?.leaseId ?? null;
}

/**
 * @param {any} sg state graph
 * @param {unknown} cardId
 * @returns {any}
 */
export function authorizingCard(sg, cardId) {
  let card = storedRecord(sg, 'workflowCards', cardId);
  if (!card) throw new RightRefusal('unknown_card', 'Name the card that asks for this change (cardId)');
  return card;
}

/** The passed audit of the board itself: its check, and the stored audit run that recorded this pass at the same time. */
function boardAuditOf(check, runs) {
  if (!checkPassed(check)) return null;
  let run = runs.find(item => item.auditRevision?.passedAt && item.auditRevision.passedAt === check.at
    && item.leaseOwner === check.signedBy);
  return run ? {
    id: run.id,
    by: run.leaseOwner,
    at: check.at,
    commit: run.auditRevision.commit ?? null,
    status: 'approved',
    source: 'board',
    artifactRevision: run.auditRevision.artifactRevision ?? null,
  } : null;
}

/** The passed audit the owner requested. Only the server writes this record (SERVICE_OWNED_CARD_METADATA). */
function ownerAuditOf(card) {
  let audit = independentAuditOf(card);
  return audit?.status === 'approved' && audit.id && audit.taskId ? {
    id: audit.id,
    by: audit.reviewer ?? null,
    at: Number(audit.completedAt) || 0,
    commit: audit.commit ?? null,
    status: 'approved',
    source: 'owner',
    artifactRevision: audit.artifactRevision ?? null,
  } : null;
}

/**
 * The newest audit of the card decides (card-audits.js), whatever revision it looked at. A signature somebody wrote on the
 * card without an audit run is no audit. Stricter than the commit gate: a later run without a verdict also refuses.
 * @param {any} sg
 * @param {any} card
 * @returns {{id: string, by: string|null, commit: string|null}}
 */
function passedAudit(sg, card) {
  let runs = Object.values(sg.get('workflowRuns') ?? {})
    .filter(run => run.cardId === card.id && (run.roleRouting?.stage ?? run.routing?.stage) === 'audit');
  let { checks, updatedAt: checkedAt } = sg.get(`workflowChecks/${card.id}`) ?? {};
  let check = checks?.audit;
  let approvals = [ownerAuditOf(card), boardAuditOf(check, runs)].filter(item => item !== null);
  if (!approvals.length || auditHolds(card)) throw new RightRefusal('audit_missing', 'The card has no passed independent audit');
  let deciding = decidingAudit({ card, check, runs, approvals, checkedAt });
  let audit = approvals.find(item => item === deciding);
  if (!audit || runs.some(run => !run.auditRevision?.passedAt && Number(run.completedAt ?? run.updatedAt) > audit.at)) {
    throw new RightRefusal('audit_superseded', 'A later audit of the card did not pass');
  }
  return audit;
}

function auditOf(sg, card, commit) {
  let audit = passedAudit(sg, card);
  if (audit.commit !== commit) {
    throw new RightRefusal('audit_other_commit', audit.commit
      ? 'The passed audit looked at another commit than the offered update'
      : 'The passed audit names no commit: audit the final commit in a clean checkout');
  }
  return {
    id: audit.id,
    by: audit.by,
  };
}

/**
 * The commit the newest audit of a card passed.
 * @param {any} sg state graph
 * @param {unknown} cardId
 * @returns {string}
 */
export function auditedCommit(sg, cardId) {
  let { commit } = passedAudit(sg, authorizingCard(sg, cardId));
  if (!commit) throw new RightRefusal('audit_other_commit', 'The passed audit names no commit: audit the final commit in a clean checkout');
  return commit;
}

/**
 * @param {object[]} history
 * @param {string} commit
 * @param {ProvenTests|null} proven an earlier reading. A run it saw still counts when newer entries pushed it out, as long
 *   as the newest entry of that reading is still there: the history has no gaps, so a later failure would be in it.
 */
function testRunsOf(history, commit, proven) {
  return REQUIRED_TESTS.map((argv, index) => {
    let run = commandRunOn(history, { commit, argv });
    if (!run && proven && history.some(entry => entry.leaseId === proven.newestOperation)) return proven.testRunIds[index];
    if (run?.exitReason === 'success' && run.exitCode === 0) return run.leaseId;
    throw new RightRefusal(run ? 'tests_failed' : 'tests_missing', run
      ? `The newest run of "${argv.join(' ')}" for this commit did not succeed`
      : `No run of "${argv.join(' ')}" is recorded for this commit: start it with agent-pool op run in a clean checkout`);
  });
}

/**
 * The part of the proof this host stores: a done card, whose newest audit passed exactly this commit, and the required
 * tests of this commit. Read at once, so that nothing can change between this check and what the caller does next.
 * @param {{sg: any, runtime: any, caller: any}} deps
 * @param {{cardId: unknown, commit: string, proven?: ProvenTests|null}} wanted
 * @returns {RuntimeAuthorization}
 */
export function localProof({ sg, runtime, caller }, { cardId, commit, proven = null }) {
  let card = authorizingCard(sg, cardId);
  if (!isSuccessfulClose(sg.get(`workflowBoards/${card.boardId}`) ?? {}, card.columnId)) {
    throw new RightRefusal('card_not_done', 'The card is not done');
  }
  return {
    cardId: card.id,
    taskId: caller.taskId,
    commit,
    audit: auditOf(sg, card, commit),
    testRunIds: testRunsOf(runtime.operationHistory(), commit, proven),
  };
}

/**
 * @param {any} runtime
 * @param {string} commit
 * @returns {Promise<void>}
 */
export async function assertOnMain(runtime, commit) {
  if (!await runtime.commitOnMain(commit)) {
    throw new RightRefusal('not_on_main', 'The commit is not on the published main branch');
  }
}

/**
 * The proof that a commit may be installed: it is on the published main branch, asked first because that takes time, and
 * the stored part. Everything is read by the server; the caller names the card only. Anything missing refuses the update.
 * @param {{sg: any, runtime: any, caller: any}} deps
 * @param {{cardId: unknown, commit: string}} wanted
 * @returns {Promise<RuntimeAuthorization>}
 */
export async function authorizeUpdate(deps, wanted) {
  await assertOnMain(deps.runtime, wanted.commit);
  return localProof(deps, wanted);
}
