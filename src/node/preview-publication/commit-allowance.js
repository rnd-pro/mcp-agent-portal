// The one owner-approved commit above the staged-file limit of the site repository. It is code, not data: a request,
// a card, a tool argument or the environment cannot add to it. It lifts the limit for one publication only, and the
// publisher uses it up by the commit that lands.

/**
 * @typedef {{ card: string, sourceRevision: string, stagedFiles: number, task: string }} CommitAllowance
 * @typedef {{ kind: string, card: string, sourceRevision?: string, stagedFiles: number }} AllowanceRequest
 */

/** @type {Readonly<CommitAllowance>} */
export const COMMIT_ALLOWANCE = Object.freeze({
  card: 'photopizza-153-review-preview-2',
  sourceRevision: 'aabc2550d6ec',
  stagedFiles: 505,
  task: 'tracker #153, input revision 9',
});

/**
 * Grants the allowance only for an exact match of card, audited revision, staged file count and request kind.
 * @param {CommitAllowance|null} record
 * @param {AllowanceRequest} request
 * @returns {boolean}
 */
export function grantsAllowance(record, request) {
  if (!record) return false;
  return request.kind === 'publish'
    && request.card === record.card
    && request.sourceRevision === record.sourceRevision
    && request.stagedFiles === record.stagedFiles;
}
