/** A refusal or failure of a preview publication: a stable code and a reason that names no secret value. */
export class PreviewRefusal extends Error {
  /**
   * @param {string} code
   * @param {string} reason
   * @param {{ isNotOnSite?: boolean }} [options] `isNotOnSite`: the site was read and holds nothing of this card under the slug
   */
  constructor(code, reason, { isNotOnSite = false } = {}) {
    super(withoutLinks(reason));
    this.code = code;
    this.isNotOnSite = isNotOnSite;
  }
}

/**
 * A link to an unlisted preview opens it, and so does its token, which is also a folder name in the built site.
 * @param {unknown} text
 * @returns {string}
 */
export function withoutLinks(text) {
  return String(text ?? '')
    .replace(/https?:\/\/\S+/g, '[link]')
    .replace(/(?<=^|[^\w-]|%2F)p(?:\\*\/|%2F)[\w-]{8,}/gi, 'p/[share]');
}
