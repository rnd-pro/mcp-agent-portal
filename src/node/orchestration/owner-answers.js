// The owner's answers on a tracker row, relayed as replies on the board. The question may come from the card of the row
// or from one below it. The text is passed on as it is: the board reads no decision or permission out of it.
import { treePause } from './card-pause.js';
import { boardProgress, cardStatus } from '../tracker-queue/board-progress.js';
import { RUNNING_RUN_STATUSES } from '../workflow-run-liveness.js';

/**
 * @param {object} options
 * @param {object} options.service the workflow board service
 * @param {object} options.context the principal context MAIN acts with
 * @param {string[]} options.contextFields
 * @param {(cardId: string) => object|null} options.cardOrNull
 * @param {(task: object, revision: number) => string} options.trackerSource
 */
export function createOwnerAnswers({
  service,
  context,
  contextFields,
  cardOrNull,
  trackerSource,
}) {
  function hasLiveRun(card) {
    return service.getRunsForCard(card.id).some(run => RUNNING_RUN_STATUSES.has(run.status));
  }

  function unreadReplies(card) {
    return (card.metadata?.returns ?? []).filter(item => item.payload?.commentId && !item.consumedAt);
  }

  // The card or one below it waits for the owner's decision, no run of the card is live, and no reply is already on
  // its way to the orchestrator.
  function needsAnswer(card) {
    if (hasLiveRun(card) || unreadReplies(card).length) return false;
    let board = service.ensureBoard(card.boardId);
    let column = board.columns?.find(item => item.id === card.columnId);
    return boardProgress(service, card, board, column).report?.kind === 'decision';
  }

  // The card itself is parked with a question to the owner that no reply has answered yet.
  function asksOwner(card) {
    if (unreadReplies(card).length || treePause(card, cardOrNull)) return false;
    let column = service.ensureBoard(card.boardId).columns?.find(item => item.id === card.columnId);
    return cardStatus(service, card, column).report.kind === 'decision';
  }

  function cardsAsking(card) {
    return service.cardsBelow(card.id, { open: true }).filter(asksOwner);
  }

  function askedBefore(card, at) {
    let asked = Math.max(service.cardWaiting(card.id)?.since ?? 0, card.metadata?.enteredColumnAt ?? 0);
    return asked > 0 && asked <= at;
  }

  // The text the row now holds in these fields. The context fields come first: an answer is usually there.
  function rowText(task, names) {
    return [...names].sort((a, b) => Number(contextFields.includes(b)) - Number(contextFields.includes(a)))
      .map(name => `\n${name}: ${String(task.fields?.[name] ?? '').trim() || '(empty)'}`).join('');
  }

  /**
   * The owner's answer on the row of a card. It goes to the card, and also to the one open card below it that waits
   * for the owner since before the answer. With several of them, or when the card asks itself, nobody but the
   * orchestrator of the card can tell which question was meant, so it alone gets the answer with their names.
   * @param {object} card
   * @param {object} task
   * @param {object} answer
   * @param {string} answer.body
   * @param {string} [answer.forAsking] the answer for the card below, when the card already has it
   * @param {string} answer.replyId
   * @param {number} answer.revision
   * @param {number} [answer.at] when the answer was first seen
   */
  function relayAnswer(card, task, { body, forAsking = body, replyId, revision, at = Infinity }) {
    let source = trackerSource(task, revision);
    let asking = cardsAsking(card);
    let [only] = asking;
    let note = '';
    if (asking.length === 1 && !asksOwner(card) && askedBefore(only, at)) {
      reply(only, forAsking, `${replyId}:${only.id}`, source);
      note = `\n\nThe host gave this answer to card ${only.id} ("${only.title}"), which asked. Its orchestrator continues there.`;
    } else if (asking.length) {
      note = '\n\nThe host gave this answer to no other card. These cards below still wait for the owner: '
        + `${asking.map(item => `${item.id} ("${item.title}")`).join(', ')}.`;
    }
    reply(card, body + note, replyId, source);
  }

  // A reply wakes the orchestrator of its card once per reply id.
  function reply(card, body, replyId, source) {
    let result = service.replyToCard({
      boardId: card.boardId,
      cardId: card.id,
      body,
      replyId,
      source,
    }, context);
    if (result.ok === false) throw new Error(result.reason ?? result.error ?? 'reply refused');
  }

  return {
    cardsAsking,
    hasLiveRun,
    needsAnswer,
    relayAnswer,
    rowText,
    unreadReplies,
  };
}
