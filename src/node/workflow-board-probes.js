// Release-tail probe: the clean-diff and hygiene state of a card's working directory, read with git. Tests
// are the auditor's work, not the board's. No board state, no mutation.
import { execFileSync } from 'node:child_process';

import { isCommitForbiddenPath } from './workflow-commit-policy.js';

// Local trim-or-null: a probe only ever coerces a `cwd` path string, so it needs no object handling.
function textOrNull(value) {
  if (value === null || value === undefined) return null;
  let text = String(value).trim();
  return text.length ? text : null;
}

// Parse one `git status --porcelain` v1 line into its path. The format is two status chars + a
// space (3-char prefix) then the path; a rename is `orig -> dest`, so the destination is the path
// that actually lands in the tree.
function porcelainPath(line) {
  let body = line.slice(3);
  let arrow = body.lastIndexOf(' -> ');
  return (arrow === -1 ? body : body.slice(arrow + 4)).trim();
}

// A real working-tree probe for the autonomous release tail — the daemon's substitute for an
// independent human's clean-diff/hygiene sign-off. Runs read-only git in the card's working
// directory and reports whether there is a non-empty, junk-free changeset to ship. Fail-safe: a
// missing / non-git / unreadable cwd yields `{ available: false }` so the caller fails CLOSED (holds
// the card) instead of fabricating a pass. Never mutates the repo (status only).
export function probeReleaseGate(cwd) {
  let dir = textOrNull(cwd);
  if (!dir) return { available: false, reason: 'card has no working directory to probe' };
  let runGit = (args) => execFileSync('git', args, {
    cwd: dir, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
  });
  try {
    runGit(['rev-parse', '--is-inside-work-tree']);
  } catch {
    return { available: false, reason: `not a git work tree: ${dir}` };
  }
  let porcelain;
  try {
    porcelain = runGit(['status', '--porcelain', '--untracked-files=all']);
  } catch (err) {
    return { available: false, reason: `git status failed: ${err.message}` };
  }
  let changedPaths = porcelain.split('\n').filter(Boolean).map(porcelainPath).filter(Boolean);
  let offenders = changedPaths.filter(isCommitForbiddenPath);
  let changedFiles = changedPaths.length;
  return {
    available: true,
    changedFiles,
    changedPaths,
    offenders,
    hasDiff: changedFiles > 0,
    hygiene: offenders.length === 0,
    reason: changedFiles === 0
      ? 'working tree has no diff to ship'
      : offenders.length
        ? `hygiene offenders in worktree: ${offenders.join(', ')}`
        : `${changedFiles} changed path(s), no hygiene offenders`,
  };
}
