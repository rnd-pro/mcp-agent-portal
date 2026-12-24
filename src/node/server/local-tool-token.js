import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { portalStateDir } from '../ops/portal-paths.js';

export const TOOL_TOKEN_HEADER = 'x-agent-portal-tool-token';
export const CLI_TOOL_NAME = 'cli';

const TOKEN_FILE = 'local-tool-token';

let cached = null;

/**
 * Token file of the named local tools: a random secret readable only by the owning user. Same-user processes can
 * read it, so it identifies the local CLI channel; it does not defend against code already running as the user.
 * @param {string} [dir]
 * @returns {string} token
 */
export function localToolToken(dir = portalStateDir()) {
  if (cached?.dir === dir) return cached.token;
  let file = path.join(dir, TOKEN_FILE);
  let token = readToken(file) ?? createToken(dir, file);
  cached = { dir, token };
  return token;
}

/**
 * Read the token the server created, for local tools. Returns null when it does not exist yet.
 * @param {string} [dir]
 * @returns {string|null}
 */
export function readLocalToolToken(dir = portalStateDir()) {
  return readToken(path.join(dir, TOKEN_FILE));
}

/**
 * Identify a presented named local-tool token. Compared in constant time; a mismatch or an empty value is null.
 * @param {string|undefined|null} presented
 * @param {string} [dir]
 * @returns {{name: string}|null}
 */
export function localToolCaller(presented, dir = portalStateDir()) {
  if (typeof presented !== 'string' || presented.length === 0) return null;
  let expected = Buffer.from(localToolToken(dir));
  let given = Buffer.from(presented);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  return { name: CLI_TOOL_NAME };
}

/** Clear the in-memory token (tests only). */
export function _resetLocalToolToken() {
  cached = null;
}

function readToken(file) {
  try {
    let token = fs.readFileSync(file, 'utf8').trim();
    return token || null;
  } catch {
    return null;
  }
}

function createToken(dir, file) {
  fs.mkdirSync(dir, { recursive: true });
  let token = randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(file, `${token}\n`, { mode: 0o600, flag: 'wx' });
    return token;
  } catch (error) {
    if (error?.code === 'EEXIST') return readToken(file) ?? token;
    throw error;
  }
}
