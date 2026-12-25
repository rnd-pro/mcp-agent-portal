// The private key that signs Development candidates: where it may be, and how it is read. Nothing here puts a part of the
// key, its path or the text of a failed read into an error.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FOLDER = 'portal-development-signing';
const FILE = 'ed25519.pem';
const FOLDER_MODE = 0o700;
const FILE_MODE = 0o600;
const SIZE_LIMIT = 4096;

export const SIGNING_KEY_REFUSALS = Object.freeze({
  key_missing: 'There is no signing key.',
  key_exists: 'A signing key already exists. Move it away before a new one is made.',
  key_location: 'The signing key must be outside the candidate, every Git checkout, the projects folder and the Portal state, and its path must have no link.',
  key_permissions: 'The signing key must be a file of this user with mode 0600 and one name, in a folder of this user with mode 0700, both without an access list that allows more.',
  key_invalid: 'The signing key is no Ed25519 private key.',
});

export class SigningKeyError extends Error {
  /** @param {keyof typeof SIGNING_KEY_REFUSALS} code */
  constructor(code) {
    super(SIGNING_KEY_REFUSALS[code]);
    this.code = code;
  }
}

/** @returns {string} the place of the key on this Mac */
export function signingKeyFile() {
  return path.join(os.homedir(), 'Library', 'Application Support', FOLDER, FILE);
}

/** @param {string} target @returns {string} */
function realPath(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

/** @param {string} target @param {string} folder @returns {boolean} */
function isWithin(target, folder) {
  let relative = path.relative(folder, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** @param {string} folder @returns {boolean} */
function inCheckout(folder) {
  for (let current = folder; ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, '.git'))) return true;
    if (current === path.dirname(current)) return false;
  }
}

/**
 * @param {string} folder of the key
 * @param {string[]} outside folders the key must not be in
 * @returns {void}
 */
function assertLocation(folder, outside) {
  if (!path.isAbsolute(folder) || realPath(folder) !== folder || inCheckout(folder)
    || outside.some(item => isWithin(folder, realPath(item)))) throw new SigningKeyError('key_location');
}

/** @param {fs.Stats} stat @param {number} mode @returns {boolean} */
function isPrivate(stat, mode) {
  return (stat.mode & 0o7777) === mode && stat.uid === process.getuid?.();
}

/** Modes do not show a macOS access list. @param {string[]} files @returns {boolean} */
function hasGrants(files) {
  if (process.platform !== 'darwin') return false;
  return / allow /.test(execFileSync('/bin/ls', ['-lden', ...files], {
    encoding: 'utf8',
    env: {},
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 10_000,
  }));
}

/**
 * @param {string} file absolute path
 * @param {{outside?: string[]}} [options] folders the key must not be in, besides every Git checkout
 * @returns {crypto.KeyObject}
 */
export function readSigningKey(file, { outside = [] } = {}) {
  let folder = path.dirname(file);
  let fd = null;
  let bytes = null;
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) throw new SigningKeyError('key_missing');
    if (path.resolve(file) !== file || realPath(file) !== file) throw new SigningKeyError('key_location');
    assertLocation(folder, outside);
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > SIZE_LIMIT || !isPrivate(stat, FILE_MODE)
      || !isPrivate(fs.lstatSync(folder), FOLDER_MODE) || hasGrants([folder, file])) throw new SigningKeyError('key_permissions');
    bytes = fs.readFileSync(fd);
    let key = crypto.createPrivateKey(bytes);
    if (key.asymmetricKeyType !== 'ed25519') throw new SigningKeyError('key_invalid');
    return key;
  } catch (error) {
    if (error instanceof SigningKeyError) throw error;
    // The parser and the file system name the path or a part of the content.
    throw new SigningKeyError(bytes ? 'key_invalid' : 'key_permissions');
  } finally {
    bytes?.fill(0);
    if (fd !== null) fs.closeSync(fd);
  }
}

/**
 * @param {crypto.KeyObject} key private or public
 * @returns {{pem: string, fingerprint: string}} the public half; the fingerprint is the SHA-256 of its DER form
 */
export function publicHalf(key) {
  let half = key.type === 'private' ? crypto.createPublicKey(key) : key;
  return {
    pem: String(half.export({ type: 'spki', format: 'pem' })),
    fingerprint: crypto.createHash('sha256').update(half.export({ type: 'spki', format: 'der' })).digest('hex'),
  };
}

/**
 * Make a new pair. An existing key is never replaced.
 * @param {string} file
 * @param {{outside?: string[]}} [options]
 * @returns {{pem: string, fingerprint: string}} the public half
 */
export function createSigningKey(file, { outside = [] } = {}) {
  let folder = path.dirname(file);
  if (fs.lstatSync(file, { throwIfNoEntry: false })) throw new SigningKeyError('key_exists');
  let parent = path.dirname(folder);
  assertLocation(fs.existsSync(folder) ? folder : parent, outside);
  if (!fs.existsSync(folder)) fs.mkdirSync(folder, { mode: FOLDER_MODE });
  if (!isPrivate(fs.lstatSync(folder), FOLDER_MODE)) throw new SigningKeyError('key_permissions');
  let { privateKey } = crypto.generateKeyPairSync('ed25519');
  let fd = fs.openSync(file, 'wx', FILE_MODE);
  try {
    fs.writeFileSync(fd, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return publicHalf(readSigningKey(file, { outside }));
}
