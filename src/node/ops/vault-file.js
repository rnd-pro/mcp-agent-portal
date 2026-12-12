import { spawn } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 60_000;
const STDERR_LIMIT = 4096;

export class VaultReadError extends Error {
  /**
   * @param {string} code the vault CLI's error code (`no_key`, `unknown_project`, ...), or `vault_not_found`,
   *   `vault_timeout`, `vault_failed`
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * Where a vault file comes from: `vault read <project> <path>` of rnd-pro/vault.
 * @typedef {object} VaultFileSource
 * @property {string} project
 * @property {string} path file path inside the project
 * @property {string} [command] the vault CLI (default `vault` on PATH); a `.js` path runs with this Node.js
 * @property {string} [key] key location for `--key` (a Keychain item or a key file path)
 */

/**
 * The command and arguments that read one vault file.
 * @param {VaultFileSource} source
 * @returns {{ command: string, args: string[] }}
 */
export function vaultReadCommand(source) {
  let command = source.command || 'vault';
  let args = [
    'read',
    source.project,
    source.path,
    ...(source.key ? ['--key', source.key] : []),
  ];
  if (command.endsWith('.js')) {
    return {
      command: process.execPath,
      args: [
        command,
        ...args,
      ],
    };
  }
  return {
    command,
    args,
  };
}

/**
 * The vault CLI's own error line (`vault: <code>: <message>`), never the file content: stdout is not part of
 * any error.
 * @param {string} stderr
 */
function vaultError(stderr) {
  let line = stderr.split('\n').find(text => text.startsWith('vault: ')) ?? '';
  let match = line.match(/^vault: ([a-z_]+): (.*)$/);
  if (match) return new VaultReadError(match[1], `vault: ${match[1]}: ${match[2].slice(0, 300)}`);
  return new VaultReadError('vault_failed', `vault read failed${line ? `: ${line.slice(0, 300)}` : ''}.`);
}

/**
 * Decrypt one vault file into memory: spawns `vault read` and collects its stdout pipe. Nothing touches the disk.
 * @param {VaultFileSource} source
 * @param {object} [options]
 * @param {typeof spawn} [options.spawn]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {number} [options.timeoutMs]
 * @returns {Promise<Buffer>}
 */
export function readVaultFile(source, options = {}) {
  let { spawn: spawnImpl = spawn, env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  let { command, args } = vaultReadCommand(source);
  return new Promise((resolve, reject) => {
    let chunks = [];
    let stderr = '';
    let settled = false;
    let child = spawnImpl(command, args, {
      env,
      stdio: [
        'ignore',
        'pipe',
        'pipe',
      ],
    });
    let timer = setTimeout(() => {
      child.kill();
      finish(new VaultReadError('vault_timeout', `vault read did not finish within ${Math.round(timeoutMs / 1000)} s.`));
    }, timeoutMs);

    function finish(error, content) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        for (let chunk of chunks) chunk.fill(0);
        reject(error);
      } else {
        resolve(content);
      }
    }

    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.on('data', (chunk) => {
      if (stderr.length < STDERR_LIMIT) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      let missing = /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT';
      finish(new VaultReadError(missing ? 'vault_not_found' : 'vault_failed', missing
        ? `The vault command was not found (${command}).`
        : `vault read could not start: ${error.message}`));
    });
    child.on('close', (code) => {
      if (code !== 0) {
        finish(vaultError(stderr));
        return;
      }
      let content = Buffer.concat(chunks);
      for (let chunk of chunks) chunk.fill(0);
      finish(null, content);
    });
  });
}
