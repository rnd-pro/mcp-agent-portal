// Whether the delivered result of a MAIN card ends the task without the owner. MAIN has to state it and quote the task;
// the statement only opens the check. What the board recorded decides, and every doubt keeps the owner's review.
import { commandRunOn } from '../../../packages/agent-pool-mcp/src/operations/checkout-commit.js';
import { openPreview } from '../../iso/design-preview.js';
import { checkFailed, hasActiveEscalation } from '../../iso/workflow-board.js';
import { auditEvidence } from '../owner-controls/audit-evidence.js';
import { auditHolds, independentAuditOf, scopeRevision } from '../owner-controls/independent-audit.js';
import { decidingTurn } from '../run-answer-turns.js';
import { outsideFences } from '../workflow-run-markers.js';

const STATEMENT = /^[ \t]*OWNER_ACCEPTANCE[ \t]*:[ \t]*(.*)$/i;
const NOT_REQUIRED = /^not required[ \t]*\|[ \t]*(\S.*)$/i;
const QUOTE_WORDS = 3;
// Broad on purpose: a word that only looks like a demand costs the owner one look at the row.
const DEMAND = /\b(?:owner|accept(?:s|ed|ing|ance)?|approv\w*|sign(?:s|ed)?[- ]?off|review\w*|confirm\w*|choose|choices?|chosen|decid\w*|decisions?|feedback|manual(?:ly)?|(?:ask|show|send|tell|let) (?:me|us))\b/i;
const NO_DEMAND = /\bacceptance (?:criteri(?:a|on)|tests?)\b/gi;
// Only a whole sentence counts, so a condition or an exception beside it keeps the demand.
const WAIVER = /(^|[.;:!\n]) *(?:no (?:(?:separate|further|additional|owner(?:'s)?) )*(?:acceptance|approval|review|confirmation) (?:by the owner )?(?:is )?(?:required|needed|necessary)|(?:(?:separate|owner(?:'s)?) )*(?:acceptance|approval|review|confirmation) (?:by the owner )?is not (?:required|needed|necessary))(?= *(?:[.;!\n]|$))/gi;
const OTHER_SCRIPT = /(?!\p{Script=Latin})\p{L}/u;
// The project has no place to push to, or its owner allows no push.
const PUSH_NOT_REQUIRED = new Set(['no_remote', 'not_permitted']);

/**
 * @param {string} text the deciding turn of MAIN's answer
 * @returns {string|null} the words of the task by which MAIN states that no separate acceptance is required
 */
export function acceptanceBasis(text) {
  let values = outsideFences(decidingTurn(text).split(/\r?\n/)).lines.map(line => line.match(STATEMENT)?.[1]).filter(value => value !== undefined);
  return values.length === 1 ? values[0].match(NOT_REQUIRED)?.[1].trim() ?? null : null;
}

function plain(text) {
  return text.replace(/[\u2018\u2019]/g, '\'').replace(/[ \t]+/g, ' ');
}

/**
 * @param {string} text
 * @returns {boolean} whether the text may ask for a person's acceptance, review, choice or approval
 */
export function asksForAcceptance(text) {
  let rest = plain(text).replace(NO_DEMAND, '').replace(WAIVER, '$1');
  return OTHER_SCRIPT.test(rest) || DEMAND.test(rest);
}

function quotesTask(card, basis) {
  let words = text => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  let quote = words(basis);
  // The default criterion only repeats the title.
  let criteria = (card.acceptanceCriteria ?? []).filter(item => !item.includes(card.title));
  return quote.length >= QUOTE_WORDS
    && [card.body ?? '', ...criteria].some(text => ` ${words(text).join(' ')} `.includes(` ${quote.join(' ')} `));
}

function auditIsOld(card) {
  let audit = independentAuditOf(card);
  return Boolean(audit?.scopeRevision) && audit.scopeRevision !== scopeRevision(card);
}

