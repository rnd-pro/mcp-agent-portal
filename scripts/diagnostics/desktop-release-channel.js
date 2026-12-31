import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  readJson,
  sha256,
  validateCandidateManifest,
} from '../../src/node/runtime-continuity/desktop-candidate-manifest.js';
import {
  validateDesktopArchive,
  verifyDesktopTree,
} from '../../src/node/runtime-continuity/desktop-candidate-archive.js';

const RELEASE = path.join('Contents', 'Resources', 'runtime', 'agent-portal', 'release.json');
const ASSETS = ['candidate.json', 'candidate.sig', 'candidate.zip'];

/** @returns {NodeJS.ProcessEnv} */
function zipEnv() {
  let env = { ...process.env };
  delete env.ZIPOPT;
  delete env.ZIP;
  return env;
}

/**
 * GitHub-shaped asset record of a file in a release folder.
 * @param {string} dir
 * @param {string} name
 */
function assetOf(dir, name) {
  let bytes = fs.readFileSync(path.join(dir, name));
  return { name, state: 'uploaded', size: bytes.length, digest: `sha256:${sha256(bytes)}` };
}

/**
 * Rewrite releases.json from the three files now in the folder.
 * @param {string} dir
 * @param {string} version
 */
export function writeReleases(dir, version) {
  let release = {
    draft: false,
    prerelease: true,
    immutable: true,
    tag_name: `development-${version}`,
    assets: ASSETS.map(name => assetOf(dir, name)),
  };
  fs.writeFileSync(path.join(dir, 'releases.json'), `${JSON.stringify([release], null, 2)}\n`);
}

/**
 * Zip a built app, authenticate it and publish it as a fixture Development release in a new folder.
 * @param {{app: string, dir: string, privateKey: import('node:crypto').KeyObject, notes: string}} options
 * @returns {Promise<{version: string, commit: string, digest: string, notes: string}>}
 */
export async function publishFixtureRelease({ app, dir, privateKey, notes }) {
  fs.mkdirSync(dir, { mode: 0o700 });
  let parent = path.dirname(app);
  let archive = path.join(dir, 'candidate.zip');
  execFileSync('/usr/bin/zip', ['-q', '-X', '-y', '-r', archive, path.basename(app)], { cwd: parent, env: zipEnv() });
  validateDesktopArchive(archive);
  await verifyDesktopTree(archive, parent);
  let release = readJson(path.join(app, RELEASE));
  let payload = fs.readFileSync(archive);
  let manifest = validateCandidateManifest({
    ...release,
    notes,
    payload: { bytes: payload.length, sha256: sha256(payload) },
  });
  let bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'candidate.json'), bytes);
  fs.writeFileSync(path.join(dir, 'candidate.sig'), `${crypto.sign(null, bytes, privateKey).toString('base64')}\n`);
  writeReleases(dir, release.version);
  return { version: release.version, commit: release.commit, digest: manifest.payload.sha256, notes };
}

/**
 * Provision the Ed25519 trust key the installed app reads, in private folders.
 * @param {string} stateDir
 * @param {crypto.KeyObject} publicKey
 */
export function provisionTrust(stateDir, publicKey) {
  let root = path.join(stateDir, 'runtime-continuity');
  let updates = path.join(root, 'desktop-updates');
  fs.mkdirSync(updates, { recursive: true, mode: 0o700 });
  fs.chmodSync(root, 0o700);
  fs.chmodSync(updates, 0o700);
  fs.writeFileSync(path.join(updates, 'trusted-public-key.pem'), publicKey.export({ type: 'spki', format: 'pem' }), {
    mode: 0o600,
  });
}
