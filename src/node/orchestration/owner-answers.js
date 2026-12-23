// The owner's answers on a tracker row, relayed as replies on the board. The question may come from the card of the row
// or from one below it. The text is passed on as it is: the board reads no decision or permission out of it.
import { treePause } from './card-pause.js';
import { eventRecords, journalEventId, journalEvents } from './orchestration-journal.js';
import { boardProgress, cardStatus } from '../tracker-queue/board-progress.js';
import { rollupTitle } from '../tracker-queue/tracker-reports.js';
import { RUNNING_RUN_STATUSES } from '../workflow-run-liveness.js';

const RECIPIENTS = 'answer_recipients';

/**
 * How an answer names the row and the revision it comes from.
 * @param {object} task
 * @param {number} revision
 * @returns {string}
 */
export function answerPrefix(task, revision) {
  return `Tracker owner response on row ${task.rowKey} (revision ${revision})`;
}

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
  let { orchestration } = service;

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

  // The card itself is parked with a question to the owner that no reply has answered yet, also while it is paused.
  function hasQuestion(card) {
    if (unreadReplies(card).length) return false;
    let column = service.ensureBoard(card.boardId).columns?.find(item => item.id === card.columnId);
    return cardStatus(service, card, column).report.kind === 'decision';
  }

  // No card takes an answer during a pause.
  function asksOwner(card) {
    return hasQuestion(card) && !treePause(card, cardOrNull);
  }

  function askedAt(card) {
    return Math.max(service.cardWaiting(card.id)?.since ?? 0, card.metadata?.enteredColumnAt ?? 0);
  }

  // The cards of the task, by the links the board recorded: a card that only claims this parent gets no answer.
  function cardsAsking(card) {
    return service.openTaskCards(card.id).filter(asksOwner);
  }

  // The lines of a text without the name of the row field they stand in.
  function linesOf(task, text) {
    let fields = Object.keys(task.fields ?? {}).map(name => `${name}: `);
    return text.split('\n')
      .map(line => line.slice(fields.find(field => line.startsWith(field))?.length ?? 0).trim())
      .filter(Boolean);
  }

  // The lines the row holds in these fields now. Only they count as the owner's word.
  function rowLines(task, names) {
    return names.flatMap(name => linesOf(task, String(task.fields?.[name] ?? '')));
  }

  function stands(task, names, lines) {
    let present = new Set(rowLines(task, names));
    return lines.some(line => present.has(line));
  }

  // The cards of the task, closed ones too, that the lines name as the row's notification does: a line starts with the
  // id or the title and a colon. A name two cards share is `clear` for neither.
  function namedCards(card, lines) {
    let cards = [card, ...service.cardsBelow(card.id)].map(item => {
      let names = [item.id, item.title, rollupTitle(item.title)].map(name => `${name}:`.toLowerCase());
      return {
        id: item.id,
        names,
        lines: lines.filter(line => names.some(name => line.toLowerCase().startsWith(name))),
      };
    }).filter(item => item.lines.length);
    let namedOnlyBy = (item, line) => item.names.some(name => line.toLowerCase().startsWith(name)
      && !cards.some(other => other !== item && other.names.includes(name)));
    return {
      lines: cards.flatMap(item => item.lines),
      clear: new Map(cards.map(item => [item.id, item.lines.filter(line => namedOnlyBy(item, line))])),
    };
  }

  // The text the row now holds in these fields. The context fields come first: an answer is usually there.
  function rowText(task, names) {
    return [...names].sort((a, b) => Number(contextFields.includes(b)) - Number(contextFields.includes(a)))
      .map(name => `\n${name}: ${String(task.fields?.[name] ?? '').trim() || '(empty)'}`).join('');
  }

  /**
   * @typedef {object} OwnerAnswer
   * @property {string[]} fields the row fields the owner changed; none for an answer by status alone
   * @property {string|null} [status] the text for a status that is an answer without any new line in the fields
   * @property {boolean} [forCard] the text also answers the card of the row
   * @property {boolean} [superseded] a text written during a pause decides, not the status
   * @property {string} replyId
   * @property {number} revision
   * @property {number} [at] when the answer was first seen
   */

  /**
   * @typedef {object} AnswerRecord
   * @property {string} replyId
   * @property {number} revision
   * @property {number|null} at
   * @property {string[]} fields
   * @property {string[]} lines the new lines of the text; a cleared text has none and answers nobody
   * @property {string[]} naming those that name a card of the task
   * @property {boolean} held the card of the row is paused and gets the text later
   * @property {boolean} superseded
   * @property {{cardId: string, askedAt: number, lines: string[], named: boolean}[]} given
   */

  /**
   * Decide which cards below the owner's answer is for, once per reply id: those that asked before it and that it names,
   * else the only one that asks. An answer that names a card which asks nothing goes to no other card. The decision is
   * kept in the journal before the text of the card changes, so a repeated event finds the same cards. It keeps the new
   * lines only to compare them with the row at the delivery.
   * @param {object} card the card of the row
   * @param {object} task
   * @param {OwnerAnswer} answer
   * @returns {AnswerRecord}
   */
  function recipientsOf(card, task, { fields, status = null, forCard = false, superseded = false, replyId, revision, at = Infinity }) {
    let id = journalEventId('decision', `${RECIPIENTS}:${card.id}:${replyId}`);
    let decided = orchestration.journalEvent(id);
    if (decided) return eventRecords(decided, RECIPIENTS)[0];
    let old = new Set(linesOf(task, card.body ?? ''));
    let lines = rowLines(task, fields).filter(line => !old.has(line));
    let named = namedCards(card, lines);
    let asking = service.openTaskCards(card.id).filter(hasQuestion)
      .filter(item => askedAt(item) > 0 && askedAt(item) <= at);
    let given = [];
    if (named.lines.length) given = asking.filter(item => named.clear.get(item.id)?.length);
    else if (asking.length === 1 && !hasQuestion(card) && (lines.length || (status && !superseded && asksOwner(asking[0])))) {
      given = asking;
    }
    let record = {
      type: RECIPIENTS,
      replyId,
      revision,
      at: Number.isFinite(at) ? at : null,
      fields,
      lines,
      naming: named.lines,
      held: forCard && lines.length > 0 && Boolean(treePause(card, cardOrNull)),
      superseded,
      given: given.map(item => ({
        cardId: item.id,
        askedAt: askedAt(item),
        lines: named.clear.get(item.id) ?? lines,
        named: named.lines.length > 0,
      })),
    };
    orchestration.record({
      id,
      eventType: 'decision',
      boardId: card.boardId,
      cardId: card.id,
      reason: `The owner's text goes to ${given.map(item => item.id).join(', ') || 'no card below'}.`,
      records: [record],
    });
    return record;
  }

  // The answer as the row states it now, or null when nothing of it stands there any more.
  function presentAnswer(task, record, status) {
    if (!record.lines.length) return status ?? null;
    return stands(task, record.fields, record.lines) ? editedText(task, record.revision, record.fields) : null;
  }

  function editedText(task, revision, fields) {
    return `${answerPrefix(task, revision)}: the task was updated (${fields.join(', ')}).${rowText(task, fields)}`;
  }

  /**
   * Give the owner's answer to the cards below it is for. A paused card gets it when its pause ends.
   * @param {object} card the card of the row
   * @param {object} task
   * @param {OwnerAnswer} answer
   * @returns {{given: object[], waiting: object[]}} the cards that got it, and those that still wait
   */
  function answerBelow(card, task, answer) {
    let given = [];
    let record = recipientsOf(card, task, answer);
    let text = presentAnswer(task, record, answer.status);
    for (let { cardId, askedAt: questionAt, lines } of text ? record.given : []) {
      let item = cardOrNull(cardId);
      if (!item || treePause(item, cardOrNull) || (lines.length && !stands(task, record.fields, lines))) continue;
      // A question asked after the decision waits for its own answer.
      if (asksOwner(item) && askedAt(item) > questionAt) continue;
      reply(item, text, `${record.replyId}:${item.id}`, trackerSource(task, record.revision), questionAt);
      given.push(item);
    }
    return {
      given,
      waiting: cardsAsking(card),
    };
  }

  /**
   * What the owner wrote for cards that were paused then and wait for it now. A text counts only while the row holds it.
   * All cards are chosen before the first one gets its answer.
   * @param {object} card the card of the row
   * @param {object} task
   * @param {string} [exceptReplyId] an answer that is being given now, by its own way
   * @returns {{below: {item: object, records: AnswerRecord[], questionAt: number}[], forCard: AnswerRecord[], withdrawn: boolean, decides: boolean}}
   *   `records`: the decision that chose the card and the later ones, newest first; `withdrawn`: a card asks on, and the
   *   text it was to get is gone; `decides`: this text, or its withdrawal, counts and not a new status
   */
  function heldAnswers(card, task, exceptReplyId) {
    let records = journalEvents(orchestration.stateGraph)
      .filter(event => event.cardId === card.id)
      .flatMap(event => eventRecords(event, RECIPIENTS).map(item => ({
        ...item,
        at: item.at ?? event.createdAt,
      })))
      .filter(record => record.replyId !== exceptReplyId)
      .reverse();
    let held = {
      below: [],
      forCard: [],
      withdrawn: false,
      decides: false,
    };
    if (!records.length || treePause(card, cardOrNull)) return held;
    let present = (record, lines) => stands(task, record.fields, lines);
    for (let item of cardsAsking(card)) {
      let questionAt = askedAt(item);
      let chosen = records.map((record, index) => ({
        record,
        later: records.slice(0, index + 1),
        given: record.given.find(entry => entry.cardId === item.id && entry.lines.length),
      })).filter(({ record, given }) => given && record.at >= questionAt);
      let found = chosen.find(({ record, later, given }) => present(record, given.lines)
        && (given.named || !later.some(entry => present(entry, entry.naming))));
      if (found) {
        held.below.push({
          item,
          records: found.later,
          questionAt,
        });
      } else if (chosen.length) held.withdrawn = true;
    }
    let forCard = records.filter(record => record.held && (!asksOwner(card) || record.at >= askedAt(card)));
    let last = forCard.findIndex(record => present(record, record.lines));
    if (last >= 0) held.forCard = forCard.slice(0, last + 1);
    else if (forCard.length && asksOwner(card)) held.withdrawn = true;
    held.decides = held.withdrawn || held.below.length > 0 || held.forCard.length > 0;
    return held;
  }

  /**
   * Give the held answers to their cards.
   * @param {object} card
   * @param {object} task
   * @param {ReturnType<typeof heldAnswers>} [held]
   * @returns {object[]} the cards below that got one
   */
  function giveHeldAnswers(card, task, held = heldAnswers(card, task)) {
    let textOf = records => editedText(task, records[0].revision, [...new Set(records.flatMap(record => record.fields))]);
    for (let { item, records, questionAt } of held.below) {
      reply(item, textOf(records), `${records.at(-1).replyId}:${item.id}`, trackerSource(task, records[0].revision), questionAt);
    }
    let given = held.below.map(({ item }) => item);
    if (held.forCard.length) {
      let [{ replyId, revision }] = held.forCard;
      reply(card, textOf(held.forCard) + relayNote({
        given,
        waiting: cardsAsking(card),
      }), replyId, trackerSource(task, revision), null);
    }
    return given;
  }

  /**
   * What the row and the journal say about an answer for the cards below.
   * @param {{given: object[], waiting: object[]}} answered
   * @returns {string}
   */
  function answerNote({ given, waiting }) {
    return (given.length ? ` The text also went to the cards that asked: ${titles(given)}.` : '')
      + (waiting.length ? ` Still waiting for the owner: ${titles(waiting)}.` : '');
  }

  function titles(cards) {
    return cards.map(item => `${item.id} ("${item.title}")`).join(', ');
  }

  // What the orchestrator of the row's card reads about the cards below.
  function relayNote({ given, waiting }) {
    let note = given.length
      ? `\n\nThe host gave this answer to the cards that asked: ${titles(given)}. Their orchestrators continue there.` : '';
    if (waiting.length) {
      note += `\n\nThese cards below still wait for the owner: ${titles(waiting)}. `
        + 'The owner answers one of them with a new line on the row that starts with its title and a colon.';
    }
    return note;
  }

  /**
   * The owner's answer on the row of a card, for the card and the cards below it that it answers. The orchestrator of
   * the card reads who got it and who still waits. A text for a paused card waits for the end of the pause.
   * @param {object} card
   * @param {object} task
   * @param {OwnerAnswer} answer
   */
  function relayAnswer(card, task, answer) {
    let record = recipientsOf(card, task, {
      ...answer,
      forCard: true,
    });
    let below = answerBelow(card, task, answer);
    let text = presentAnswer(task, record, answer.status);
    if (text && !record.held) reply(card, text + relayNote(below), answer.replyId, trackerSource(task, answer.revision), null);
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
    answerNote,
    giveHeldAnswers,
    hasLiveRun,
    heldAnswers,
    needsAnswer,
    recipientsOf,
    relayAnswer,
  };
}