/**
 * @param {object} board
 * @param {any} board.stateGraph
 * @param {(card: object) => {basis?: string}|null} board.pendingResult
 * @param {(card: object) => boolean} board.unusedRoute
 * @param {(cardId: string) => object[]} board.childrenOf
 * @param {(cardId: string) => object[]} board.cardsBelow
 * @param {(card: object) => 'done'|'rejected'|null} board.closedAs
 * @param {(cardId: string) => {reason: string}|null} board.waitingOf
 * @param {(card: object) => string|null} board.splitRefusal
 * @param {(card: object) => {commits: string[], noCommit: boolean}|null} board.deliveryOf the reviewed decision of a closed card
 * @param {(card: object) => {commits: string[], noCommit: boolean}|null} board.taskDelivery what the whole task delivered
 * @param {(cardId: string) => object[]} board.runsOf
 * @param {() => object[]} board.history finished operations of this host, oldest first
 * @returns {(card: object) => string|null} why the result waits for the owner; null when nothing is left to accept
 */
export function createOwnerAcceptance(board) {
  let { stateGraph, closedAs, childrenOf } = board;

  function openRequest(card) {
    let { metadata = {} } = card;
    if (hasActiveEscalation(card) || metadata.orchestratorBlock || metadata.awaitingHuman || card.blockers?.length) return 'has an open question or stop';
    if (metadata.commitDecisionPending) return 'has an open commit decision';
    if (auditHolds(card) || auditIsOld(card)) return 'has no approved audit of its current state';
    if (metadata.humanAnswer || metadata.comments?.some(comment => comment.authorRole === 'human')) return 'has words of a person that the board cannot judge';
    if (openPreview(card)) return 'has a published preview to look at';
    let reviews = Object.values(stateGraph.get('reviewSets') ?? {}).filter(set => set.cardId === card.id);
    return reviews.length ? 'has a review by a person' : null;
  }

  function testGap(card, commits) {
    let record = stateGraph.get(`workflowChecks/${card.id}`);
    if (Object.values(record?.checks ?? {}).some(check => checkFailed(check) || check?.ok === false)) return 'has a failed check';
    if (!commits.length || card.metadata.testingDecision?.mode === 'none') return null;
    let commit = commits.at(-1);
    let run = commandRunOn(board.history(), {
      commit,
      argv: ['npm', 'test'],
    });
    if (run) return run.commit === commit && run.exitReason === 'success' && run.exitCode === 0 ? null : 'has a failed test run';
    let tests = {
      ...record,
      checks: {
        tests: record?.checks?.tests,
      },
    };
    let { artifactRevision } = card.metadata.commitDecision;
    let passed = auditEvidence(board.runsOf(card.id), tests, artifactRevision, card.id, true, scopeRevision(card))
      .some(item => item.source === 'verified_update' && item.passed);
    return passed ? null : 'has no recorded passed tests';
  }

  function deliveryGap(card) {
    let closed = closedAs(card);
    if (!closed) return 'is open';
    if (closed === 'rejected') return board.unusedRoute(card) ? null : 'was not delivered';
    let isSplit = childrenOf(card.id).length > 0;
    if (isSplit && board.splitRefusal(card)) return 'has no current audit of its parts';
    if (isSplit && !card.metadata.commitDecision) return testGap(card, []);
    let delivery = board.deliveryOf(card);
    if (!delivery) return 'has no delivery with a current independent audit';
    let push = stateGraph.get(`workflowBranchPushes/${card.id}`);
    if (push && push.state !== 'pushed' && !PUSH_NOT_REQUIRED.has(push.code)) return 'has a commit that is not pushed';
    return testGap(card, delivery.commits);
  }

  function gapBelow(card) {
    for (let child of board.cardsBelow(card.id)) {
      let gap = openRequest(child) ?? deliveryGap(child)
        ?? (asksForAcceptance([child.title, ...(child.acceptanceCriteria ?? [])].join('\n')) ? 'names acceptance, review or a decision' : null);
      if (gap) return `"${child.title}" ${gap}`;
    }
    return null;
  }

  return card => {
    let basis = board.pendingResult(card)?.basis;
    if (!basis) return 'MAIN did not state that no acceptance is required';
    if (asksForAcceptance([card.title, card.body ?? '', ...(card.acceptanceCriteria ?? [])].join('\n'))) return 'the task names acceptance, review or a decision, or its text cannot be checked';
    if (!quotesTask(card, basis)) return 'the stated basis is not in the task text';
    if (board.waitingOf(card.id)?.reason !== 'acceptance') return 'the card still waits for something else';
    let request = openRequest(card);
    if (request) return `the task ${request}`;
    let gap = gapBelow(card);
    if (gap) return gap;
    return board.taskDelivery(card)?.commits.length ? null : 'the task delivered no commit';
  };
}
