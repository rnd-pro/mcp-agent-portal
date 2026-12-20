import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * @typedef {object} DesktopIdentity
 * @property {1} format
 * @property {string} commit full source revision
 * @property {string} version Portal package version
 * @property {number} stateSchema written schema
 * @property {{min: number, max: number}} schema readable schema range
 * @property {'darwin'} platform
 * @property {'arm64'|'x64'} arch
 * @property {{version: string, sha256: string}} node
 * @property {{rust: string, cargoLockSha256: string, desktopLockSha256: string}} build
 * @property {string} lockSha256 Portal lockfile SHA256
 * @property {Record<string, {version: string, commit: string, lockSha256: string}>} packages
 * @property {Record<string, string>} dependencies installed package paths and versions
 */

/**
 * @typedef {DesktopIdentity & {notes: string, payload: {bytes: number, sha256: string}}} CandidateManifest
 */

export const DESKTOP_PACKAGES = [
  'agent-pool-mcp',
  'project-graph-mcp',
  'symbiote-ui',
  'symbiote-engine',
];

/** @param {Buffer|string} value @returns {string} */
export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** @param {string} file @returns {Promise<string>} */
export async function fileSha256(file) {
  let hash = crypto.createHash('sha256');
  for await (let chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** @param {string} file @returns {*} */
export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * Inventory every installed package, including nested and scoped packages.
 * @param {string} portalDir
 * @returns {Record<string, string>}
 */
export function dependencyInventory(portalDir) {
  let result = {};
  function visit(modules, prefix) {
    if (!fs.existsSync(modules)) return;
    for (let name of fs.readdirSync(modules).sort()) {
      if (name.startsWith('.')) continue;
      let location = path.join(modules, name);
      if (fs.lstatSync(location).isSymbolicLink()) throw new Error('Linked dependencies are not supported.');
      if (name.startsWith('@')) {
        visit(location, `${prefix}/${name}`);
        continue;
      }
      let pkg = readJson(path.join(location, 'package.json'));
      if (typeof pkg.version !== 'string' || !pkg.version) throw new Error(`Unversioned package: ${name}`);
      let key = `${prefix}/${name}`;
      result[key] = pkg.version;
      visit(path.join(location, 'node_modules'), `${key}/node_modules`);
    }
  }
  visit(path.join(portalDir, 'node_modules'), 'node_modules');
  for (let name of DESKTOP_PACKAGES) {
    visit(path.join(portalDir, 'packages', name, 'node_modules'), `packages/${name}/node_modules`);
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b, 'en')));
}

/**
 * Ensure every required dependency resolves inside the bundle.
 * @param {string} portalDir
 * @param {Record<string, string>} inventory
 * @returns {void}
 */
export function requireBundledDependencies(portalDir, inventory) {
  let roots = ['', ...DESKTOP_PACKAGES.map(name => `packages/${name}`), ...Object.keys(inventory)];
  for (let root of roots) {
    let directory = path.join(portalDir, root);
    let pkg = readJson(path.join(directory, 'package.json'));
    for (let name of Object.keys(pkg.dependencies ?? {})) {
      if (Object.hasOwn(pkg.optionalDependencies ?? {}, name)) continue;
      if (!/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) || name.split('/').some(part => part === '..')) {
        throw new Error('Invalid bundled dependency name.');
      }
      let parent = directory;
      let found = false;
      while (parent === portalDir || parent.startsWith(portalDir + path.sep)) {
        let file = path.join(parent, 'node_modules', name, 'package.json');
        if (fs.existsSync(file)) {
          found = true;
          break;
        }
        if (parent === portalDir) break;
        parent = path.dirname(parent);
      }
      if (!found) throw new Error(`Missing bundled dependency ${name} for ${root || 'Portal'}.`);
    }
  }
}

/** @param {string} value @returns {boolean} */
export function validVersion(value) {
  return typeof value === 'string' &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.test(value) &&
    !value.split('-').slice(1).join('-').split('.').some(part => /^0\d+$/.test(part));
}

