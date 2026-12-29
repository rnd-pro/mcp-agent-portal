// What a MAIN card waits for while its child cards work, and when its result is ready for the owner. A child that
// decomposed further stands for the cards below it. MAIN is woken for a child that closed, stopped or asks, not
// for every stage a child completes; its card stays open until the owner accepts the result.
import { hasActiveEscalation } from '../../iso/workflow-board.js';
import { auditHolds } from '../owner-controls/independent-audit.js';
import { boundedAnswer, decidingTurn } from '../run-answer-turns.js';
import { isOrchestratorRun } from '../workflow-orchestrator-return.js';
import { lastWorkflowResult } from '../workflow-run-markers.js';

const SUMMARY_LIMIT = 3_500;
const WAIT_LINE = /^[ \t]*WAIT_FOR[ \t]*:/m;
const CONTROL_LINES = /^[ \t]*WORKFLOW_RESULT[ \t]*:.*$/gm;

/**
 * What proves that an open card goes on without MAIN. A state nobody foresaw proves nothing.
 * @typedef {object} Progress
 * @property {'works'|'person'|'gap'|null} proof `person`: a person paused it or has its open question on the row;
 *   `gap`: it changed a short time ago, which only delays the question
 * @property {object[]} [upstream] the cards it waits for, or the `Progress` with a title of one that proves nothing
 * @property {boolean} [technical] the row already names the remedy and its actor
 * @property {boolean} [anyUpstream] one of them is enough
 * @property {string} [reason] the best known reason of its rest
 */

/**
 * @param {object} board
 * @param {(cardId: string) => object[]} board.childrenOf
 * @param {(cardId: string) => object[]} board.runsOf oldest first
 * @param {(card: object) => boolean} board.isMain
 * @param {(card: object) => 'done'|'rejected'|null} board.closedAs
 * @param {(card: object) => boolean} board.asksOwner the card rests in the decision lane
 * @param {(cardId: string) => boolean} board.auditPassed
 * @param {(card: object) => number|null} board.revisionOf the input revision the card's work must match
 * @param {(card: object) => Progress} board.progressOf
 */
