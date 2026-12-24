import { commandRunOn } from '../../../packages/agent-pool-mcp/src/operations/checkout-commit.js';
import { auditHolds } from '../owner-controls/independent-audit.js';
import { isSuccessfulClose } from '../workflow-card-delivery.js';
import { commitAuditOf } from '../workflow-commit-gate.js';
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
 * @property {{id: string|null, by: string|null}} [audit]
 * @property {string[]} [testRunIds] operation leases
 */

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

function auditOf(sg, card, commit) {
  let audit = auditHolds(card) ? null : commitAuditOf(card, sg.get(`workflowChecks/${card.id}`)?.checks);
  if (audit?.status !== 'approved') throw new RightRefusal('audit_missing', 'The card has no passed independent audit');
  if (audit.commit !== commit) {
    throw new RightRefusal('audit_other_commit', audit.commit
      ? 'The passed audit looked at another commit than the offered update'
      : 'The passed audit names no commit: audit the final commit in a clean checkout');
  }
  let run = Object.values(sg.get('workflowRuns') ?? {}).find(item => item.cardId === card.id
    && item.auditRevision?.passedAt && item.auditRevision.commit === commit);
  return {
    id: audit.id ?? run?.id ?? null,
    by: audit.signedBy ?? audit.reviewer ?? null,
  };
}

function testRunsOf(history, commit) {
  return REQUIRED_TESTS.map(argv => {
    let run = commandRunOn(history, { commit, argv });
    if (run?.exitReason === 'success' && run.exitCode === 0) return run.leaseId;
    throw new RightRefusal(run ? 'tests_failed' : 'tests_missing', run
      ? `The newest run of "${argv.join(' ')}" for this commit did not succeed`
      : `No run of "${argv.join(' ')}" is recorded for this commit: start it with agent-pool op run in a clean checkout`);
  });
}

/**
 * The proof that a commit may be installed: a done card, whose passed audit looked at exactly this commit, the required
 * tests of this commit, and the commit on the published main branch. Everything is read by the server; the caller names
 * the card only. Anything missing refuses the update.
 * @param {{sg: any, runtime: any, caller: any}} deps
 * @param {{cardId: unknown, commit: string}} wanted
 * @returns {Promise<RuntimeAuthorization>}
 */
export async function authorizeUpdate({ sg, runtime, caller }, { cardId, commit }) {
  let card = authorizingCard(sg, cardId);
  if (!isSuccessfulClose(sg.get(`workflowBoards/${card.boardId}`) ?? {}, card.columnId)) {
    throw new RightRefusal('card_not_done', 'The card is not done');
  }
  let audit = auditOf(sg, card, commit);
  let testRunIds = testRunsOf(runtime.operationHistory(), commit);
  if (!await runtime.commitOnMain(commit)) throw new RightRefusal('not_on_main', 'The commit is not on the published main branch');
  return {
    cardId: card.id,
    taskId: caller.taskId,
    commit,
    audit,
    testRunIds,
  };
}
