// The worktree check of a read-only stage run (P5 option B). Removing the edit tools does not stop a
// shell command from writing, so the board pins the checkout's working revision (HEAD plus a digest of
// the uncommitted changes) before such a run starts and compares it when the run ends: a run that
// changed its checkout does not count as completed. A write outside the checkout is not seen.
import { claudeRunGuard } from '../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';
import { plainGit } from './git-command.js';
import { sha256, workingRevision } from './project-graph/content-revision.js';
import { ABSENT, filesRevision, heldAt, heldNow } from './shared-copy/copy-files.js';
import { withScratchIndex } from './workflow-commit-changes.js';

/**
 * Whether a stage run is read-only: a stage the policy lists in `readOnlyStages`, or a launch asked to
 * be read-only (an independent audit). Orchestrate-only stages keep their own guard.
 * @param {object} run
 * @param {string|null} run.stage
 * @param {boolean} [run.readOnly]
 * @returns {boolean}
 */
export function readOnlyStageRun({ stage, readOnly = false }) {
  return claudeRunGuard({
    stage,
    readOnly,
  }).readOnly;
}

// Other cards change a shared copy during the run, so there only the files of the card count.
async function revisionKey(cwd, files) {
  return (files ? await filesRevision(cwd, files, { onlyChanged: false }) : await workingRevision(cwd))?.key ?? null;
}

async function listed(cwd, args, env) {
  let list = await plainGit(['ls-files', '-z', ...args], cwd, { timeout: 15_000, env });
  if (!list.ok) throw new Error(`the files of ${cwd} cannot be listed: ${list.stderr.trim()}`);
  return list.stdout.split('\0').filter(Boolean);
}

// Staged files that Git ignores: taken out of the index they are no part of the work any more, so that is no change of the
// staging area alone.
async function hiddenFiles(cwd) {
  let files = await listed(cwd, ['--cached', '--ignored', '--exclude-standard'], null);
  let committed = await heldAt(cwd, 'HEAD', files);
  return files.filter(file => committed.get(file) === ABSENT);
}

// HEAD and what the files hold, whatever is staged: measured on an index of its own that holds HEAD. Null when it cannot be read whole.
async function contentKey(cwd) {
  let hidden = await hiddenFiles(cwd);
  let scratch = await withScratchIndex(cwd, async env => {
    let revision = await workingRevision(cwd, env);
    let files = [...await listed(cwd, ['--others', '--exclude-standard'], env), ...hidden];
    // The mode of a new file is in no diff against HEAD.
    let held = [...await heldNow(cwd, files)];
    let isWhole = revision && held.every(([, value]) => value === ABSENT || /^1\d{5} /.test(value));
    return isWhole ? sha256(JSON.stringify([revision.key, held, hidden])).slice(0, 12) : null;
  }, { fromHead: true });
  return scratch.ok ? scratch.value : null;
}

/**
 * @param {string|null} cwd the run's checkout
 * @param {string[]|null} [files] the files of the card in a shared copy, where the staging area counts for nothing; null means
 *   the whole checkout
 * @param {boolean} [allowsStaging] false when the revision that is audited names what is staged
 * @returns {Promise<{cwd: string, before: string, files?: string[], content?: string}|null>} null outside git
 */
export async function pinReadOnlyCheckout(cwd, files = null, allowsStaging = true) {
  if (!cwd) return null;
  let before = await revisionKey(cwd, files);
  if (!before) return null;
  if (files || !allowsStaging) {
    return {
      cwd,
      before,
      ...(files ? { files } : {}),
    };
  }
  let content = await contentKey(cwd).catch(() => null);
  return {
    cwd,
    before,
    ...(content ? { content } : {}),
  };
}

/**
 * Compare the checkouts of the read-only runs that end now with their pins. A change of the staging area alone is named, but
 * is no change of what was audited.
 * @param {object[]} runs workflow runs
 * @param {(run: object) => boolean} ending whether the run reaches a terminal status in this pass
 * @returns {Promise<Map<string, {after: string|null, changed: boolean, stagingOnly?: boolean}>>} by run id
 */
export async function settleReadOnlyChecks(runs, ending) {
  let results = new Map();
  for (let run of runs) {
    let check = run.readOnlyCheck;
    if (!check?.before || (check.after ?? null) !== null || !ending(run)) continue;
    let after = await revisionKey(check.cwd, check.files ?? null);
    let isMoved = after !== check.before;
    let stagingOnly = Boolean(isMoved && after && check.content)
      && await contentKey(check.cwd).catch(() => null) === check.content;
    results.set(run.id, {
      after,
      changed: isMoved && !stagingOnly,
      ...(stagingOnly ? { stagingOnly } : {}),
    });
  }
  return results;
}
