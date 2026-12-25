// The worktree check of a read-only stage run (P5 option B). Removing the edit tools does not stop a
// shell command from writing, so the board pins the checkout's working revision (HEAD plus a digest of
// the uncommitted changes) before such a run starts and compares it when the run ends: a run that
// changed its checkout does not count as completed. A write outside the checkout is not seen.
import { claudeRunGuard } from '../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';
import { workingRevision } from './project-graph/technical-context.js';
import { filesRevision } from './shared-copy/copy-files.js';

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

/**
 * @param {string|null} cwd the run's checkout
 * @param {string[]|null} [files] the files of the card in a shared copy; null means the whole checkout
 * @returns {Promise<{cwd: string, before: string, files?: string[]}|null>} null outside git
 */
export async function pinReadOnlyCheckout(cwd, files = null) {
  if (!cwd) return null;
  let before = await revisionKey(cwd, files);
  return before ? {
    cwd,
    before,
    ...(files ? { files } : {}),
  } : null;
}

/**
 * Compare the checkouts of the read-only runs that end now with their pins.
 * @param {object[]} runs workflow runs
 * @param {(run: object) => boolean} ending whether the run reaches a terminal status in this pass
 * @returns {Promise<Map<string, {after: string|null, changed: boolean}>>} by run id
 */
export async function settleReadOnlyChecks(runs, ending) {
  let results = new Map();
  for (let run of runs) {
    let check = run.readOnlyCheck;
    if (!check?.before || (check.after ?? null) !== null || !ending(run)) continue;
    let after = await revisionKey(check.cwd, check.files ?? null);
    results.set(run.id, {
      after,
      changed: after !== check.before,
    });
  }
  return results;
}
