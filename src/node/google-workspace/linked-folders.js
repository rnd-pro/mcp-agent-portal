// What a folder linked in a task releases (agent-scope.js): the files directly inside it, for a fixed list of operations.
// It counts only with a recorded trusted source (`sourcedFolders`, linked-files.js).
import { idList } from './linked-files.js';

/** The Portal's own Drive tool (agent-servers.js): the files directly inside a folder linked in the task. */
export const LINKED_FOLDER_TOOL = 'list_folder';
export const LINKED_FOLDER_ARGUMENTS = Object.freeze([
  'folderId',
  'pageToken',
]);
const CONTENT_TOOLS = Object.freeze({
  drive: ['read_file_content'],
  docs: ['read_doc'],
  sheets: [
    'get_values',
    'get_spreadsheet',
  ],
});
const PARENT_ARGUMENTS = [
  'folderId',
  'parentId',
];
const FOLDER_TYPE = 'application/vnd.google-apps.folder';
const SHORTCUT_TYPE = 'application/vnd.google-apps.shortcut';
const RULE = 'A linked folder releases only the files directly inside it, no subfolders and no targets of shortcuts, and only for listing, reading, metadata and download';
const WHAT_ALLOWS = 'The owner or the tracker row must link the file itself or the folder it lies directly in. A folder link on an older card has no recorded source: remove it and add it again';

/** Texts of the refusals by their reason. */
export const FOLDER_REFUSALS = Object.freeze({
  elsewhere: `${RULE}. ${WHAT_ALLOWS}`,
  not_a_file: `it is a subfolder or a shortcut. ${RULE}`,
  parents_unreadable: `Google Drive did not say in which folder it lies and of what type it is, so no linked folder releases it. ${WHAT_ALLOWS}, and the Portal's Google account must be able to read that folder`,
  not_listed: `it lists only a folder that the owner or the tracker row linked in the task, and a subfolder only when it is linked itself. ${WHAT_ALLOWS}`,
  linked_folder_write: 'a folder linked in the task is for reading only. Writing needs a folder in the allow lists of the role or project',
  linked_folder_operation: `${RULE}`,
  type_unreadable: 'Google Drive did not say whether it is a folder, and a linked folder does not release this operation. Try again, or check that the Portal\'s Google account can read its metadata',
});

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
 * Why a call may not use a linked id that is a folder, or null: a linked folder releases what lies directly inside it for
 * reading, and nothing else.
 * @param {string} id an id that only the task links to
 * @param {{product: string, args: Record<string, any>, readOnly: boolean}} call
 * @param {FileReader} fileOf
 * @returns {Promise<'linked_folder_write'|'linked_folder_operation'|'type_unreadable'|null>}
 */
export async function linkedFolderRefusal(id, { product, args, readOnly }, fileOf) {
  let refused = readOnly ? 'linked_folder_operation' : 'linked_folder_write';
  if (PARENT_ARGUMENTS.some(name => args[name] === id)) return refused;
  if (product !== 'drive') return null;
  let file = await fileOf(id).catch(() => null);
  if (!file?.mimeType) return 'type_unreadable';
  return file.mimeType === FOLDER_TYPE ? refused : null;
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
 * Whether a tool reads the content of one file: with the listing, metadata and download all that a linked folder releases.
 * @param {string} product
 * @param {string} tool
 * @returns {boolean}
 */
export function readsContent(product, tool) {
  return CONTENT_TOOLS[product]?.includes(tool) ?? false;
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
