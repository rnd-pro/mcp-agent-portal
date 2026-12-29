// The identity of a Portal build: which commit and package version run, and which state schema they read and
// write. A release directory staged for activation carries a manifest (release.json) with the commit it was
// built from; only a clean Git checkout supplies its HEAD. Two builds with the same package version are told apart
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

const COMMIT_SHA = /^[0-9a-f]{40}$/i;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * @typedef {object} BundledPackageIdentity
 * @property {string|null} version package version, null when unknown or mismatched
 * @property {string|null} commit full commit SHA, null when unknown or mismatched
 */

/**
 * @typedef {object} BuildIdentity
 * @property {string|null} commit full commit SHA, null when unknown
 * @property {string|null} version package version, null when unknown or mismatched
 * @property {BundledPackageIdentity} agentPool bundled Agent Pool identity
 * @property {number} stateSchema
 * @property {string} releaseDir
 */

/**
 * @param {unknown} value
 * @returns {string|null}
 */
export function validVersion(value) {
  if (typeof value !== 'string' || value.length > 128) return null;
  let match = VERSION.exec(value);
  if (!match || match[4]?.split('.').some(part => /^0\d+$/.test(part))) return null;
  return value;
}

/**
 * @param {unknown} value
 * @returns {string|null}
 */
export function validCommit(value) {
  return typeof value === 'string' && COMMIT_SHA.test(value) && !/^0{40}$/.test(value)
    ? value
    : null;
}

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

function readCheckoutHead(root) {
  if (!fs.existsSync(path.join(root, '.git'))) return null;
  try {
    let gitOptions = {
      encoding: 'utf8',
      stdio: [
        'ignore',
        'pipe',
        'ignore',
      ],
      timeout: 3000,
    };
    let top = execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], gitOptions).trim();
    if (fs.realpathSync(top) !== fs.realpathSync(root)) return null;
    return validCommit(execFileSync('git', [
      '-C',
      root,
      'rev-parse',
      'HEAD',
    ], gitOptions).trim());
  } catch {
    return null;
  }
}

/**
 * @param {string} root
 * @returns {string|null}
 */
export function readCleanGitHead(root) {
  let head = readCheckoutHead(root);
  if (!head) return null;
  try {
    let changes = execFileSync('git', [
      '-C',
      root,
      'status',
      '--porcelain=v1',
      '--untracked-files=all',
      '--ignore-submodules=all',
    ], {
      encoding: 'utf8',
      stdio: [
        'ignore',
        'pipe',
        'ignore',
      ],
      timeout: 3000,
    });
    if (changes.trim()) return null;
    return head;
  } catch {
    return null;
  }
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function hasExplicitInvalidVersion(value) {
  return value !== undefined && value !== null && !validVersion(value);
}

/**
 * Whether a release manifest declares a malformed Portal version or one that disagrees
 * with package.json (including when Portal package.json is missing or unreadable).
 * @param {string} root
 * @param {ReturnType<typeof readReleaseManifest>} manifest
 * @param {string|null} [pkgVersion]
 * @returns {boolean}
 */
function hasPortalVersionMismatch(
  root,
  manifest,
  pkgVersion = validVersion(readJson(path.join(root, 'package.json'))?.version),
) {
  if (!pkgVersion) return true;
  if (!manifest) return false;
  if (hasExplicitInvalidVersion(manifest.version)) return true;
  let manifestVersion = validVersion(manifest.version);
  return Boolean(manifestVersion && manifestVersion !== pkgVersion);
}

/**
 * Resolve each repository independently. A checkout cannot borrow a release's revision.
 * @param {string} directory
 * @param {unknown} manifestCommit
 * @param {boolean} checkout
 * @returns {string|null}
 */
function resolveSourceCommit(directory, manifestCommit, checkout) {
  let recorded = validCommit(manifestCommit);
  if (manifestCommit != null && !recorded) return null;
  if (!checkout && !fs.existsSync(path.join(directory, '.git'))) return recorded;
  let head = readCleanGitHead(directory);
  if (!head || (recorded && recorded.toLowerCase() !== head.toLowerCase())) return null;
  return head;
}

/**
 * @param {unknown} entry
 * @param {string|null} version
 * @returns {boolean}
 */
function matchesPackageVersion(entry, version) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !version) return false;
  if (hasExplicitInvalidVersion(entry.version)) return false;
  let declared = validVersion(entry.version);
  return !declared || declared === version;
}

