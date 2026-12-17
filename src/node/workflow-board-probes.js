// Release-tail probes — the autonomous board's substitute for an independent human's clean-diff /
// hygiene / test sign-off. Extracted from workflow-board-service.js: every function here is a pure,
// closure-free read-only probe of a card's working directory (git status + the project unit suite),
// so it composes as a standalone concern the service imports. No board state, no mutation.
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getSlotLedger } from '../../packages/agent-pool-mcp/src/runner/slot-ledger.js';
import { OperationLedger } from '../../packages/agent-pool-mcp/src/operations/operation-ledger.js';
import { EXIT_TIMEOUT } from '../../packages/agent-pool-mcp/src/operations/operation-runner.js';
import { isCommitForbiddenPath } from './workflow-commit-policy.js';

// The release-gate suite runs under an Agent Pool operation lease (`agent-pool op run`): it queues for host
// capacity with every other project's builds and tests, its execution limit counts from the process start
// (queue time excluded), and a timeout or exit stops the suite's whole process tree, not npm alone.
const OPERATION_CLI = fileURLToPath(new URL('../../packages/agent-pool-mcp/src/operations/cli.js', import.meta.url));
const RELEASE_TEST_TIMEOUT_SECONDS = 300;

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

// Documentation/prose paths whose change cannot affect the unit suite.
const DOC_PATH_PATTERN = /\.(md|markdown|mdx|txt|rst|adoc)$/i;

// Does a card's changeset include anything the unit suite could verify? The release test run is only
// meaningful for code; a docs/prose-only change (e.g. a new `docs/*.md`) has nothing for the suite to
// catch, so running the full, load-sensitive suite would only cost host capacity. An unreadable or
// non-doc changeset runs the suite.
export function changesetTouchesCode(cwd) {
  let probe = probeReleaseGate(cwd);
  if (!probe.available || !probe.changedPaths.length) return true;
  return !probe.changedPaths.every(p => DOC_PATH_PATTERN.test(p) || p.startsWith('docs/'));
}

// Release test evidence. The audit run's self-reported PASS marker is not the only signal: the project's
// unit suite runs against the (still uncommitted) work, and its result is recorded for the orchestrator's
// commit decision. Tests inform and advise; they never block a transition. A project with no unit-test
// script is "nothing to verify" (available:false). The lease wait has no limit, so a caller on the reconcile
// path never awaits this directly (workflow-release-tests.js).
/**
 * @param {string} cwd
 * @param {{signal?: AbortSignal, onStart?: (pid: number) => void}} [options] `signal` cancels the queued or
 *   running suite; `onStart` gets the process that holds the host lease
 * @returns {Promise<object>}
 */
export async function probeReleaseTests(cwd, { signal, onStart } = {}) {
  let dir = textOrNull(cwd);
  if (!dir) return { available: false, reason: 'no working directory to verify' };
  let script;
  try {
    let pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf-8'));
    script = pkg?.scripts?.['test:unit'] ? 'test:unit' : (pkg?.scripts?.test ? 'test' : null);
  } catch {
    return { available: false, reason: 'no readable package.json to verify' };
  }
  if (!script) return { available: false, reason: 'no test script to verify' };
  // The gate suite runs ISOLATED. A release gate must never touch the live ~/.agent-portal snapshot: a
  // test that builds an ownership-guarded StateGraph on the real state path would claim the single-writer
  // token, make THIS backend see `ownership-lost` and exit (the gate killing the server that launched it).
  // The heavy-test profile requires the Isolated mode, so `op run` gives the suite the shared isolation
  // guard's private root (HOME, state, ledgers and gateway inside it, PORTAL_BACKEND dropped, no login
  // Keychain) and refuses to start it when that cannot be guaranteed. This folder only holds the summary.
  let isoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-release-test-'));
  // The lease lives in this backend's host ledger, not in the suite's isolated state.
  let summaryFile = path.join(isoDir, 'operation-summary.json');
  let wrapperArgs = [
    OPERATION_CLI,
    'op',
    'run',
    '--profile',
    'heavy-test',
    '--project',
    path.basename(dir),
    '--label',
    `release gate ${script}`,
    '--timeout',
    String(RELEASE_TEST_TIMEOUT_SECONDS),
    '--ledger-dir',
    getSlotLedger().dir,
    '--summary-file',
    summaryFile,
    '--',
    'npm',
    'run',
    '--silent',
    script,
  ];
  return await new Promise((resolve) => {
    let done = (result) => { fs.rm(isoDir, { recursive: true, force: true }).catch(() => {}); resolve(result); };
    let child = execFile(process.execPath, wrapperArgs, {
      cwd: dir, maxBuffer: 64 * 1024 * 1024, signal,
    }, async (err, stdout, stderr) => {
      let operation = await readOperationSummary(summaryFile);
      if (operation?.exitReason === 'spawn_error') return done({ available: false, reason: 'npm unavailable', operation });
      let out = `${stdout || ''}\n${stderr || ''}`;
      let failMatch = out.match(/^# fail (\d+)/m);
      let passMatch = out.match(/^# pass (\d+)/m);
      let failing = failMatch ? Number(failMatch[1]) : null;
      let timedOut = operation?.exitReason === 'timeout' || err?.code === EXIT_TIMEOUT;
      let notStarted = operation ? operation.execMs === null && operation.exitReason !== 'duplicate_finished' : false;
      // Enumerate the failing TAP subtests by name (`not ok <n> - <name>`) so the expected-red gate can
      // verify that ONLY the specifically-declared tests are red — a blanket red-count is not enough to
      // ship, since a real regression must not ride along with an expected failure.
      let failingNames = [];
      for (let line of out.split('\n')) {
        let m = line.match(/^\s*not ok \d+\s*-\s*(.+?)\s*$/);
        if (m) failingNames.push(m[1]);
      }
      // A non-zero exit (incl. timeout) OR a parsed failing-count > 0 is a failed run.
      let passed = !err && (failing === null || failing === 0);
      done({
        available: true,
        passed,
        failing,
        failingNames,
        // A timeout (or any non-zero exit with no parseable fail-count) leaves the red set UNKNOWN —
        // the expected-red gate must treat this as un-scopeable and never allow it through.
        enumerable: !timedOut && failing !== null,
        timedOut,
        passing: passMatch ? Number(passMatch[1]) : null,
        reason: passed
          ? `unit tests passed${passMatch ? ` (${passMatch[1]})` : ''}`
          : timedOut ? 'unit tests timed out'
            : notStarted ? `unit tests not started (${operation.exitReason})`
              : `unit tests failed${failing != null ? ` (${failing} failing)` : ''}`,
        operation: operation ? {
          leaseId: operation.leaseId,
          exitReason: operation.exitReason,
          queueMs: operation.queueMs,
          execMs: operation.execMs,
          cleanupMs: operation.cleanupMs,
          isolation: operation.isolation ?? null,
        } : null,
      });
    });
    if (child.pid) onStart?.(child.pid);
  });
}

/**
 * The host lease (queued or running) a release test process holds, or null before it asked for one.
 * @param {number} pid
 * @returns {object|null}
 */
export function readReleaseTestLease(pid) {
  let { operations } = new OperationLedger().read();
  return Object.values(operations).find(lease => lease.holder?.pid === pid) ?? null;
}

/**
 * The `op run` result written by the wrapper, or null when it did not get that far.
 * @param {string} file
 * @returns {Promise<{leaseId: string|null, exitReason: string, queueMs: number|null, execMs: number|null, cleanupMs: number|null}|null>}
 */
async function readOperationSummary(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}
