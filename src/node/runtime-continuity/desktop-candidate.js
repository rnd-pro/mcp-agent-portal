import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';

import { currentBuildIdentity, readBuildIdentity } from './build-identity.js';
import { readGeneration } from './generation.js';
import {
  compareVersions,
  dependencyInventory,
  DESKTOP_PACKAGES,
  fileSha256,
  readJson,
  releaseIdentity,
  requireBundledDependencies,
  validateCandidateManifest,
} from './desktop-candidate-manifest.js';
import { extractDesktopArchive, verifyDesktopTree } from './desktop-candidate-archive.js';

const APP = 'Agent Portal.app';
const MANIFEST_LIMIT = 32 * 1024 * 1024;

/**
 * @typedef {object} DesktopCandidate
 * @property {string} commit
 * @property {string} version
 * @property {string} releaseDir
 * @property {string} appPath
 * @property {string} notes
 * @property {string} digest authenticated ZIP SHA256
 */

/** @param {string} stateDir @returns {string} */
function updatesDir(stateDir) {
  if (!path.isAbsolute(stateDir)) throw new Error('An absolute state directory is required.');
  return path.join(stateDir, 'runtime-continuity', 'desktop-updates');
}

/** @param {string} file @returns {import('node:fs').Stats} */
function regularFile(file) {
  let stat = fs.lstatSync(file);
  if (!stat.isFile() || fs.realpathSync(file) !== path.resolve(file)) throw new Error('Unsafe desktop file.');
  return stat;
}

/** @param {string} directory @returns {void} */
function protectedDirectory(directory) {
  let stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || fs.realpathSync(directory) !== directory || (stat.mode & 0o022) ||
    (process.getuid && stat.uid !== process.getuid())) throw new Error('Unsafe desktop directory.');
}

/** @param {string} stateDir @returns {crypto.KeyObject} */
function trustedKey(stateDir) {
  protectedDirectory(updatesDir(stateDir));
  let file = path.join(updatesDir(stateDir), 'trusted-public-key.pem');
  let stat = regularFile(file);
  if ((stat.mode & 0o022) || (process.getuid && stat.uid !== process.getuid()) || stat.size > 16384) {
    throw new Error('Unsafe desktop trust key permissions.');
  }
  let pem = fs.readFileSync(file, 'utf8');
  if (!/^-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----\s*$/.test(pem)) {
    throw new Error('A provisioned public key is required.');
  }
  let key = crypto.createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('An Ed25519 public key is required.');
  return key;
}

/** @param {Buffer} bytes @param {Buffer} signature @param {crypto.KeyObject} key */
function authenticate(bytes, signature, key) {
  let encoded = signature.toString('ascii').trim();
  let decoded = Buffer.from(encoded, 'base64');
  if (decoded.length !== 64 || decoded.toString('base64') !== encoded ||
    !crypto.verify(null, bytes, key, decoded)) throw new Error('Invalid desktop signature.');
  return validateCandidateManifest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
}

/**
 * @param {import('./desktop-candidate-manifest.js').CandidateManifest} manifest
 * @param {string} stateDir
 */
function compatible(manifest, stateDir) {
  if (process.platform !== 'darwin' || manifest.arch !== process.arch) {
    throw new Error('Desktop candidate target does not match this Mac.');
  }
  let current = currentBuildIdentity();
  let generation = readGeneration(stateDir);
  let schema = generation?.stateSchema ?? current.stateSchema;
  let version = generation?.version ?? current.version;
  let commit = generation?.commit ?? current.commit;
  if (!Number.isSafeInteger(schema) || schema < manifest.schema.min || schema > manifest.schema.max) {
    throw new Error('Desktop candidate does not support the current state schema.');
  }
  if (manifest.commit === commit || compareVersions(manifest.version, version) <= 0) {
    throw new Error('Desktop candidate is stale or would downgrade the installation.');
  }
}

/**
 * @param {string} dir
 * @param {import('./desktop-candidate-manifest.js').CandidateManifest} manifest
 * @returns {Promise<{app: string, portal: string}>}
 */
