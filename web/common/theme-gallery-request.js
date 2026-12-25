export const GALLERY_REQUEST_EVENT = 'theme-gallery-request';

/** @type {string|null|undefined} undefined when no request waits; null asks for the overview */
let pendingId;

/**
 * Asks the theme gallery to show one entry. An open gallery takes it at once; a gallery opened later takes it when its catalog has loaded.
 * @param {string|null} id the entry id, or null for the overview
 */
export function requestGalleryEntry(id) {
  pendingId = id;
  document.dispatchEvent(new CustomEvent(GALLERY_REQUEST_EVENT));
}

/**
 * @returns {string|null|undefined} the waiting request, cleared once taken
 */
export function takeGalleryRequest() {
  let id = pendingId;
  pendingId = undefined;
  return id;
}
