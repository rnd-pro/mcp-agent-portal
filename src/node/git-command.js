import { execFile } from 'node:child_process';
import os from 'node:os';

// Async git runner shared by the Git features of the portal. It never throws: every call resolves to a
// structured result, so a transient git failure degrades one feature instead of crashing its caller.
// Async (execFile, never execFileSync) so a slow command on a large repo never blocks the event loop.

/**
 * @param {string[]} args
 * @param {string} cwd
 * @param {{ timeout?: number, env?: Record<string, string>|null, input?: string }} [options] `env` is added to this one command's
 *   environment; `input` is its standard input
 * @returns {Promise<{ ok: boolean, code: number|string, killed: boolean, stdout: string, stderr: string, error: Error|null }>}
 */
export function git(args, cwd, { timeout = 120_000, env, input } = {}) {
  return new Promise((resolve) => {
    let child = execFile('git', args, {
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
    if (input === undefined) return;
    // Git can end before it has read everything; its answer says why.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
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
// Far below what a system accepts for the arguments and the environment of a command.
const ARGUMENT_BYTES = 100_000;
const PLAIN_CONFIG = [
  'core.commitGraph=false',
  'core.fsmonitor=false',
  `core.hooksPath=${os.devNull}`,
  'core.askPass=',
  'credential.helper=',
  'gc.auto=0',
  'maintenance.auto=false',
  'log.showRoot=true',
  // The graft file above would put this advice before every error.
  'advice.graftFileDeprecated=false',
].flatMap(setting => ['-c', setting]);

/**
 * Runs Git for a decision about the work of a card. Not for `git commit`: this switches hooks off.
 * @param {string[]} args
 * @param {string} cwd
 * @param {{ timeout?: number, env?: Record<string, string>|null, keepShallow?: boolean, input?: string }} [options] `keepShallow` leaves the
 *   shallow list of the repository in force, for an ancestry question that a hidden commit can only turn into a refusal
 */
export function plainGit(args, cwd, { timeout = 10_000, env = null, keepShallow = false, input } = {}) {
  let { GIT_SHALLOW_FILE, ...plain } = PLAIN_ENV;
  return git([...PLAIN_CONFIG, ...args], cwd, { timeout, input, env: { ...env, ...plain, ...(keepShallow ? {} : { GIT_SHALLOW_FILE }) } });
}

/**
 * plainGit for a question about paths that Git takes as arguments only: in as many calls as their length needs.
 * @param {string[]} args
 * @param {string[]} paths at least one
 * @param {string} cwd
 * @param {Parameters<typeof plainGit>[2]} [options]
 * @returns {ReturnType<typeof plainGit>} the outputs one after the other, or the first failure
 */
export async function plainGitOver(args, paths, cwd, options) {
  let stdout = '';
  let result;
  for (let start = 0, end = 0; !result || start < paths.length; start = end) {
    for (let size = 0; end < paths.length && (end === start || size < ARGUMENT_BYTES); end += 1) size += Buffer.byteLength(paths[end]);
    result = await plainGit([...args, '--', ...paths.slice(start, end)], cwd, options);
    if (!result.ok) return result;
    stdout += result.stdout;
  }
  return { ...result, stdout };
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
