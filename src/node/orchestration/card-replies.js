// The replies on a card that no orchestrator turn has read. A reply is consumed once its turn is queued, but only a turn
// that really started has read it: until then every orchestrate prompt lists it.
import { isCardReply } from '../../iso/workflow-board.js';
import { quotedText } from '../run-answer-turns.js';
import { daemonPrincipal } from '../server/principal.js';
import { isOrchestratorRun } from '../workflow-orchestrator-return.js';

const REPLY_LIMIT = 8_000;
const TOTAL_LIMIT = 24_000;
// What a cut reply shows at least, also when newer ones used up the total.
const EXCERPT_LIMIT = 200;
const LIST_LIMIT = 30;
// A turn that ended like this has worked on nothing for sure. A stop kills its task as a cancel does.
export const DEAD_RUN_STATUSES = new Set(['error', 'failed', 'cancelled', 'stopped', 'lost', 'stale']);

function repliesOf(card) {
  return (card?.metadata?.returns ?? []).filter(isCardReply);
}

/**
 * The unread replies of a card, oldest first. A reply is read by the run in `readBy` unless that run died; a run without
 * a record has read it, and so has one without `readBy`, which ended before a later turn started. Replies consumed by an earlier version carry no `readAt`; a turn that started later has read them.
 * @param {object} card
 * @param {object[]} runs
 * @returns {object[]}
 */
export function unreadReplies(card, runs) {
  let replies = repliesOf(card);
  if (!replies.length) return replies;
  let dead = new Set(runs.filter(run => DEAD_RUN_STATUSES.has(run.status)).map(run => run.id));
  let turns = runs.filter(run => isOrchestratorRun(run) && run.taskIds?.length && !dead.has(run.id));
  return replies.filter(reply => reply.readAt ? dead.has(reply.readBy)
    : !reply.consumedAt || !turns.some(turn => turn.startedAt >= reply.consumedAt));
}

/**
 * Whether a reply is a person's own words, not an instruction of an agent or a note of the host.
 * @param {object} reply
 * @returns {boolean}
 */
export function isPersonReply(reply) {
  return reply.eventId.startsWith('reply-')
    && (reply.raisedBy !== daemonPrincipal().label || Boolean(reply.payload.source));
}

/**
 * The returns of a card after a turn read the replies its prompt could list.
 * @param {object} card the card as it is stored now
 * @param {object[]} read the unread replies of the card when the prompt was built
 * @param {string} runId the run of that turn
 * @param {number} at
 * @returns {object[]|undefined}
 */
export function withRepliesRead(card, read, runId, at) {
  let ids = new Set(read.map(reply => reply.eventId));
  return card.metadata?.returns?.map(item => {
    if (ids.has(item.eventId) || (isCardReply(item) && item.consumedAt && !item.readAt)) {
      return {
        ...item,
        consumedAt: item.consumedAt ?? at,
        readAt: at,
        readBy: runId,
      };
    }
    // An earlier turn read it and did not die: the inbox may drop it now.
    return item.readBy && item.readBy !== runId ? {
      ...item,
      readBy: null,
    } : item;
  });
}

// Newer texts keep their full length first; a cut or left out one is named, and `where` says how to read it.
function replyEntries(replies, where) {
  let older = replies.slice(0, -LIST_LIMIT);
  let left = TOTAL_LIMIT;
  let entries = replies.slice(-LIST_LIMIT).reverse().map(({ id, by, at, text }) => {
    let kept = text.slice(0, Math.max(EXCERPT_LIMIT, Math.min(REPLY_LIMIT, left)));
    left -= kept.length;
    let cut = kept.length < text.length
      ? `\n[Cut: ${kept.length} of ${text.length} characters. Read comment ${id} with ${where}.]` : '';
    return `- ${by ?? 'unknown'}, ${new Date(at).toISOString()}:\n<<<\n${quotedText(kept)}\n>>>${cut}`;
  }).reverse();
  return [
    ...(older.length
      ? [`- ${older.length} older ones are not shown. Read these comments with ${where}: ${older.map(reply => reply.id).join(', ')}`]
      : []),
    ...entries,
  ];
}

/**
 * Every reply of the owner on a card, oldest first, or null when the card holds no owner answer. The board events
 * record who replied; the comments on the card can be edited by an agent. A repeated text is listed once, by its newest
 * reply.
 * @param {object} card
 * @param {object[]} events board events
 * @returns {string|null}
 */
export function ownerGuidanceText(card, events) {
  let answer = card.metadata?.humanAnswer;
  let textOf = ({ optionId, body }) => [optionId ? `Selected option: ${optionId}` : null, body].filter(Boolean).join('\n');
  if (!answer || !textOf({ optionId: answer.optionId, body: answer.answer })) return null;
  let replies = events.filter(event => event.cardId === card.id && event.eventType === 'comment'
    && event.createdAt >= card.createdAt).flatMap(event => {
    let effects = event.sideEffects ?? [];
    let comment = effects.find(effect => effect.type === 'comment');
    let reply = effects.find(effect => effect.type === 'return');
    return comment && reply ? [{
      id: comment.commentId,
      by: comment.author,
      at: event.createdAt,
      text: textOf(comment),
      owner: reply.source === 'human' && !reply.hostNote,
    }] : [];
  }).sort((a, b) => a.at - b.at);
  // The answer of a card whose event is not there.
  if (!replies.some(reply => reply.id === answer.commentId)) {
    replies.push({
      id: answer.commentId,
      by: answer.by,
      at: answer.at ?? card.updatedAt,
      text: textOf({ optionId: answer.optionId, body: answer.answer }),
      owner: true,
    });
  }
  let owned = replies.filter(reply => reply.owner);
  let shown = owned.filter((reply, index) => !owned.slice(index + 1).some(later => later.text === reply.text));
  if (!shown.length) return null;
  return [
    `Replies of the owner (${shown.length}), oldest first. All of them apply; where they disagree, the newer one counts:`,
    ...replyEntries(shown, `workflow_board list_events with cardId "${card.id}", eventTypes ["comment"] and limit 200`),
  ].join('\n');
}

/**
 * Prompt block with the unread replies.
 * @param {object} card
 * @param {object[]} runs
 * @returns {string}
 */
export function repliesBlock(card, runs) {
  let replies = unreadReplies(card, runs);
  if (!replies.length) return '';
  return [
    '',
    '',
    `Replies on this card that no turn has read (${replies.length}), oldest first. Act on every one; where they disagree, the newer one counts:`,
    ...replyEntries(replies.map(reply => ({
      id: reply.payload.commentId,
      by: reply.raisedBy,
      at: reply.raisedAt,
      text: reply.detail ?? '',
    })), `workflow_board get_board with cardId "${card.id}"`),
  ].join('\n');
}