async function verifyBundle(dir, manifest) {
  let app = path.join(dir, APP);
  let contents = path.join(app, 'Contents');
  let plist = path.join(contents, 'Info.plist');
  regularFile(plist);
  let executable = fs.readFileSync(plist, 'utf8')
    .match(/<key>CFBundleExecutable<\/key>\s*<string>([\w.-]+)<\/string>/)?.[1];
  if (!executable || executable === '.' || executable === '..' ||
    !(regularFile(path.join(contents, 'MacOS', executable)).mode & 0o111)) {
    throw new Error('The desktop app executable is missing or invalid.');
  }
  let root = path.join(app, 'Contents', 'Resources', 'runtime');
  let portal = path.join(root, 'agent-portal');
  let node = path.join(root, 'node', 'bin', 'node');
  let release = path.join(portal, 'release.json');
  regularFile(release);
  if (!(regularFile(node).mode & 0o111)) throw new Error('The bundled Node binary is not executable.');
  regularFile(path.join(portal, 'index.js'));
  regularFile(path.join(portal, 'package.json'));
  let identity = readJson(release);
  let inventory = dependencyInventory(portal);
  if (!isDeepStrictEqual(identity, releaseIdentity(manifest)) ||
    await fileSha256(node) !== manifest.node.sha256 ||
    await fileSha256(path.join(portal, 'package-lock.json')) !== manifest.lockSha256 ||
    !isDeepStrictEqual(inventory, manifest.dependencies)) {
    throw new Error('Bundled desktop identity or dependencies do not match.');
  }
  requireBundledDependencies(portal, inventory);
  for (let name of DESKTOP_PACKAGES) {
    let packageDir = path.join(portal, 'packages', name);
    if (readJson(path.join(packageDir, 'package.json')).version !== manifest.packages[name].version ||
      await fileSha256(path.join(packageDir, 'package-lock.json')) !== manifest.packages[name].lockSha256) {
      throw new Error(`Bundled package does not match: ${name}`);
    }
  }
  let build = readBuildIdentity(portal);
  if (build.commit !== manifest.commit || build.version !== manifest.version ||
    build.stateSchema !== manifest.stateSchema) throw new Error('Bundled build identity does not match.');
  regularFile(path.join(portal, 'src', 'node', 'server', 'backend.js'));
  regularFile(path.join(portal, 'dist', 'web', 'index.html'));
  return { app, portal };
}

/**
 * Read a bounded source file or HTTPS response. Redirects are refused.
 * @param {string|URL} source
 * @param {string} name
 * @returns {Promise<import('node:stream').Readable>}
 */
async function sourceStream(source, name) {
  if (typeof source === 'string') {
    let file = path.join(source, name);
    regularFile(file);
    return fs.createReadStream(file);
  }
  let response = await fetch(new URL(name, source), { redirect: 'error', signal: AbortSignal.timeout(300_000) });
  if (!response.ok || !response.body) throw new Error(`Desktop download failed (${response.status}).`);
  return Readable.fromWeb(response.body);
}

/**
 * @param {string|URL} source
 * @param {string} name
 * @param {number} limit
 * @returns {Promise<Buffer>}
 */
