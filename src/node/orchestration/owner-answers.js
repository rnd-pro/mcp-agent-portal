// The owner's answers on a tracker row, relayed as replies on the board. The question may come from the card of the row
// or from one below it. The text is passed on as it is: the board reads no decision or permission out of it.
import crypto from 'node:crypto';

import { treePause } from './card-pause.js';
import { isKeptReply } from './card-replies.js';
import { eventRecords, journalEventId, journalEvents } from './orchestration-journal.js';
import { boardProgress, cardStatus } from '../tracker-queue/board-progress.js';
import { rollupTitle } from '../tracker-queue/tracker-reports.js';
import { isRunWorking } from '../workflow-run-end.js';

const QUESTION = 'owner_question';
const DECISION = 'owner_answer';
// Starts the lines of a relayed row that the owner wrote since the question.
export const NEW_LINES = 'New since the question was shown:\n';
const WHOLE_ROW = 'The whole row as it is now, older text included:';

function hash(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/**
 * The lines a row's input has now and did not have when a question was shown. Lines are counted, so a repeated line is
 * a new one; the order, the field and the whitespace of the text make no difference.
 * @param {{text: string, lines: string[]}} shown
 * @param {{text: string, lines: {text: string, hash: string}[]}} input
 * @returns {string[]}
 */
function addedLines(shown, input) {
  if (shown.text === input.text) return [];
  let left = new Map();
  for (let line of shown.lines) left.set(line, (left.get(line) ?? 0) + 1);
  return input.lines.filter(line => {
    let count = left.get(line.hash) ?? 0;
    if (count) left.set(line.hash, count - 1);
    return !count;
  }).map(line => line.text);
}

/**
 * @param {object} options
 * @param {object} options.service the workflow board service
 * @param {object} options.context the principal context MAIN acts with
 * @param {(task: object) => [string, string][]} options.rowInput the input fields of a row, with their names
 * @param {(cardId: string) => object|null} options.cardOrNull
 * @param {(task: object, revision: number) => string} options.trackerSource
 */
export function createOwnerAnswers({
  service,
  context,
  rowInput,
  cardOrNull,
  trackerSource,
}) {
  let { orchestration } = service;

  function hasLiveRun(card) {
    return service.getRunsForCard(card.id).some(run => isRunWorking(run, Date.now()));
  }

  function unreadReplies(card) {
    return (card.metadata?.returns ?? []).filter(item => item.payload?.commentId && !item.consumedAt && !isKeptReply(item));
  }

  // No run of the card is live, and no reply is already on its way to the orchestrator.
  function needsAnswer(card) {
    return !hasLiveRun(card) && !unreadReplies(card).length && showsQuestion(card);
  }

  // The card or one below it waits for the owner's decision.
  function showsQuestion(card) {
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

  // The question a card asks now, by the time it was asked.
  function questionOf(card) {
    let since = service.cardWaiting(card.id)?.since ?? card.metadata?.enteredColumnAt ?? 0;
    return `${card.id}:${card.createdAt}:${since}`;
  }

  // The cards with an open question: the card of the row and those of its task, by the links the board recorded. A card
  // that only claims this parent gets no answer.
  function cardsWithQuestion(card) {
    return [card, ...service.openTaskCards(card.id)].filter(hasQuestion);
  }

  function inputOf(task) {
    let fields = rowInput(task).filter(([, value]) => value.trim());
    return {
      text: hash(fields.map(([, value]) => value).join('').replace(/\s+/g, '')),
      lines: fields.flatMap(([, value]) => value.split('\n'))
        .map(line => line.trim().replace(/\s+/g, ' '))
        .filter(Boolean)
        .map(text => ({
          text,
          hash: hash(text),
        })),
    };
  }

  // The row's input when a question was shown, as hashes: it is compared with the row and never delivered.
  function shownRecord(question, input) {
    return {
      type: QUESTION,
      question,
      text: input.text,
      lines: input.lines.map(line => line.hash),
    };
  }

  function record(card, identity, reason, records) {
    orchestration.record({
      id: journalEventId('decision', `${records[0].type}:${card.id}:${card.createdAt}:${identity}`),
      eventType: 'decision',
      boardId: card.boardId,
      cardId: card.id,
      reason,
      records,
    });
  }

  function shownQuestions(card) {
    return new Map(journalEvents(orchestration.stateGraph)
      .filter(event => event.cardId === card.id)
      .flatMap(event => eventRecords(event, QUESTION))
      .map(item => [item.question, item]));
  }

  // Whether this build has recorded any question of the task as shown.
  function hasShownQuestions(card) {
    return shownQuestions(card).size > 0;
  }

  /**
   * Remember the input of the row for each question the owner sees from now on.
   * @param {object} card the card of the row
   * @param {object} task
   */
  function noteQuestions(card, task) {
    let questions = cardsWithQuestion(card).map(questionOf);
    if (!questions.length) return;
    let shown = shownQuestions(card);
    let input = inputOf(task);
    for (let question of questions.filter(item => !shown.has(item))) {
      record(card, question, 'A question is shown to the owner.', [shownRecord(question, input)]);
    }
  }

  // Which cards of the task a line names, as the row's notification does: it starts with the id or the title and a colon.
  // A name two cards share is `clear` for neither.
  function namedBy(card) {
    let cards = [card, ...service.cardsBelow(card.id)].map(item => ({
      id: item.id,
      names: [item.id, item.title, rollupTitle(item.title)].map(name => `${name}:`.replace(/\s+/g, ' ').toLowerCase()),
    }));
    return line => {
      let text = line.toLowerCase();
      let named = cards.filter(item => item.names.some(name => text.startsWith(name)));
      return {
        any: named.length > 0,
        clear: named.filter(item => item.names.some(name => text.startsWith(name)
          && !named.some(other => other !== item && other.names.includes(name)))).map(item => item.id),
      };
    };
  }

  /**
   * @typedef {object} OwnerWord
   * @property {string|null} [status] the status the owner set, when it is an answer without any new text
   * @property {string[]} [changed] the row fields the owner edited
   * @property {boolean} [forCard] the card of the row gets the answer too when it asks nothing itself
   * @property {boolean} [request] the owner started the task again: the card of the row gets it whatever the row holds
   * @property {boolean} [intake] the row settles the question of the intake: the card keeps that answer during a pause too,
   *   because the same edit already changes the card
   * @property {string} [replyId]
   * @property {number} revision
   */

  // Who gets the answer, from the row as it is now; null when it holds none. The owner has answered a question when the
  // input has a line it did not have when the question was shown, or by the status. A new line that names a card is for
  // that card; without one, the only card below that asks gets the answer when the card of the row asks nothing.
  function decide(card, open, { status, changed, forCard, request, replyId }, input) {
    let shown = shownQuestions(card);
    let nameOf = namedBy(card);
    let questions = open.map(item => ({
      item,
      question: questionOf(item),
      before: shown.get(questionOf(item)),
    })).filter(({ before }) => before).map(entry => ({
      ...entry,
      added: addedLines(entry.before, input),
      ready: Boolean(status) && entry.before.replyId !== replyId,
    }));
    let answered = questions.filter(({ added, ready }) => ready || added.length);
    // The row showed a question an older build did not record: its text is at least for the card of the row.
    let unrecorded = !shown.size && Boolean(status || changed?.length);
    if (!answered.length && !(forCard && (request || !open.length || unrecorded))) return null;
    let below = questions.filter(({ item }) => item !== card);
    let given = answered.filter(({ item, added, ready }) => {
      if (item === card) return false;
      let lines = added.length || !ready ? added : input.lines.map(line => line.text);
      if (lines.some(line => nameOf(line).clear.includes(item.id))) return true;
      return below.length === 1 && !open.includes(card) && !added.some(line => nameOf(line).any);
    });
    let toCard = Boolean(forCard) || answered.some(({ item }) => item === card);
    return {
      type: DECISION,
      given: given.map(({ item, question }) => ({
        cardId: item.id,
        question,
      })),
      forCard: toCard,
      // The other questions are shown again beside this text.
      passed: questions.filter(entry => !given.includes(entry) && !(toCard && entry.item === card)).map(entry => entry.question),
    };
  }

  /**
   * Give the owner's answer, if the row holds one, to the cards it is for: always the text the row holds now. The choice
   * is kept in the journal for this text, so a repeated event finds the same cards, and a changed text is a new choice.
   * A card paused on its own gets the answer when its pause ends.
   * @param {object} card the card of the row
   * @param {object} task
   * @param {OwnerWord} word
   * @returns {{given: object[], waiting: object[], received: boolean, asked: boolean, keepsAsking?: boolean}} the cards below
   *   that got it, those that still ask, whether any card got it, whether any card asked, and whether one asks on after it
   */
  function giveAnswer(card, task, word) {
    let open = cardsWithQuestion(card);
    let result = {
      given: [],
      waiting: open.filter(item => item !== card && asksOwner(item)),
      received: false,
      asked: open.length > 0,
    };
    if ((treePause(card, cardOrNull) && !word.intake) || (!open.length && !word.forCard)) return result;
    let input = inputOf(task);
    let replyId = word.replyId ?? `tracker:held:${open.map(questionOf).join(',')}`;
    let identity = `${replyId}:${input.text}`;
    let known = orchestration.journalEvent(journalEventId('decision', `${DECISION}:${card.id}:${card.createdAt}:${identity}`));
    let decision = known ? eventRecords(known, DECISION)[0] : decide(card, open, {
      ...word,
      replyId,
    }, input);
    if (!decision) return result;
    if (!known) {
      record(card, identity, `The owner's answer goes to ${decision.given.map(item => item.cardId).join(', ') || 'no card below'}.`, [
        decision,
        ...decision.passed.map(question => ({
          ...shownRecord(question, input),
          replyId,
        })),
      ]);
    }
    let shown = shownQuestions(card);
    let source = trackerSource(task, word.revision);
    let given = decision.given.map(({ cardId, question }) => ({
      item: cardOrNull(cardId),
      question,
    })).filter(({ item }) => item && !treePause(item, cardOrNull));
    result.given = given.map(({ item }) => item);
    result.waiting = result.waiting.filter(item => !result.given.some(other => other.id === item.id));
    result.received = decision.forCard || given.length > 0;
    if (decision.forCard) {
      let question = questionOf(card);
      reply(card, answerText(task, word, newLines(shown.get(question), input) + relayNote(result)), `${replyId}:${input.text}`, source);
      if (asksOn(card, card.id, question, identity, input)) result.keepsAsking = true;
    }
    for (let { item, question } of given) {
      // It has the answer already, or asks something else now.
      if (!hasQuestion(item) || questionOf(item) !== question) continue;
      reply(item, answerText(task, word, newLines(shown.get(question), input)), `${replyId}:${input.text}:${item.id}`, source);
      if (asksOn(card, item.id, question, identity, input)) result.keepsAsking = true;
    }
    return result;
  }

  // A card can keep its question after an answer that settles nothing. The next edit of the row is judged alone then, so
  // the new base stands under the card of the row like every other one, also for a question of a card below.
  function asksOn(card, askingId, question, identity, input) {
    let asking = cardOrNull(askingId);
    if (!asking || !hasQuestion(asking) || questionOf(asking) !== question) return false;
    record(card, `${identity}:${question}`, 'The answer left the question open.', [shownRecord(question, input)]);
    return true;
  }

  // A prompt shows only the start of a long reply, so what the reader needs first stands before the row. The first line
  // tells the relay and its revision (card-replies.js).
  function answerText(task, { status = null, changed = [], revision }, lead) {
    let what = [
      changed.length ? `the task was updated (${changed.join(', ')})` : null,
      status ? `the status was set to "${status}"` : null,
    ].filter(Boolean).join('; ') || 'the row holds an answer';
    let text = rowInput(task).filter(([, value]) => value.trim()).map(([name, value]) => `\n${name}: ${value.trim()}`).join('');
    return `Tracker owner response on row ${task.rowKey} (revision ${revision}): ${what}.${lead}`
      + (lead && text ? `\n\n${WHOLE_ROW}${text}` : text);
  }

  function newLines(before, input) {
    let added = before ? addedLines(before, input) : [];
    return added.length ? `\n${NEW_LINES}${added.map(line => `- ${line}`).join('\n')}` : '';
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
    answerNote,
    giveAnswer,
    hasLiveRun,
    hasQuestion,
    hasShownQuestions,
    needsAnswer,
    noteQuestions,
    showsQuestion,
  };
}
