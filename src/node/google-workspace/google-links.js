// Google file and folder links: /d/<id> of Docs, Sheets, Slides and Drive files, /folders/<id>, ?id=<id>.
const GOOGLE_LINK = /https:\/\/(?:docs|drive|sheets)\.google\.com\/[^\s)"'<>]*?(?:\/d\/|\/folders\/|[?&]id=)([A-Za-z0-9_-]{20,})/g;

/**
 * Google file and folder ids linked in a text.
 * @param {string} text
 * @returns {string[]}
 */
export function googleIdsIn(text) {
  return [...new Set([...String(text ?? '').matchAll(GOOGLE_LINK)].map(match => match[1]))];
}

const FOLDER_LINK = /https:\/\/drive\.google\.com\/[^\s)"'<>]*?\/folders\/([A-Za-z0-9_-]{20,})/g;

/**
 * Google folder ids linked in a text. Only an address with `/folders/` says that it is a folder.
 * @param {string} text
 * @returns {string[]}
 */
export function folderIdsIn(text) {
  return [...new Set([...String(text ?? '').matchAll(FOLDER_LINK)].map(match => match[1]))];
}