async function sourceBytes(source, name, limit) {
  let chunks = [];
  let size = 0;
  for await (let chunk of await sourceStream(source, name)) {
    size += chunk.length;
    if (size > limit) throw new Error('Desktop metadata exceeds its limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Re-authenticate both the archived payload and every extracted file before activation.
 * @param {{stateDir: string, digest: string}} options
 * @returns {Promise<DesktopCandidate>}
 */
export async function verifyDesktopCandidate({ stateDir, digest }) {
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid desktop digest.');
  let dir = path.join(updatesDir(stateDir), 'staged', digest);
  protectedDirectory(path.dirname(dir));
  protectedDirectory(dir);
  let manifestFile = path.join(dir, 'candidate.json');
  let signatureFile = path.join(dir, 'candidate.sig');
  let archive = path.join(dir, 'candidate.zip');
  if (regularFile(manifestFile).size > MANIFEST_LIMIT || regularFile(signatureFile).size > 256) {
    throw new Error('Desktop metadata exceeds its limit.');
  }
  let manifest = authenticate(fs.readFileSync(manifestFile), fs.readFileSync(signatureFile), trustedKey(stateDir));
  compatible(manifest, stateDir);
  if (manifest.payload.sha256 !== digest || regularFile(archive).size !== manifest.payload.bytes ||
    await fileSha256(archive) !== digest) throw new Error('Desktop payload does not match.');
  await verifyDesktopTree(archive, dirTree(dir));
  let { app, portal } = await verifyBundle(dirTree(dir), manifest);
  return { commit: manifest.commit, version: manifest.version, releaseDir: portal, appPath: app,
    notes: manifest.notes, digest };
}

/** @param {string} dir @returns {string} */
function dirTree(dir) {
  return path.join(dir, 'app');
}

/**
 * Stage an authenticated candidate without activating or pausing intake.
 * @param {{source: string|URL, stateDir: string}} options
 * @returns {Promise<DesktopCandidate>}
 */
export async function stageDesktopCandidate({ source, stateDir }) {
  let location;
  if (typeof source === 'string' && path.isAbsolute(source)) {
    location = path.resolve(source);
    if (fs.realpathSync(location) !== location || !fs.statSync(location).isDirectory()) {
      throw new Error('A real absolute staging directory is required.');
    }
  } else {
    location = new URL(source);
    if (location.protocol !== 'https:' || location.username || location.password || location.search || location.hash) {
      throw new Error('An HTTPS directory URL without credentials, query or fragment is required.');
    }
    if (!location.pathname.endsWith('/')) location.pathname += '/';
  }
  let key = trustedKey(stateDir);
  let bytes = await sourceBytes(location, 'candidate.json', MANIFEST_LIMIT);
  let signature = await sourceBytes(location, 'candidate.sig', 256);
  let manifest = authenticate(bytes, signature, key);
  compatible(manifest, stateDir);
  let root = path.join(updatesDir(stateDir), 'staged');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  protectedDirectory(root);
  let temp = fs.mkdtempSync(path.join(root, '.incoming-'));
  try {
    let count = 0;
    let limit = new Transform({
      transform(chunk, encoding, callback) {
        count += chunk.length;
        callback(count > manifest.payload.bytes ? new Error('Desktop payload exceeds its size.') : null, chunk);
      },
    });
    let archive = path.join(temp, 'candidate.zip');
    await pipeline(await sourceStream(location, 'candidate.zip'), limit,
      fs.createWriteStream(archive, { flags: 'wx', mode: 0o600 }));
    if (count !== manifest.payload.bytes || await fileSha256(archive) !== manifest.payload.sha256) {
      throw new Error('Desktop payload does not match.');
    }
    fs.writeFileSync(path.join(temp, 'candidate.json'), bytes, { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(path.join(temp, 'candidate.sig'), signature, { flag: 'wx', mode: 0o600 });
    fs.mkdirSync(dirTree(temp), { mode: 0o700 });
    await extractDesktopArchive(archive, dirTree(temp));
    await verifyDesktopTree(archive, dirTree(temp));
    await verifyBundle(dirTree(temp), manifest);
    let final = path.join(root, manifest.payload.sha256);
    try {
      fs.renameSync(temp, final);
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      protectedDirectory(final);
      if (!fs.readFileSync(path.join(final, 'candidate.json')).equals(bytes)) {
        throw new Error('A different desktop manifest already uses this payload.');
      }
      return await verifyDesktopCandidate({ stateDir, digest: manifest.payload.sha256 });
    }
    let appPath = path.join(dirTree(final), APP);
    let releaseDir = path.join(appPath, 'Contents', 'Resources', 'runtime', 'agent-portal');
    return { commit: manifest.commit, version: manifest.version, releaseDir, appPath,
      notes: manifest.notes, digest: manifest.payload.sha256 };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