export function createMainResults({ childrenOf, runsOf, isMain, closedAs, asksOwner, auditPassed, revisionOf, progressOf }) {
  function lastTurn(card) {
    return runsOf(card.id).filter(isOrchestratorRun).at(-1) ?? null;
  }

  // The cards that carry the work below a card.
  function workBelow(card, seen = new Set([card.id])) {
    return childrenOf(card.id).filter(child => !seen.has(child.id)).flatMap(child => {
      seen.add(child.id);
      let below = closedAs(child) ? workBelow(child, seen) : [];
      return below.length ? below : [child];
    });
  }

  function isOpen(child) {
    return !closedAs(child) || workBelow(child).some(card => !closedAs(card));
  }

  // When a card last closed, stopped or asked; null while its own orchestrator carries it on. A question counts from
  // when it was asked: the later move into the decision lane is no news.
  function changedAt(card) {
    let { enteredColumnAt, orchestratorBlock, escalation } = card.metadata ?? {};
    if (closedAs(card)) return enteredColumnAt ?? card.updatedAt;
    let askedAt = hasActiveEscalation(card) && escalation.kind === 'needs_human' ? escalation.lastAt ?? card.updatedAt : null;
    if (asksOwner(card)) return askedAt ?? enteredColumnAt ?? card.updatedAt;
    // A technical stop already has an actor and a wake condition. It cannot re-enter a failed MAIN.
    return orchestratorBlock && orchestratorBlock.cause !== 'run_recovery' ? orchestratorBlock.at : askedAt;
  }

  function isRejected(child) {
    return closedAs(child) === 'rejected' && !isOpen(child);
  }

  // A child outcome that no turn of MAIN has read. The work below a rejected child does not show when the child itself
  // was rejected.
  function hasUnreadOutcome(card) {
    let since = lastTurn(card)?.startedAt ?? 0;
    return [...workBelow(card), ...childrenOf(card.id).filter(isRejected)].some(child => {
      if (card.metadata?.executionChildren && closedAs(child) === 'done') return false;
      let at = changedAt(child);
      return at !== null && at > since;
    });
  }

  function isDelivered(child) {
    if (closedAs(child) !== 'done' || auditHolds(child)) return false;
    let below = childrenOf(child.id);
    return below.every(isDelivered) && (below.length > 0 || auditPassed(child.id));
  }

  // The children that keep a result from the owner. A rejected child does not once another one was delivered.
  function blockingChildren(card) {
    let children = childrenOf(card.id);
    let undelivered = children.filter(child => !isDelivered(child));
    return undelivered.length < children.length ? undelivered.filter(child => !isRejected(child)) : undelivered;
  }

  // A completed orchestrator turn can discard an unused route. A cancellation by the owner,
  // a branch that produced work and an incomplete history still belong in the summary.
  function unusedRoute(child) {
    let { resolution, implementedByAgents, commitDecision, independentAudit, publication } = child.metadata ?? {};
    if (resolution?.status !== 'rejected' || resolution.by !== 'daemon' || !Number.isFinite(resolution.at)) return false;
    if (childrenOf(child.id).length || implementedByAgents?.length || commitDecision || publication?.commits?.length
      || independentAudit || auditPassed(child.id)) return false;
    let runs = runsOf(child.id);
    let last = runs.at(-1);
    return last?.status === 'completed' && last.completedAt === resolution.at && runs.every(isOrchestratorRun);
  }

  function rejectedNote(children) {
    let titles = children.filter(child => isRejected(child) && !unusedRoute(child)).map(child => `"${child.title}"`);
    return titles.length ? `Closed as rejected, not delivered: ${titles.join(', ')}.\n\n` : '';
  }

  // The progress of a card or of the work below it. A card reached again while it is judged proves nothing.
  function progressWithBelow(card, seen) {
    if (seen.has(card.id)) return seen.get(card.id);
    let result = {
      proof: null,
      title: card.title,
      circle: true,
    };
    seen.set(card.id, result);
    let own = closedAs(card) ? { proof: null } : progressOf(card);
    let upstream = (own.upstream ?? []).map(item => 'proof' in item ? item : progressWithBelow(item, seen));
    let held = upstream.find(item => !item.proof);
    let released = own.anyUpstream || held === undefined ? upstream.find(item => item.proof) : null;
    let below = own.proof || released ? [] : childrenOf(card.id).filter(isOpen).map(child => progressWithBelow(child, seen));
    let proven = own.proof ? own : released ?? ['works', 'gap', 'person'].flatMap(proof => below.filter(item => item.proof === proof))[0];
    if (proven) {
      return Object.assign(result, {
        proof: proven.proof,
        circle: false,
      });
    }
    if (closedAs(card)) return Object.assign(result, below[0]);
    let root = held && !held.circle ? held.root ?? held : null;
    return Object.assign(result, {
      reason: root ? `It waits for "${root.title}", which cannot go on: ${root.reason}`
        : held ? `It waits for "${held.title}" in a circle of cards that wait for each other.` : own.reason,
      technical: Boolean(root?.technical || own.technical),
      circle: Boolean(held?.circle),
      root,
    });
  }

  // The open child cards a finished turn of MAIN left, once it has read every outcome and the newest input.
  function openChildren(card) {
    if ((!isMain(card) && !card.metadata?.executionChildren) || card.metadata?.orchestratorTurn || card.recoveryFlags?.includes('needs_resume')) return [];
    let turn = lastTurn(card);
    if (turn?.status !== 'completed' || (turn.inputRevision ?? null) !== revisionOf(card)) return [];
    let open = childrenOf(card.id).filter(isOpen);
    return open.length && !hasUnreadOutcome(card) ? open : [];
  }

  /**
   * How a MAIN card rests on its open child cards, or null. It waits while one of them works, or while every one waits
   * for a person: `goesOn`. Otherwise `stops` are the ones without proof: MAIN has read all news, so only the owner
   * can go on.
   * @param {object} card
   * @returns {{at: number, titles: string[], goesOn: boolean, stops: Array<{title: string, reason: string}>}|null}
   */
  function childRest(card) {
    let open = openChildren(card);
    if (!open.length) return null;
    let seen = new Map([[card.id, {
      proof: null,
      title: card.title,
      circle: true,
    }]]);
    let progress = open.map(child => progressWithBelow(child, seen));
    let goesOn = progress.some(item => item.proof === 'works') || progress.every(item => item.proof === 'person');
    return {
      at: lastTurn(card).completedAt,
      titles: open.map(child => child.title),
      goesOn,
      // A known technical stop already has an actor and a remedy on the row. Age alone
      // does not turn it into an owner decision.
      stops: goesOn || progress.some(item => item.proof === 'gap') ? []
        : progress.filter(item => !item.proof && !item.technical),
    };
  }

  /**
   * The result a finished turn leaves for the owner, or null: MAIN reported `completed` without a wait, after it
   * could read the outcome of every child, and every child was delivered with a passed audit. Children closed as
   * rejected are allowed beside a delivered one. The summary names them except for unused routes.
   * @param {object} card
   * @param {object} run
   * @param {string|null} answer
   * @param {number} at
   * @returns {{runId: string, revision: number|null, summary: string, at: number}|null}
   */
  function resultOf(card, run, answer, at) {
    let text = decidingTurn(answer);
    if (!isMain(card) || lastWorkflowResult(text) !== 'completed' || WAIT_LINE.test(text)) return null;
    let children = childrenOf(card.id);
    if (!children.length || blockingChildren(card).length || hasUnreadOutcome(card)) return null;
    let revision = revisionOf(card);
    if ((run.inputRevision ?? null) !== revision) return null;
    return {
      runId: run.id,
      revision,
      summary: rejectedNote(children) + boundedAnswer(text.replace(CONTROL_LINES, '').trim(), SUMMARY_LIMIT),
      at,
    };
  }

  /**
   * The result that waits for the owner's acceptance. A newer turn, a newer input revision, a reopened
   * child or a child outcome the turn could not read ends it.
   * @param {object} card
   * @returns {{runId: string, revision: number|null, summary: string, at: number}|null}
   */
  function pendingResult(card) {
    let result = card.metadata?.awaitingAcceptance;
    if (!result || closedAs(card) || !isMain(card)) return null;
    let current = lastTurn(card)?.id === result.runId && result.revision === revisionOf(card)
      && !blockingChildren(card).length && !hasUnreadOutcome(card);
    return current ? result : null;
  }

  /**
   * A closed child that keeps the result from the owner, for the reason of a stop.
   * @param {object} card
   * @returns {object|null}
   */
  function undeliveredChild(card) {
    if (!isMain(card)) return null;
    return blockingChildren(card).find(child => !isOpen(child)) ?? null;
  }

  return {
    childRest,
    hasUnreadOutcome,
    isOpen,
    pendingResult,
    resultOf,
    undeliveredChild,
    workBelow,
  };
}
