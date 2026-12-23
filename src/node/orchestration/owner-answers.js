// The owner's answers on a tracker row, relayed as replies on the board. The question may come from the card of the row
// or from one below it. The text is passed on as it is: the board reads no decision or permission out of it.
import { treePause } from './card-pause.js';
import { boardProgress, cardStatus } from '../tracker-queue/board-progress.js';
import { rollupTitle } from '../tracker-queue/tracker-reports.js';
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

  function askedAt(card) {
    return Math.max(service.cardWaiting(card.id)?.since ?? 0, card.metadata?.enteredColumnAt ?? 0);
  }

  // The cards of the task, by the links the board recorded: a card that only claims this parent gets no answer.
  function cardsAsking(card) {
    return service.openTaskCards(card.id).filter(asksOwner);
  }

  // The cards of the task, closed ones too, that the text names as the row's notification does: a line that was not there
  // before starts with the id or the title and a colon. A name two cards share is `clear` for neither.
  function namedCards(card, task, body, before) {
    let fields = Object.keys(task.fields ?? {}).map(name => `${name}: `);
    let linesOf = text => text.split('\n')
      .map(line => line.slice(fields.find(field => line.startsWith(field))?.length ?? 0).trim().toLowerCase());
    let old = new Set(linesOf(before ?? ''));
    let lines = linesOf(body).filter(line => !old.has(line));
    let cards = [card, ...service.cardsBelow(card.id)].map(item => ({
      id: item.id,
      names: [item.id, item.title, rollupTitle(item.title)].map(name => `${name}:`.toLowerCase())
        .filter(name => lines.some(line => line.startsWith(name))),
    })).filter(item => item.names.length);
    return {
      any: cards.length > 0,
      clear: cards.filter(item => item.names.some(name => !cards.some(other => other !== item && other.names.includes(name))))
        .map(item => item.id),
    };
  }

  // The text the row now holds in these fields. The context fields come first: an answer is usually there.
  function rowText(task, names) {
    return [...names].sort((a, b) => Number(contextFields.includes(b)) - Number(contextFields.includes(a)))
      .map(name => `\n${name}: ${String(task.fields?.[name] ?? '').trim() || '(empty)'}`).join('');
  }

  /**
   * @typedef {object} OwnerAnswer
   * @property {string} body
   * @property {string} replyId
   * @property {number} revision
   * @property {number} [at] when the answer was first seen
   * @property {string|null} [before] the text of the card before the answer; its lines name no card again. Null when it
   *   is unknown: then a name only keeps the answer from a card that is not named
   */

  /**
   * Give the owner's answer to the cards below that asked before it: the ones it names, else the only one. An answer that
   * names a card which asks nothing releases no other card.
   * @param {object} card the card of the row
   * @param {object} task
   * @param {OwnerAnswer} answer
   * @returns {{given: object[], waiting: object[]}} the cards that got it, and those that still wait
   */
  function answerBelow(card, task, { body, replyId, revision, at = Infinity, before = card.body ?? '' }) {
    let asking = cardsAsking(card);
    let older = asking.filter(item => askedAt(item) > 0 && askedAt(item) <= at);
    let onlyOne = older.length === 1 && !asksOwner(card);
    let named = namedCards(card, task, body, before);
    let given = [];
    if (!named.any) given = onlyOne ? older : [];
    else if (before !== null || onlyOne) given = older.filter(item => named.clear.includes(item.id));
    for (let item of given) {
      reply(item, body, `${replyId}:${item.id}`, trackerSource(task, revision), askedAt(item));
    }
    return {
      given,
      waiting: asking.filter(item => !given.includes(item)),
    };
  }

  function titles(cards) {
    return cards.map(item => `${item.id} ("${item.title}")`).join(', ');
  }

  /**
   * The owner's answer on the row of a card, for the card and the cards below it that it answers. The orchestrator of
   * the card reads who got it and who still waits.
   * @param {object} card
   * @param {object} task
   * @param {OwnerAnswer & {forAsking?: string}} answer `forAsking`: the text for the cards below, when the card has it
   */
  function relayAnswer(card, task, { forAsking, ...answer }) {
    let { given, waiting } = answerBelow(card, task, { ...answer, body: forAsking ?? answer.body });
    let note = given.length
      ? `\n\nThe host gave this answer to the cards that asked: ${titles(given)}. Their orchestrators continue there.` : '';
    if (waiting.length) {
      note += `\n\nThese cards below still wait for the owner: ${titles(waiting)}. `
        + 'The owner answers one of them with a new line on the row that starts with its title and a colon.';
    }
    reply(card, answer.body + note, answer.replyId, trackerSource(task, answer.revision), null);
  }

  // A reply wakes the orchestrator of its card once per reply id.
  function reply(card, body, replyId, source, questionAt) {
    let result = service.replyToCard({
      boardId: card.boardId,
      cardId: card.id,
      body,
      replyId,
      source,
      askedAt: questionAt,
    }, context);
    if (result.ok === false) throw new Error(result.reason ?? result.error ?? 'reply refused');
  }

  return {
    answerBelow,
    cardsAsking,
    hasLiveRun,
    needsAnswer,
    relayAnswer,
    rowText,
    unreadReplies,
  };
}
