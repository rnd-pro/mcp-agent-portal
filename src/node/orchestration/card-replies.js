// The replies on a card that no orchestrator turn has read. A reply is consumed once its turn is queued, but only a turn
// that really started has read it: until then every orchestrate prompt lists it.
import { isCardReply } from '../../iso/workflow-board.js';
import { quotedText } from '../run-answer-turns.js';
import { daemonPrincipal } from '../server/principal.js';
import { isDecidingTurn } from '../workflow-orchestrator-return.js';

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
  // A diagnostic prompt never received the inbox, including on cards saved by older versions.
  let nonReaders = new Set(runs.filter(run => run.diagnostic || DEAD_RUN_STATUSES.has(run.status)).map(run => run.id));
  let turns = runs.filter(run => isDecidingTurn(run) && run.taskIds?.length && !nonReaders.has(run.id));
  return replies.filter(reply => reply.readAt ? nonReaders.has(reply.readBy)
    : !reply.consumedAt || !turns.some(turn => turn.startedAt >= reply.consumedAt));
}

/**
 * Whether a reply is kept on a card whose orchestrator cannot read it yet: it wakes nobody until then.
 * @param {object} item
 * @returns {boolean}
 */
export function isKeptReply(item) {
  return isCardReply(item) && item.actionable === false && !item.consumedAt;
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
    return `- ${by ?? 'unknown'}, ${timeText(at)}:\n<<<\n${quotedText(kept)}\n>>>${cut}`;
  }).reverse();
  return [
    ...(older.length
      ? [`- ${older.length} older ones are not shown. Read these comments with ${where}: ${older.map(reply => reply.id).join(', ')}`]
      : []),
    ...entries,
  ];
}

// The labels the server gave a person. A reply recorded without the kind of its author is taken for the owner's by these.
const PERSON_LABELS = new Set(['human', 'local-human']);
// How the texts begin that the host relayed from the tracker before the event named their source.
const RELAY_OPENING = /^(?:Tracker owner response on row |The owner updated the task \(|The owner set the status to ")/;

/**
 * Who wrote a recorded reply. Older events name every author a human in `source`, so only the author the server derived
 * counts. `unknown` is a text of the host without proof that it relays the owner, or an author no rule knows.
 * @param {{by: string|null, role?: string|null, relayedFrom?: string|null, text: string}} reply
 * @returns {'owner'|'relay'|'other'|'unknown'}
 */
function replyOrigin({ by, role, relayedFrom, text }) {
  if (by?.startsWith('mcp:') || role === 'agent') return 'other';
  if (by === daemonPrincipal().label) {
    if (relayedFrom || RELAY_OPENING.test(text)) return 'relay';
    return role ? 'other' : 'unknown';
  }
  return role === 'human' || (!role && PERSON_LABELS.has(by)) ? 'owner' : 'unknown';
}

function timeText(at) {
  return Number.isFinite(at) ? new Date(at).toISOString() : 'time not recorded';
}

function idList(replies) {
  let older = replies.length - LIST_LIMIT;
  return [
    ...(older > 0 ? [`- ${older} older ones`] : []),
    ...replies.slice(-LIST_LIMIT).map(({ id, at, text }) => {
      let revision = text.match(/\(revision (\d+)\)/)?.[1];
      return `- ${timeText(at)}${revision ? `, revision ${revision}` : ''}, comment ${id}`;
    }),
  ];
}

/**
 * The replies of the owner on a card, oldest first, or null when the card holds no answer. The board events record who
 * replied; the comments on the card can be edited by an agent. A relay repeats the tracker row of the card's task, so only
 * the newest one is its current text and the earlier ones are named without their text. The row number is no identity: a
 * row moves. A repeated text is listed once, by its newest reply.
 * @param {object} card
 * @param {() => object[]} readEvents the board events, read only when the card holds an answer
 * @returns {string|null}
 */
export function ownerGuidanceText(card, readEvents) {
  let answer = card.metadata?.humanAnswer;
  let textOf = ({ optionId, body }) => [optionId ? `Selected option: ${optionId}` : null, body].filter(Boolean).join('\n');
  let answerText = textOf({ optionId: answer?.optionId, body: answer?.answer });
  if (!answerText) return null;
  let replies = readEvents().filter(event => event.cardId === card.id && event.eventType === 'comment'
    && event.createdAt >= card.createdAt).flatMap(event => {
    let effects = event.sideEffects ?? [];
    let comment = effects.find(effect => effect.type === 'comment');
    let reply = effects.find(effect => effect.type === 'return');
    return comment && reply ? [{
      id: comment.commentId,
      by: comment.author,
      role: comment.authorRole,
      relayedFrom: reply.relayedFrom,
      at: event.createdAt,
      text: textOf(comment),
    }] : [];
  }).sort((a, b) => a.at - b.at);
  // The answer of a card whose event is not there.
  if (!replies.some(reply => reply.id === answer.commentId)) {
    replies.push({
      id: answer.commentId,
      by: answer.by,
      relayedFrom: answer.source,
      at: answer.at,
      text: answerText,
    });
  }
  let known = replies.map(reply => ({ ...reply, origin: replyOrigin(reply) }));
  let unknown = known.filter(reply => reply.origin === 'unknown');
  // An older relay of a status alone holds no text of the row: its fields would follow on the next line.
  let relays = known.filter(reply => reply.origin === 'relay');
  let current = relays.findLast(reply => reply.relayedFrom || /^.*\n[^\n]/.test(reply.text));
  let earlier = relays.slice(0, Math.max(0, relays.indexOf(current)));
  let applying = known.filter(reply => ['owner', 'relay'].includes(reply.origin) && !earlier.includes(reply));
  let shown = applying.filter((reply, index) => !applying.slice(index + 1).some(later => later.text === reply.text));
  let mixed = new Set(shown.map(reply => reply.origin)).size > 1;
  let where = `workflow_board list_events with cardId "${card.id}", eventTypes ["comment"] and limit 200`;
  let lines = [
    ...(shown.length ? [
      `Replies of the owner (${shown.length}), oldest first. All of them apply; where they disagree, the newer one counts${mixed
        ? '. A version of the tracker row repeats older lines: a direct reply counts over a row line that already stood there before that reply' : ''}:`,
      ...replyEntries(shown, where),
    ] : []),
    ...(earlier.length ? [
      `Earlier versions of the tracker row (${earlier.length}), without their text. They are not the current text. Text that is missing from the newest version, comment ${current.id}, may have been withdrawn, or it answered an earlier question. Read it before you rely on it or undo work that is based on it.`
        + `${current.relayedFrom ? '' : ' That version may hold only the fields that had changed; the task above holds the others.'} Read them with ${where}:`,
      ...idList(earlier),
    ] : []),
    ...(unknown.length ? [
      `Not shown, origin not recorded (${unknown.length}). Do not take them for the owner's words. Read them with ${where}:`,
      ...idList(unknown),
    ] : []),
  ];
  return lines.join('\n') || null;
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