/**
 * The release manifest of a staged release directory, or null.
 * @param {string} releaseDir
 * @returns {{commit: string, version?: string, stateSchema?: number, builtAt?: number, builtBy?: string|null, packages?: Record<string, {version?: string, commit?: string}>}|null}
 */
export function readReleaseManifest(releaseDir) {
  let manifest = readIdentityManifest(releaseDir);
  return validCommit(manifest?.commit) ? manifest : null;
}

/** @param {string} releaseDir */
function readIdentityManifest(releaseDir) {
  let manifest = readJson(path.join(releaseDir, RELEASE_MANIFEST));
  return manifest && typeof manifest === 'object' && !Array.isArray(manifest)
    && (manifest.commit === null || validCommit(manifest.commit))
    ? manifest
    : null;
}

/**
 * Resolve a bundled package's version and commit from the release manifest or its git checkout.
 * Returns null fields when the package is missing, release.json is malformed/mismatched, or versions disagree.
 * @param {string} root Portal release or checkout directory
 * @param {string} packageName directory name under packages/
 * @param {ReturnType<typeof readReleaseManifest>} [manifest]
 * @returns {BundledPackageIdentity}
 */
export function readBundledPackageIdentity(root, packageName, manifest = readIdentityManifest(root)) {
  let manifestExists = fs.existsSync(path.join(root, RELEASE_MANIFEST));
  if ((manifestExists && !manifest) || hasPortalVersionMismatch(root, manifest)) {
    return {
      version: null,
      commit: null,
    };
  }
  let packagesField = manifest?.packages;
  if (packagesField !== undefined && packagesField !== null
    && (typeof packagesField !== 'object' || Array.isArray(packagesField))) {
    return {
      version: null,
      commit: null,
    };
  }
  let packageDir = path.join(root, 'packages', packageName);
  if (!fs.existsSync(packageDir)) {
    return {
      version: null,
      commit: null,
    };
  }
  let pkg = readJson(path.join(packageDir, 'package.json'));
  let pkgVersion = validVersion(pkg?.version);
  if (!pkgVersion) {
    return {
      version: null,
      commit: null,
    };
  }
  let hasEntry = Boolean(packagesField && Object.hasOwn(packagesField, packageName));
  if (hasEntry) {
    let entry = packagesField[packageName];
    if (!matchesPackageVersion(entry, pkgVersion)) {
      return {
        version: null,
        commit: null,
      };
    }
    return {
      version: pkgVersion,
      commit: resolveSourceCommit(
        packageDir,
        entry.commit,
        fs.existsSync(path.join(root, '.git')),
      ),
    };
  }
  return {
    version: pkgVersion,
    commit: resolveSourceCommit(packageDir, null, fs.existsSync(path.join(root, '.git'))),
  };
}

/**
 * @param {string} [root] the release or checkout directory
 * @returns {BuildIdentity}
 */
export function readBuildIdentity(root = PORTAL_ROOT) {
  let manifestExists = fs.existsSync(path.join(root, RELEASE_MANIFEST));
  let manifest = readIdentityManifest(root);
  let pkg = readJson(path.join(root, 'package.json'));
  let pkgVersion = validVersion(pkg?.version);
  let manifestVersion = validVersion(manifest?.version);
  if (!pkgVersion || (manifestExists && !manifest) || hasPortalVersionMismatch(root, manifest, pkgVersion)) {
    return {
      commit: null,
      version: null,
      agentPool: {
        version: null,
        commit: null,
      },
      stateSchema: Number.isInteger(manifest?.stateSchema) ? manifest.stateSchema : STATE_SCHEMA_VERSION,
      releaseDir: root,
    };
  }
  return {
    commit: resolveSourceCommit(root, manifest?.commit, fs.existsSync(path.join(root, '.git'))),
    version: manifestVersion ?? pkgVersion,
    agentPool: readBundledPackageIdentity(root, 'agent-pool-mcp', manifest),
    stateSchema: Number.isInteger(manifest?.stateSchema) ? manifest.stateSchema : STATE_SCHEMA_VERSION,
    releaseDir: root,
  };
}

/**
 * @param {{commit: string|null, releaseDir: string}} identity
 * @returns {boolean}
 */
export function hasRecoverableBuild(identity) {
  if (!validCommit(identity?.commit) || !identity.releaseDir) return false;
  let restored = readBuildIdentity(identity.releaseDir);
  return restored.commit === identity.commit && fs.existsSync(path.join(identity.releaseDir, 'index.js'));
}

let cached = null;

/** @returns {BuildIdentity} the identity of the running build (read once) */
export function currentBuildIdentity() {
  cached ??= readBuildIdentity();
  return cached;
}
