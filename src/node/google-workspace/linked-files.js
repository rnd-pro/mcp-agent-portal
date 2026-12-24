// Google files a card's text links to, and which of them its runs may also see the metadata of and download. Every linked
// file can be read; anyone who edits a card can put a link into it, so for those two a link counts only from a trusted
// source: the owner's page, the tracker row as the Portal reads it, what the owner typed in the chat where the owner started
// the run that creates the card, or the parent card when it already counted there. The ids are
// recorded when the text is written, from the caller the Portal verified, in the service-owned `callerStamps.releasedFiles`.
import { CALLER_TYPE } from '../server/principal.js';
import { googleIdsIn } from './google-links.js';

/** The source of a tracker row's text, set by the tracker queue in its board context. */
export const TRACKER_ROW = 'tracker_row';
/** The source of an approved proposal's text: an agent wrote it. */
export const PROPOSAL = 'proposal';

const MAX_PARENTS = 12;

function list(value) {
  return Array.isArray(value) ? value : [value];
}

/**
 * @param {{title?: string|null, body?: string|null, acceptance?: string[]|string, acceptanceCriteria?: string[]|string}|null|undefined} item
 *   a card or a work item
 * @returns {string[]}
 */
export function linkedIds(item) {
  return googleIdsIn([
    item?.title,
    item?.body,
    ...list(item?.acceptanceCriteria ?? item?.acceptance),
  ].filter(Boolean).join('\n'));
}

/**
 * The linked files of a card that count. A card without the record is judged by its origin: a tracker row, the owner's
 * page, or its parent card. An older record (`linkedFiles`) could take links of a chat goal for the owner's: it only narrows
 * what the origin gives.
 * @param {any} card
 * @param {(cardId: string) => any} cardOf
 * @param {number} [depth] how many parents of older cards were followed
 * @returns {string[]}
 */
export function trustedLinks(card, cardOf, depth = 0) {
  let ids = linkedIds(card);
  let stamps = card?.metadata?.callerStamps;
  if (!ids.length) return [];
  if (Array.isArray(stamps?.releasedFiles)) return ids.filter(id => stamps.releasedFiles.includes(id));
  if (Array.isArray(stamps?.linkedFiles)) ids = ids.filter(id => stamps.linkedFiles.includes(id));
  let author = stamps?.createdBy?.type ?? null;
  if (card.metadata?.tracker?.taskId && (!author || author === 'daemon')) return ids;
  if (author === CALLER_TYPE.OWNER_PAGE && !card.metadata.proposal) return ids;
  let parent = card.parentCardId && depth < MAX_PARENTS ? cardOf(card.parentCardId) : null;
  let above = parent ? trustedLinks(parent, cardOf, depth + 1) : [];
  return ids.filter(id => above.includes(id));
}

/**
 * The files the caller of a card write may bring in, besides those the card already has.
 * @param {object} write
 * @param {any} write.caller verified caller
 * @param {string|null|undefined} write.textSource
 * @param {object|null} write.input the fields this write supplies
 * @param {any} write.current the stored card
 * @param {any} write.card the card after the write
 * @param {any} write.parent the parent of a new card
 * @param {import('../state-graph.js').StateGraph} stateGraph
 * @returns {string[]}
 */
function broughtIn({ caller, textSource, input, current, card, parent }, stateGraph) {
  if (textSource === TRACKER_ROW) return linkedIds({ ...input, body: input?.body ?? input?.description });
  if (textSource) return [];
  let task = caller?.taskId ? stateGraph.get(`tasks/${caller.taskId}`) : null;
  let known = linkedIds(current);
  let ids = [];
  if (caller?.type === CALLER_TYPE.OWNER_PAGE) ids = linkedIds(card).filter(id => !known.includes(id));
  if (!current && caller?.type === CALLER_TYPE.AGENT_RUN && task?.ownerChatId) {
    // Both written by orchestration/chat-access.js when the owner sends a message; an edit brings nothing.
    ids = stateGraph.get(`chatAccess/${task.ownerChatId}`)?.ownerLinks ?? [];
  }
  // An agent passes on the files of its own card only; MAIN and the Portal itself place cards under any parent.
  let ownParent = caller?.type !== CALLER_TYPE.AGENT_RUN || caller.main || task?.workflowCardId === parent?.id;
  return [
    ...ids,
    ...(parent && ownParent ? trustedLinks(parent, id => stateGraph.get(`workflowCards/${id}`)) : []),
  ];
}

/**
 * The stamps of a card with the linked files that count after a write. A card without links gets no record.
 * @param {object|undefined} stamps
 * @param {{caller: any, textSource?: string|null, input?: object|null, current?: any, card: any, parent?: any}} write
 * @param {import('../state-graph.js').StateGraph} stateGraph
 * @returns {object|undefined}
 */
export function withLinkedFiles(stamps, { caller, textSource = null, input = null, current = null, card, parent = null }, stateGraph) {
  let { linkedFiles, releasedFiles, ...rest } = stamps ?? {};
  let ids = linkedIds(card);
  if (!ids.length) return stamps ? rest : undefined;
  let counted = [
    ...(current ? trustedLinks(current, id => stateGraph.get(`workflowCards/${id}`)) : []),
    ...broughtIn({
      caller,
      textSource,
      input,
      current,
      card,
      parent,
    }, stateGraph),
  ];
  return {
    ...rest,
    releasedFiles: ids.filter(id => counted.includes(id)),
  };
}
