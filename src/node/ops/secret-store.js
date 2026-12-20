import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { assertKeychainAllowed } from '../../../packages/agent-pool-mcp/src/isolation/keychain-guard.js';
import { writeJsonAtomic } from './file-lock.js';

const SECURITY = '/usr/bin/security';
const KEYCHAIN_SERVICE = 'com.rnd-pro.agent-portal';
const NOT_FOUND_EXIT = 44;
const PRIVATE_FILE = {
  mode: 0o600,
  dirMode: 0o700,
};

/**
 * Secrets of one installation (an OAuth client secret, a refresh token), kept out of settings and logs.
 * @typedef {object} SecretStore
 * @property {'keychain' | 'file'} kind
 * @property {(key: string) => string | null} get
 * @property {(key: string, value: string) => void} set
 * @property {(key: string) => void} delete
 */

/**
 * @typedef {(args: string[], input?: string) => { status: number | null, stdout: string, stderr: string }} SecurityRunner
 */

/** @type {SecurityRunner} */
function runSecurity(args, input) {
  assertKeychainAllowed('the Portal secret store');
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
 * The macOS Keychain through `security`. Values are stored base64url-encoded and written through
 * `security -i` on stdin, so a secret never appears in a process argument list.
 * @param {string} account prefix that tells installations apart (several portals on one Mac)
 * @param {SecurityRunner} run
 * @returns {SecretStore}
 */
function createKeychainStore(account, run) {
  let itemAccount = key => `${account}:${key}`;
  return {
    kind: 'keychain',
    get(key) {
      let { status, stdout, stderr } = run([
        'find-generic-password',
        '-s',
        KEYCHAIN_SERVICE,
        '-a',
        itemAccount(key),
        '-w',
      ]);
      if (status === NOT_FOUND_EXIT) return null;
      if (status !== 0) throw new Error(`Keychain read failed (${status}): ${stderr.trim()}`);
      return Buffer.from(stdout.trim(), 'base64url').toString('utf8');
    },
    set(key, value) {
      let encoded = Buffer.from(String(value), 'utf8').toString('base64url');
      let { status, stderr } = run([
        '-i',
      ], `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${itemAccount(key)} -w ${encoded}\n`);
      if (status !== 0) throw new Error(`Keychain write failed (${status}): ${stderr.trim()}`);
      if (this.get(key) !== String(value)) throw new Error('Keychain write did not store the value.');
    },
    delete(key) {
      let { status, stderr } = run([
        'delete-generic-password',
        '-s',
        KEYCHAIN_SERVICE,
        '-a',
        itemAccount(key),
      ]);
      if (status !== 0 && status !== NOT_FOUND_EXIT) throw new Error(`Keychain delete failed (${status}): ${stderr.trim()}`);
    },
  };
}

/**
 * An owner-only JSON file (0600 in a 0700 folder), for systems without a keychain.
 * @param {string} filePath
 * @returns {SecretStore}
 */
function createFileStore(filePath) {
  function read() {
    if (!fs.existsSync(filePath)) return {};
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  }
  return {
    kind: 'file',
    get(key) {
      return read()[key] ?? null;
    },
    set(key, value) {
      writeJsonAtomic(filePath, {
        ...read(),
        [key]: String(value),
      }, PRIVATE_FILE);
    },
    delete(key) {
      let { [key]: removed, ...rest } = read();
      if (removed !== undefined) writeJsonAtomic(filePath, rest, PRIVATE_FILE);
    },
  };
}

/**
 * The secret store of the installation whose state lives in `dir`: the macOS Keychain on macOS, an owner-only
 * file elsewhere or with `PORTAL_SECRET_STORE=file`. An isolated run (tests, isolation modes) is refused the
 * login Keychain here, before any `security` process starts; it uses `PORTAL_SECRET_STORE=file`.
 * @param {object} options
 * @param {string} options.dir the installation's folder for this kind of secret (also names its keychain items)
 * @param {NodeJS.Platform} [options.platform]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {SecurityRunner} [options.run]
 * @returns {SecretStore}
 */
export function createSecretStore(options) {
  let { dir, platform = process.platform, env = process.env, run = runSecurity } = options;
  if (platform === 'darwin' && env.PORTAL_SECRET_STORE !== 'file') {
    if (run === runSecurity) assertKeychainAllowed('the login Keychain secret store');
    let account = crypto.createHash('sha256').update(path.resolve(dir)).digest('hex').slice(0, 12);
    return createKeychainStore(account, run);
  }
  return createFileStore(path.join(dir, 'secrets.json'));
}
