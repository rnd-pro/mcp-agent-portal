// The one owner-approved commit above the limits of the site repository. It is code, not data: a request, a card, a tool
// argument or the environment cannot add to it. It lifts the limits for one publication only, and the publisher uses it
// up by the commit that lands. Owner approval: tracker #153, input revisions 9 and 10.

export const LARGE_FILE_BYTES = 5 * 1024 * 1024;

/**
 * @typedef {{ path: string, bytes: number }} LargeFile
 * @typedef {{ slug: string, card: string, sourceRevision: string, stagedFiles: number, largeFiles: readonly LargeFile[], task: string }} CommitAllowance
 * @typedef {{ kind: string, slug: string, card: string, sourceRevision?: string, stagedFiles: number }} AllowanceRequest
 */

/** @type {Readonly<CommitAllowance>} */
export const COMMIT_ALLOWANCE = Object.freeze({
  slug: 'photopizza-review-2',
  card: 'photopizza-153-review-preview-2',
  sourceRevision: 'aabc2550d6ec',
  stagedFiles: 505,
  largeFiles: Object.freeze([
    Object.freeze({ path: 'apps/photopizza-review-2/close-ups/table/table.glb', bytes: 11501408 }),
    Object.freeze({ path: 'apps/photopizza-review-2/close-ups/control-unit/control-unit-web.glb', bytes: 6808944 }),
    Object.freeze({ path: 'apps/photopizza-review-2/concepts/shared/models/control-unit-web.glb', bytes: 6808944 }),
    Object.freeze({ path: 'apps/photopizza-review-2/pages/shared/models/control-unit-web.glb', bytes: 6808944 }),
  ]),
  task: 'tracker #153, input revisions 9 and 10',
});

/**
 * Grants the allowance only for an exact match of publish kind, slug, card, audited revision and staged file count.
 * @param {CommitAllowance|null} record
 * @param {AllowanceRequest} request
 * @returns {boolean}
 */
export function grantsAllowance(record, request) {
  if (!record) return false;
  return request.kind === 'publish'
    && request.slug === record.slug
    && request.card === record.card
    && request.sourceRevision === record.sourceRevision
    && request.stagedFiles === record.stagedFiles;
}

/**
 * Grants the large files only when the staged set above the limit is exactly the recorded set: same paths, same sizes.
 * @param {CommitAllowance|null} record
 * @param {LargeFile[]} large
 * @returns {boolean}
 */
export function grantsLargeFiles(record, large) {
  if (!record) return false;
  let approved = new Map(record.largeFiles.map(item => [item.path, item.bytes]));
  return large.length === approved.size && large.every(item => approved.get(item.path) === item.bytes);
}
