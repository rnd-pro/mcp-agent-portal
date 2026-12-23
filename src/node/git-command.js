import { execFile } from 'node:child_process';
import os from 'node:os';

// Async git runner shared by the Git features of the portal. It never throws: every call resolves to a
// structured result, so a transient git failure degrades one feature instead of crashing its caller.
// Async (execFile, never execFileSync) so a slow command on a large repo never blocks the event loop.

/**
 * @param {string[]} args
 * @param {string} cwd
 * @param {{ timeout?: number, env?: Record<string, string>|null }} [options] `env` is added to this one command's environment
 * @returns {Promise<{ ok: boolean, code: number|string, killed: boolean, stdout: string, stderr: string, error: Error|null }>}
 */
export function git(args, cwd, { timeout = 120_000, env } = {}) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, timeout,
      ...(env ? { env: { ...process.env, ...env } } : {}),
    }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: error?.code ?? 0,
        killed: Boolean(error?.killed),
        stdout: stdout || '',
        stderr: stderr || '',
        error: error || null,
      });
    });
  });
}

// The one environment of every Git call a commit decision reads: commits as they are stored, and no question to anyone.
// A card can write replace refs, grafts and settings into the Git directory it shares with the base checkout.
const PLAIN_ENV = Object.freeze({
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_GRAFT_FILE: os.devNull,
  GIT_SHALLOW_FILE: os.devNull,
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '',
  SSH_ASKPASS: '',
  SSH_ASKPASS_REQUIRE: 'never',
  GCM_INTERACTIVE: 'never',
});
const PLAIN_CONFIG = [
  'core.commitGraph=false',
  'core.fsmonitor=false',
  `core.hooksPath=${os.devNull}`,
  'core.askPass=',
  'credential.helper=',
  'gc.auto=0',
  'maintenance.auto=false',
  'log.showRoot=true',
].flatMap(setting => ['-c', setting]);

/**
 * Runs Git for a decision about the work of a card. Not for `git commit`: this switches hooks off.
 * @param {string[]} args
 * @param {string} cwd
 * @param {{ timeout?: number, env?: Record<string, string>|null, keepShallow?: boolean }} [options] `keepShallow` leaves the
 *   shallow list of the repository in force, for an ancestry question that a hidden commit can only turn into a refusal
 */
export function plainGit(args, cwd, { timeout = 10_000, env = null, keepShallow = false } = {}) {
  let { GIT_SHALLOW_FILE, ...plain } = PLAIN_ENV;
  return git([...PLAIN_CONFIG, ...args], cwd, { timeout, env: { ...env, ...plain, ...(keepShallow ? {} : { GIT_SHALLOW_FILE }) } });
}

/**
 * @param {string} dir
 * @returns {Promise<boolean>}
 */
export async function isGitRepo(dir) {
  if (!dir) return false;
  let probe = await git(['rev-parse', '--is-inside-work-tree'], dir, { timeout: 5000 });
  return probe.ok && probe.stdout.trim() === 'true';
}
