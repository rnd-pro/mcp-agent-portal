// The identity of a Portal build: which commit and package version run, and which state schema they read and
// write. A release directory staged for activation carries a manifest (release.json) with the commit it was
// built from; a git checkout answers with its HEAD. Two builds with the same package version are told apart
// by the commit, so an update between git revisions is visible in /api/health and the port file.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Version of the runtime state layout this build reads and writes. A candidate that supports a lower version
 * than the state already has is refused at activation (a rollback must never read a newer layout it
 * does not know). Raise it with a migration of the state snapshot.
 */
export const STATE_SCHEMA_VERSION = 1;

export const RELEASE_MANIFEST = 'release.json';

export const PORTAL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/**
 * @typedef {object} BuildIdentity
 * @property {string|null} commit full commit SHA, null when unknown
 * @property {string} version package version
 * @property {number} stateSchema
 * @property {string} releaseDir
 */

/**
 * @param {string} file
 * @returns {any}
 */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * @param {string} root
 * @returns {string|null}
 */
function gitHead(root) {
  if (!fs.existsSync(path.join(root, '.git'))) return null;
  try {
    return execFileSync('git', [
      '-C',
      root,
      'rev-parse',
      'HEAD',
    ], {
      encoding: 'utf8',
      stdio: [
        'ignore',
        'pipe',
        'ignore',
      ],
      timeout: 3000,
    }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * The release manifest of a staged release directory, or null.
 * @param {string} releaseDir
 * @returns {{commit: string, version?: string, stateSchema?: number, builtAt?: number, builtBy?: string|null}|null}
 */
export function readReleaseManifest(releaseDir) {
  let manifest = readJson(path.join(releaseDir, RELEASE_MANIFEST));
  return manifest && typeof manifest.commit === 'string' ? manifest : null;
}

/**
 * @param {string} [root] the release or checkout directory
 * @returns {BuildIdentity}
 */
export function readBuildIdentity(root = PORTAL_ROOT) {
  let manifest = readReleaseManifest(root);
  let pkg = readJson(path.join(root, 'package.json'));
  return {
    commit: manifest?.commit ?? gitHead(root),
    version: pkg?.version ?? '0.0.0',
    stateSchema: Number.isInteger(manifest?.stateSchema) ? manifest.stateSchema : STATE_SCHEMA_VERSION,
    releaseDir: root,
  };
}

let cached = null;

/** @returns {BuildIdentity} the identity of the running build (read once) */
export function currentBuildIdentity() {
  cached ??= readBuildIdentity();
  return cached;
}
