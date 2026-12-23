/** A refusal or failure of a preview publication: a stable code and a reason that names no secret value. */
export class PreviewRefusal extends Error {
  /**
   * @param {string} code
   * @param {string} reason
   */
  constructor(code, reason) {
    super(reason);
    this.code = code;
  }
}
