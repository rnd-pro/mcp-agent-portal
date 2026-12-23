import { spawn } from 'node:child_process';

const OUTPUT_LIMIT = 200_000;
// A test runner that finds these believes it is a child of ours and skips its own tests.
const PARENT_ONLY_VARIABLES = [
  'NODE_OPTIONS',
  'NODE_TEST_CONTEXT',
];

/**
 * Runs a site script in its own process group, so a timeout stops everything it started.
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd: string, timeout: number }} options
 * @returns {Promise<{ ok: boolean, output: string, missing?: boolean }>} `missing` when the command is not on the PATH
 */
export function runCommand(command, args, { cwd, timeout }) {
  return new Promise(resolve => {
    let env = { ...process.env };
    for (let name of PARENT_ONLY_VARIABLES) delete env[name];
    let output = '';
    let child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: [
        'ignore',
        'pipe',
        'pipe',
      ],
    });
    let timer = setTimeout(() => {
      output += `\nstopped after ${Math.round(timeout / 1000)} seconds`;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch { /* the group already ended */ }
    }, timeout);
    let settle = (ok, missing = false) => {
      clearTimeout(timer);
      resolve({
        ok,
        output,
        missing,
      });
    };
    let collect = chunk => {
      output = (output + chunk).slice(-OUTPUT_LIMIT);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', error => {
      output += error.message;
      settle(false, error.code === 'ENOENT');
    });
    child.on('close', code => settle(code === 0));
  });
}
