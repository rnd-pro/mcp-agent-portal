import { execFile } from 'node:child_process';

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

/**
 * @param {string} dir
 * @returns {Promise<boolean>}
 */
export async function isGitRepo(dir) {
  if (!dir) return false;
  let probe = await git(['rev-parse', '--is-inside-work-tree'], dir, { timeout: 5000 });
  return probe.ok && probe.stdout.trim() === 'true';
}
