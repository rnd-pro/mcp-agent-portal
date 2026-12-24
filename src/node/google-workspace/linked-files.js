// Google files a card's text links to, and which of them its runs may also see the metadata of and download. Every linked
// file can be read; anyone who edits a card can put a link into it, so for those two, and for what a linked folder releases
// (the files directly inside it, agent-scope.js), a link counts only from a trusted
// source: the owner's page, the tracker row as the Portal reads it, what the owner typed in the chat where the owner started
// the run that creates the card, or the parent card when it already counted there. The ids are
// recorded when the text is written, from the caller the Portal verified, in the service-owned `callerStamps.releasedFiles`.
import { CALLER_TYPE } from '../server/principal.js';
import { googleIdsIn } from './google-links.js';

// The arguments of the Drive tools a run may use on the released files of its task and on no others. Another argument could
// name a second file, so it refuses the call.
export const LINKED_FILE_ARGUMENTS = Object.freeze({
  get_file_metadata: ['fileId', 'excludeContentSnippets'],
  download_file_content: ['fileId', 'exportMimeType'],
});
export const LINKED_FILE_TOOLS = Object.freeze(Object.keys(LINKED_FILE_ARGUMENTS));
/** The Portal's own Drive tool (agent-servers.js): the files directly inside a folder linked in the task. */
export const LINKED_FOLDER_TOOL = 'list_folder';
export const LINKED_FOLDER_ARGUMENTS = Object.freeze([
  'folderId',
  'pageToken',
]);
const PARENT_ARGUMENTS = [
  'folderId',
  'parentId',
];
const FOLDER_TYPE = 'application/vnd.google-apps.folder';
const SHORTCUT_TYPE = 'application/vnd.google-apps.shortcut';
const WHAT_ALLOWS = 'The owner or the tracker row must link the file itself or the folder it lies directly in';

/** The source of a tracker row's text, set by the tracker queue in its board context. */
export const TRACKER_ROW = 'tracker_row';
/** The source of an approved proposal's text: an agent wrote it. */
export const PROPOSAL = 'proposal';

const MAX_PARENTS = 12;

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

/**
 * @param {string} product
 * @param {string} tool
 * @returns {boolean}
 */
export function isFolderListing(product, tool) {
  return product === 'drive' && tool === LINKED_FOLDER_TOOL;
}

/**
 * @param {string} product
 * @param {string} tool
 * @returns {boolean}
 */
export function isLinkedFileTool(product, tool) {
  return product === 'drive' && LINKED_FILE_TOOLS.includes(tool);
}

/** @typedef {(fileId: string) => Promise<{parents?: string[], mimeType?: string}>} FileReader where a file lies now and its type */

/**
 * Why no linked folder releases a file, or null when it lies directly inside one. The place is never taken from a cache.
 * @param {string} id
 * @param {string[]} folders released links
 * @param {FileReader} fileOf
 * @returns {Promise<'elsewhere'|'parents_unreadable'|'not_a_file'|null>}
 */
export async function insideRefusal(id, folders, fileOf) {
  if (!folders.length) return 'elsewhere';
  let file = await fileOf(id).catch(() => null);
  let parents = idList(file?.parents);
  if (!parents.length || !file?.mimeType) return 'parents_unreadable';
  if (!parents.some(parent => folders.includes(parent))) return 'elsewhere';
  return [FOLDER_TYPE, SHORTCUT_TYPE].includes(file.mimeType) ? 'not_a_file' : null;
}

/**
 * @param {string} reason of `insideRefusal`
 * @returns {string}
 */
export function insideMessage(reason) {
  return reason === 'parents_unreadable'
    ? `the folder it lies in could not be read, so no linked folder releases it. ${WHAT_ALLOWS}, and the Portal's Google account must be able to read that folder`
    : `a linked folder releases only the files directly inside it, no subfolders and no targets of shortcuts. ${WHAT_ALLOWS}`;
}

/**
 * Whether a write names a linked folder: to put something into it, or to change the folder itself.
 * @param {string} id an id that the task links to
 * @param {string} product
 * @param {Record<string, any>} args
 * @param {FileReader} fileOf
 * @returns {Promise<boolean>}
 */
export async function linkedFolderWrite(id, product, args, fileOf) {
  if (PARENT_ARGUMENTS.some(name => args[name] === id)) return true;
  if (product !== 'drive') return false;
  let file = await fileOf(id).catch(() => null);
  return !file?.mimeType || file.mimeType === FOLDER_TYPE;
}

/**
 * The files directly inside a linked folder, from a Drive search for it: name, type and size. Subfolders, shortcuts,
 * denied files and items that do not say that they lie in the folder are only counted.
 * @param {any} items
 * @param {string} folderId
 * @param {(id: string) => boolean} isDenied
 * @returns {{files: Array<{id: string, name: string|null, type: string, size: string|null}>, leftOut: number}}
 */
export function filesInside(items, folderId, isDenied) {
  let all = Array.isArray(items) ? items : [];
  let files = all.filter(item => typeof item?.id === 'string' && !isDenied(item.id)
    && [...idList(item.parents), ...idList([item.parentId])].includes(folderId)
    && item.mimeType && ![FOLDER_TYPE, SHORTCUT_TYPE].includes(item.mimeType));
  return {
    files: files.map(item => ({
      id: item.id,
      name: item.title ?? item.name ?? null,
      type: item.mimeType,
      size: item.fileSize ?? item.size ?? null,
    })),
    leftOut: all.length - files.length,
  };
}
