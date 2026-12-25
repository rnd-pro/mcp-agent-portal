// The unsigned artifact of a Development build: download, digest, and a manifest that names the authorized commit.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { RightRefusal } from '../main-rights/rights.js';
import { fileSha256, sha256, validateCandidateManifest } from './desktop-candidate-manifest.js';

const MANIFEST_LIMIT = 32 * 1024 * 1024;
const ARTIFACT_LIMIT = 2 ** 31 + MANIFEST_LIMIT + 4 * 1024 * 1024;
const EXTRACT_LIMIT_MS = 10 * 60_000;

/** @param {string} archive @param {string} name @param {string} file @param {number} limit */
async function extract(archive, name, file, limit) {
  let child = spawn('/usr/bin/unzip', ['-p', archive, name], { env: {}, stdio: ['ignore', 'pipe', 'ignore'], timeout: EXTRACT_LIMIT_MS });
  let size = 0;
  let bound = new Transform({
    transform(chunk, _encoding, done) {
      size += chunk.length;
      done(size > limit ? new Error('Size limit exceeded') : null, chunk);
    },
  });
  try {
    let [[code]] = await Promise.all([
      once(child, 'close'),
      pipeline(child.stdout, bound, fs.createWriteStream(file, { flags: 'wx', mode: 0o600 })),
    ]);
    if (code !== 0) throw new Error('Incomplete archive');
  } catch {
    child.kill();
    throw new RightRefusal('artifact_invalid', `The build artifact has no usable ${name}`);
  }
}

/** @param {string} file */
function manifestOf(file) {
  try {
    return validateCandidateManifest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file))));
  } catch {
    throw new RightRefusal('artifact_invalid', 'The manifest of the build is invalid');
  }
}

/**
 * Bring the unsigned candidate of a build into a new folder. Whatever differs from the authorized commit refuses.
 * @param {import('./development-github.js').DevelopmentGithub} github
 * @param {{commit: string, version: string, runId: number, attempt: number}} wanted
 * @param {string} directory new folder; the caller removes it
 * @returns {Promise<{digest: string, manifestSha256: string}>} `digest`: SHA-256 of the payload
 */
export async function fetchUnsignedCandidate(github, { commit, version, runId, attempt }, directory) {
  let artifact = await github.unsignedArtifact({ commit, runId, attempt });
  if (!artifact || artifact.expired || !Number.isSafeInteger(artifact.id) || !/^sha256:[a-f0-9]{64}$/.test(artifact.digest)
    || !(artifact.size_in_bytes > 0 && artifact.size_in_bytes <= ARTIFACT_LIMIT)) {
    throw new RightRefusal('artifact_missing', 'The build has no usable unsigned artifact');
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  let archive = path.join(directory, 'unsigned.zip');
  await github.downloadArtifact(artifact.id, archive, artifact.size_in_bytes);
  if (artifact.digest !== `sha256:${await fileSha256(archive)}`) {
    throw new RightRefusal('artifact_digest', 'The downloaded artifact differs from the digest GitHub names');
  }
  let manifestFile = path.join(directory, 'candidate.json');
  let payloadFile = path.join(directory, 'candidate.zip');
  await extract(archive, 'candidate.json', manifestFile, MANIFEST_LIMIT);
  let manifest = manifestOf(manifestFile);
  if (manifest.commit !== commit) throw new RightRefusal('manifest_commit', 'The manifest names another commit');
  if (manifest.version !== version) throw new RightRefusal('manifest_version', 'The manifest names another version');
  if (manifest.arch !== process.arch) throw new RightRefusal('manifest_platform', 'The build is for another kind of Mac');
  await extract(archive, 'candidate.zip', payloadFile, manifest.payload.bytes);
  fs.rmSync(archive);
  if (fs.statSync(payloadFile).size !== manifest.payload.bytes || await fileSha256(payloadFile) !== manifest.payload.sha256) {
    throw new RightRefusal('payload_hash', 'The payload differs from its manifest');
  }
  return { digest: manifest.payload.sha256, manifestSha256: sha256(fs.readFileSync(manifestFile)) };
}
