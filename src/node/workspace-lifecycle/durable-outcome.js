import { git } from '../git-command.js';

const OBJECT_ID = /^[0-9a-f]{7,40}$/;

/**
 * A Done card's durable outcome is its merge commit being part of its base ref. The board writes that
 * record as `metadata.publication` when it merges the card worktree; anything less (no merge, unknown
 * base, malformed id) is unverified and keeps the workspace.
 *
 * @param {{ repoRoot: string | null, publication: { baseRef?: string | null, mergeCommit?: string | null } | null }} input
 * @returns {Promise<boolean>}
 */
export async function isPublicationInBase({ repoRoot, publication }) {
  let mergeCommit = publication?.mergeCommit ?? '';
  let baseRef = publication?.baseRef ?? '';
  if (!repoRoot || !baseRef || baseRef.startsWith('-') || !OBJECT_ID.test(mergeCommit)) return false;
  let verified = await git(['merge-base', '--is-ancestor', mergeCommit, baseRef], repoRoot, { timeout: 10_000 });
  return verified.ok;
}