/** @param {string} left @param {string} right @returns {number} */
export function compareVersions(left, right) {
  if (!validVersion(left) || !validVersion(right)) throw new Error('Invalid desktop version.');
  let split = value => {
    let [base, ...pre] = value.split('-');
    return [base.split('.').map(BigInt), pre.join('-').split('.').filter(Boolean)];
  };
  let [a, ap] = split(left);
  let [b, bp] = split(right);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  if (!ap.length || !bp.length) return ap.length === bp.length ? 0 : ap.length ? -1 : 1;
  for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
    if (ap[i] === bp[i]) continue;
    if (ap[i] === undefined || bp[i] === undefined) return ap[i] === undefined ? -1 : 1;
    let an = /^\d+$/.test(ap[i]);
    let bn = /^\d+$/.test(bp[i]);
    if (an && bn) return BigInt(ap[i]) > BigInt(bp[i]) ? 1 : -1;
    if (an !== bn) return an ? -1 : 1;
    return ap[i] > bp[i] ? 1 : -1;
  }
  return 0;
}

/** @param {DesktopIdentity} value @returns {DesktopIdentity} */
export function validateDesktopManifest(value) {
  let hash = item => typeof item === 'string' && /^[a-f0-9]{64}$/.test(item);
  let object = item => item && typeof item === 'object' && !Array.isArray(item);
  let commit = item => typeof item === 'string' && /^[a-f0-9]{40}$/.test(item);
  if (!object(value) || value.format !== 1 || !commit(value.commit) ||
    !validVersion(value.version) || value.platform !== 'darwin' || !['arm64', 'x64'].includes(value.arch) ||
    !Number.isSafeInteger(value.stateSchema) || value.stateSchema < 1 ||
    !Number.isSafeInteger(value.schema?.min) || value.schema.min < 1 ||
    value.schema.max !== value.stateSchema || value.schema.min > value.schema.max ||
    !validVersion(value.node?.version) || !hash(value.node?.sha256) || !hash(value.lockSha256) ||
    typeof value.build?.rust !== 'string' || !value.build.rust.trim() || value.build.rust.length > 256 ||
    !hash(value.build.cargoLockSha256) || !hash(value.build.desktopLockSha256) ||
    !object(value.packages) || Object.keys(value.packages).length !== DESKTOP_PACKAGES.length ||
    !object(value.dependencies) || !Object.keys(value.dependencies).length) {
    throw new Error('Incomplete desktop manifest.');
  }
  for (let name of DESKTOP_PACKAGES) {
    let pkg = value.packages[name];
    if (!validVersion(pkg?.version) || !commit(pkg?.commit) || !hash(pkg?.lockSha256)) {
      throw new Error(`Invalid package pin: ${name}`);
    }
  }
  for (let [name, version] of Object.entries(value.dependencies)) {
    let prefixes = ['node_modules/', ...DESKTOP_PACKAGES.map(pkg => `packages/${pkg}/node_modules/`)];
    let prefix = prefixes.find(item => name.startsWith(item));
    let parts = prefix ? name.slice(prefix.length).split('/node_modules/') : [];
    if (!parts.length || parts.some(part => !/^(?:@[\w.-]+\/)?[\w.-]+$/.test(part)) ||
      name.split('/').some(part => part === '.' || part === '..') || typeof version !== 'string' || !version) {
      throw new Error('Invalid dependency pin.');
    }
  }
  return value;
}

/** @param {CandidateManifest} value @returns {CandidateManifest} */
export function validateCandidateManifest(value) {
  validateDesktopManifest(value);
  if (typeof value.notes !== 'string' || !value.notes.trim() || value.notes.length > 65536 ||
    !Number.isSafeInteger(value.payload?.bytes) || value.payload.bytes < 1 ||
    value.payload.bytes > 2 ** 31 || !/^[a-f0-9]{64}$/.test(value.payload?.sha256)) {
    throw new Error('Invalid desktop payload or release notes.');
  }
  return value;
}

/** @param {CandidateManifest} manifest @returns {DesktopIdentity} */
export function releaseIdentity(manifest) {
  let identity = { ...manifest };
  delete identity.notes;
  delete identity.payload;
  return identity;
}
