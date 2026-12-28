import { changedPaths, manifestRefusal, splitChangedPaths } from './workflow-commit-gate.js';
import { isCommitForbiddenPath } from './workflow-commit-policy.js';
import { excludeLocalArtifacts } from './workflow-worktree-excludes.js';

// The checks of the /commit gate guard security and hygiene only: forbidden secrets, private evidence and scratch
// artifacts, and a valid manifest. The auditor judges code quality, documentation and tests.

/**
 * Refuses a manifest that carries forbidden artifacts.
 * @param {Iterable<string>} files
 * @returns {{ ok: boolean, detail: string }}
 */
export function artifactsCheck(files) {
  let forbidden = [...files].filter(isCommitForbiddenPath);
  return forbidden.length
    ? { ok: false, detail: `forbidden artifacts in the manifest: ${forbidden.join(', ')}` }
    : { ok: true, detail: 'no forbidden artifacts in the manifest' };
}

/**
 * The checks commit_review computes over the reviewed manifest and passes to reviewCardCommit, which stores the approval commit_card verifies.
 * @param {{ worktreePath: string, manifest: string[], assigned?: boolean }} input
 * @returns {Promise<Record<string, { ok: boolean, detail: string }>>}
 */
export async function runCommitReviewChecks({ worktreePath, manifest, assigned = false }) {
  if (!assigned) await excludeLocalArtifacts(worktreePath);
  let refusal = manifestRefusal(manifest);
  if (refusal) return { artifacts: { ok: false, detail: refusal } };
  let changed = await changedPaths(worktreePath);
  if (!changed.ok) return { artifacts: { ok: false, detail: `git status failed: ${changed.detail}` } };
  let { manifest: entries } = splitChangedPaths(changed.entries, manifest);
  return { artifacts: artifactsCheck(entries.map(entry => entry.path)) };
}
