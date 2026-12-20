import { spawnSync } from 'node:child_process';

import { assertKeychainAllowed, keychainDenied } from '../../../packages/agent-pool-mcp/src/isolation/keychain-guard.js';

const SECURITY = '/usr/bin/security';
const NOT_FOUND_EXIT = 44;
const DEFAULT_ACCOUNT = 'agent-portal';
/** The service names the model pool gateway accepts as credential references. */
export const KEYCHAIN_SERVICE_RE = /^[A-Za-z0-9._-]{1,128}$/;
/** API keys: printable ASCII without spaces, quotes or backslashes, so the value needs no quoting on stdin. */
const SECRET_VALUE_RE = /^[\x21\x23-\x26\x28-\x5B\x5D-\x7E]{8,4096}$/;

export class KeychainError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * @typedef {(args: string[], input?: string) => { status: number | null, stdout: string, stderr: string }} SecurityRunner
 */

/** @type {SecurityRunner} */
function runSecurity(args, input) {
  assertKeychainAllowed('the model pool Keychain');
  let result = spawnSync(SECURITY, args, {
    input,
    encoding: 'utf8',
    timeout: 10_000,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

/**
 * Generic-password items of the macOS login Keychain, addressed by service name, as other tools read them
 * (`security find-generic-password -w -s <service>`). Values are written through `security -i` on stdin, so a
 * secret never appears in a process argument list, and are never read back into the portal. In an isolated run
 * (tests, isolation modes) the login Keychain is refused before any `security` process starts.
 * @param {object} [options]
 * @param {SecurityRunner} [options.run]
 * @param {NodeJS.Platform} [options.platform]
 */
export function createKeychain({ run = runSecurity, platform = process.platform } = {}) {
  let isolated = run === runSecurity && keychainDenied();
  let supported = platform === 'darwin' && !isolated;

  /** @param {string} service */
  function checkedService(service) {
    if (!KEYCHAIN_SERVICE_RE.test(String(service ?? ''))) {
      throw new KeychainError('invalid_service', 'A Keychain service name has letters, digits, dots, dashes or underscores.');
    }
    if (platform !== 'darwin') throw new KeychainError('unsupported', 'The system Keychain is available on macOS only.');
    if (isolated) throw new KeychainError('isolated', 'An isolated run never uses the login Keychain.');
    return service;
  }

  /**
   * The item's attributes (never its value), or null when there is none.
   * @param {string} service
   * @returns {{ account: string|null } | null}
   */
  function find(service) {
    let { status, stdout, stderr } = run([
      'find-generic-password',
      '-s',
      checkedService(service),
    ]);
    if (status === NOT_FOUND_EXIT) return null;
    if (status !== 0) throw new KeychainError('read_failed', `Keychain lookup failed (${status}): ${stderr.trim()}`);
    let account = /"acct"<blob>="((?:[^"\\]|\\.)*)"/.exec(stdout)?.[1] ?? null;
    return {
      account,
    };
  }

  return {
    supported,

    /**
     * @param {string} service
     * @returns {boolean}
     */
    has(service) {
      return find(service) !== null;
    },

    /**
     * Store or replace the item's value. An existing item keeps its account, so readers by service name keep
     * finding exactly one item.
     * @param {string} service
     * @param {string} value
     */
    write(service, value) {
      let secret = String(value ?? '').trim();
      if (!SECRET_VALUE_RE.test(secret)) {
        throw new KeychainError('invalid_value', 'The key must be 8 or more printable characters without spaces or quotes.');
      }
      let existing = find(service);
      let account = existing ? existing.account : DEFAULT_ACCOUNT;
      // Writing under another account would add a second item with the same service name.
      if (account === null || /["\\\n]/.test(account)) throw new KeychainError('unsupported_account', 'The existing Keychain item has an account name the portal cannot address.');
      let label = existing ? '' : ` -l ${service}`;
      let { status } = run([
        '-i',
      ], `add-generic-password -U -s ${service} -a "${account}"${label} -w ${secret}\n`);
      // stderr of an interactive session may quote the command line, so it is never surfaced.
      if (status !== 0) throw new KeychainError('write_failed', `Keychain write failed (${status}).`);
      if (!find(service)) throw new KeychainError('write_failed', 'The Keychain item was not stored.');
    },
  };
}
