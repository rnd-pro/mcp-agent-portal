import { batchMessageText, roundMarker, roundSectionText } from './review-round-text.js';
import { currentRound, reviewError, reviewSetSummary } from './review-store.js';

// Round submit (owner decisions D6 and D3): one batch message to the card through the board's card reply, the round
// closed with the head of every entry, the next round opened, then the round section published to the review record.
// No turn reads a closed card, so there the batch is only a comment and the section says that it was not delivered.
// A refused delivery leaves the round open; a failed publication does not, and a retry publishes it once.

export const REVIEW_DECISIONS = [
  'changes_requested',
  'approved',
];

const RUNS_IN_RECORD = 5;

/**
 * @param {object} context
 * @param {any} context.stateGraph
 * @param {ReturnType<typeof import('./review-store.js').createReviewStore>} context.store
 * @param {(id: string) => object} context.load
 * @param {(id: string) => Promise<object>} context.describe
 * @param {(cardId: string|null) => object|null} context.cardOf
 * @param {import('./review-store.js').ReviewBoard} context.board
 * @param {{ documentFor: (card: object|null) => string|null, publish: (input: object) => Promise<object> }} context.publisher
 * @param {() => number} context.now
 */
export function createRoundOperations({ stateGraph, store, load, describe, cardOf, board, publisher, now }) {
  function runsOf(cardId) {
    if (!cardId) return [];
    return Object.values(stateGraph.get('workflowRuns') ?? {})
      .filter((run) => run?.cardId === cardId)
      .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
      .slice(0, RUNS_IN_RECORD)
      .map((run) => ({
        id: run.id,
        model: run.routing?.model ?? null,
        status: run.status ?? null,
      }));
  }

  async function roundTexts(set, decision) {
    if (!REVIEW_DECISIONS.includes(decision)) throw reviewError(`Unknown decision: ${decision}`);
    let listing = await describe(set.id);
    let round = currentRound(set);
    let hidden = {
      total: 0,
      generated: 0,
      dependency: 0,
      build: 0,
    };
    for (let entry of listing.entries) {
      for (let key of Object.keys(hidden)) hidden[key] += entry.hidden[key];
    }
    let draft = {
      number: round.number,
      decision,
      submittedAt: now(),
      findings: set.comments.filter((comment) => comment.round === round.number && comment.state !== 'resolved'),
      resolved: set.comments.filter((comment) => comment.resolvedRound === round.number),
      coverage: {
        viewed: listing.progress.viewed,
        total: listing.progress.total,
        hidden,
      },
    };
    let repos = listing.entries.map((entry) => ({
      label: entry.kind === 'worktree' ? `${entry.label} (working tree, provenance unknown)` : entry.label,
      base: entry.base,
      head: entry.head,
      included: entry.commits.filter((commit) => commit.included).map((commit) => commit.short),
      excluded: entry.commits.filter((commit) => !commit.included).map((commit) => ({
        short: commit.short,
        reason: commit.reason,
      })),
      nested: entry.kind === 'submodule',
    }));
    return {
      draft,
      repos,
      heads: Object.fromEntries(listing.entries.map((entry) => [entry.id, entry.head])),
      message: batchMessageText(draft),
    };
  }

  function sectionOf(set, texts, delivery) {
    return roundSectionText({
      setId: set.id,
      card: set.cardId ? {
        id: set.cardId,
        title: set.title,
      } : null,
      round: texts.draft,
      repos: texts.repos,
      runs: runsOf(set.cardId),
      delivery,
    });
  }

  function deliveryTo(set, decision) {
    let refusal = set.cardId ? board.closedCardRefusal(set.cardId) : null;
    return {
      cardId: set.cardId,
      commentId: null,
      cardClosed: Boolean(refusal),
      // An approval asks for no work, so only requested changes need another place.
      redirect: decision === 'changes_requested' ? refusal?.error ?? null : null,
    };
  }

  /**
   * The texts a submit would send and publish, for the submit dialog.
   * @param {string} id
   * @param {{ decision: string }} input
   */
  async function previewRound(id, { decision }) {
    let set = load(id);
    let texts = await roundTexts(set, decision);
    return {
      round: texts.draft.number,
      message: texts.message,
      section: sectionOf(set, texts, deliveryTo(set, decision)),
      documentId: publisher.documentFor(cardOf(set.cardId)),
    };
  }

  async function publishRound(set, round) {
    let result = await publisher.publish({
      documentId: publisher.documentFor(cardOf(set.cardId)),
      marker: roundMarker(set.id, round.number),
      text: round.section,
    });
    round.publication = {
      ...result,
      attempts: (round.publication?.attempts ?? 0) + 1,
      at: now(),
    };
  }

  /**
   * @param {string} id
   * @param {{ decision: string }} input
   * @param {{ principal?: object, proxyManager?: any }} context the person's identity for the card reply
   */
  function submitRound(id, { decision }, context = {}) {
    return store.exclusive(id, async () => {
      let set = load(id);
      let texts = await roundTexts(set, decision);
      let delivery = deliveryTo(set, decision);
      if (set.cardId) {
        let message = {
          cardId: set.cardId,
          body: texts.message,
        };
        let reply = delivery.cardClosed ? await board.addCardComment(message, context) : await board.replyToCard({
          ...message,
          resolve: false,
        }, context);
        if (!reply?.ok) throw reviewError(`The batch was not delivered to the card: ${reply?.error ?? 'refused'}`, 'not_delivered');
        delivery.commentId = reply.comment?.id ?? null;
      }
      let round = currentRound(set);
      Object.assign(round, {
        status: 'submitted',
        decision,
        submittedAt: texts.draft.submittedAt,
        heads: texts.heads,
        coverage: texts.draft.coverage,
        findings: texts.draft.findings.map((comment) => comment.id),
        resolved: texts.draft.resolved.map((comment) => comment.id),
        delivery,
        section: sectionOf(set, texts, delivery),
        publication: null,
      });
      set.rounds.push({
        number: round.number + 1,
        status: 'open',
        openedAt: now(),
        startHeads: texts.heads,
      });
      store.save(set);
      await publishRound(set, round);
      return reviewSetSummary(store.save(set));
    });
  }

  /**
   * Publishes a submitted round that is not published yet; a published round is left as it is.
   * @param {string} id
   * @param {{ round: number }} input
   */
  function retryPublication(id, { round: number }) {
    return store.exclusive(id, async () => {
      let set = load(id);
      let round = set.rounds.find((item) => item.number === Number(number));
      if (!round || round.status !== 'submitted') throw reviewError(`Round ${number} is not submitted.`, 'not_found');
      if (round.publication?.status === 'published') return reviewSetSummary(set);
      await publishRound(set, round);
      return reviewSetSummary(store.save(set));
    });
  }

  return {
    previewRound,
    submitRound,
    retryPublication,
  };
}
