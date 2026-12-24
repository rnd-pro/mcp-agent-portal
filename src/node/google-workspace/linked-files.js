// Google files a card's text links to, and which of them its runs may also see the metadata of and download. Every linked
// file can be read; anyone who edits a card can put a link into it, so for those two a link counts only from a trusted
// source: the owner's page, the tracker row as the Portal reads it, what the owner typed in the chat where the owner started
// the run that creates the card, or the parent card when it already counted there. The ids are
// recorded when the text is written, from the caller the Portal verified, in the service-owned `callerStamps.releasedFiles`.
// A folder link releases other files (linked-folders.js), so it needs more: `callerStamps.sourcedFolders` holds the folder links
// whose trusted source was seen at a write. `releasedFiles` also holds what an older card was given by its origin.
import { CALLER_TYPE } from '../server/principal.js';
import { folderIdsIn, googleIdsIn } from './google-links.js';

// The arguments of the Drive tools a run may use on the released files of its task and on no others. Another argument could
// name a second file, so it refuses the call.
export const LINKED_FILE_ARGUMENTS = Object.freeze({
  get_file_metadata: ['fileId', 'excludeContentSnippets'],
  download_file_content: ['fileId', 'exportMimeType'],
});
export const LINKED_FILE_TOOLS = Object.freeze(Object.keys(LINKED_FILE_ARGUMENTS));

/** The source of a tracker row's text, set by the tracker queue in its board context. */
export const TRACKER_ROW = 'tracker_row';
/** The source of an approved proposal's text: an agent wrote it. */
export const PROPOSAL = 'proposal';

const MAX_PARENTS = 12;
const TEXT_FIELDS = [
  'title',
  'body',
  'description',
  'acceptanceCriteria',
  'acceptance',
];

/**
 * @param {any} value
 * @returns {string[]}
 */
export function idList(value) {
  return Array.isArray(value) ? value.map(item => String(item ?? '').trim()).filter(Boolean) : [];
}

function list(value) {
  return Array.isArray(value) ? value : [value];
}

/**
 * @param {{title?: string|null, body?: string|null, acceptance?: string[]|string, acceptanceCriteria?: string[]|string}|null|undefined} item
 *   a card or a work item
 * @returns {string[]}
 */
export function linkedIds(item) {
  return googleIdsIn(textOf(item));
}

function textOf(item) {
  return [
    item?.title,
    item?.body,
    ...list(item?.acceptanceCriteria ?? item?.acceptance),
  ].filter(Boolean).join('\n');
}

/**
 * The folders linked in a card whose trusted source is recorded. A card without the record has none, whatever its origin.
 * @param {any} card
 * @returns {string[]}
 */
export function sourcedFolders(card) {
  let recorded = card?.metadata?.callerStamps?.sourcedFolders;
  return Array.isArray(recorded) ? folderIdsIn(textOf(card)).filter(id => recorded.includes(id)) : [];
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
 * @returns {{ids: string[], from: any}} the links of the written text, and the parent card that passes on its own
 */
function broughtIn({ caller, textSource, input, current, card, parent }, stateGraph) {
  if (textSource) {
    return {
      ids: textSource === TRACKER_ROW ? linkedIds({ ...input, body: input?.body ?? input?.description }) : [],
      from: null,
    };
  }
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
  return {
    ids,
    from: ownParent ? parent : null,
  };
}

// The row states the whole task: with its text, only its own links count, whatever the card held or an agent wrote there.
function restatesTask({ textSource, input }) {
  return textSource === TRACKER_ROW && TEXT_FIELDS.some(name => (input?.[name] ?? null) !== null);
}

/**
 * The stamps of a card with the linked files that count after a write. A card without links gets no record.
 * @param {object|undefined} stamps
 * @param {{caller: any, textSource?: string|null, input?: object|null, current?: any, card: any, parent?: any}} write
 * @param {import('../state-graph.js').StateGraph} stateGraph
 * @returns {object|undefined}
 */
export function withLinkedFiles(stamps, { caller, textSource = null, input = null, current = null, card, parent = null }, stateGraph) {
  let { linkedFiles, releasedFiles, sourcedFolders: recorded, ...rest } = stamps ?? {};
  let ids = linkedIds(card);
  if (!ids.length) return stamps ? rest : undefined;
  let brought = broughtIn({
    caller,
    textSource,
    input,
    current,
    card,
    parent,
  }, stateGraph);
  let kept = restatesTask({
    textSource,
    input,
  }) ? null : current;
  let released = item => (item ? trustedLinks(item, id => stateGraph.get(`workflowCards/${id}`)) : []);
  let counted = [
    ...released(kept),
    ...brought.ids,
    ...released(brought.from),
  ];
  let sourced = [
    ...sourcedFolders(kept),
    ...brought.ids,
    ...sourcedFolders(brought.from),
  ];
  let folders = folderIdsIn(textOf(card)).filter(id => sourced.includes(id));
  return {
    ...rest,
    releasedFiles: ids.filter(id => counted.includes(id)),
    ...(folders.length ? {
      sourcedFolders: folders,
    } : {}),
  };
}

/**
 * @param {string} product
 * @param {string} tool
 * @returns {boolean}
 */
export function isLinkedFileTool(product, tool) {
  return product === 'drive' && LINKED_FILE_TOOLS.includes(tool);
}
