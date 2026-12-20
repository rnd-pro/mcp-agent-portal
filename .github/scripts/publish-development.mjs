import { execFileSync, spawn } from 'node:child_process';
import { createPublicKey, verify } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import {
  fileSha256,
  validateCandidateManifest,
} from '../../src/node/runtime-continuity/desktop-candidate-manifest.js';

const { BUILD_RUN, SOURCE_SHA, SIGNATURE, PUBLIC_KEY, GITHUB_REPOSITORY } = process.env;
const REPO = `repos/${GITHUB_REPOSITORY}`;
const NAMES = ['candidate.json', 'candidate.sig', 'candidate.zip'];
const WORKFLOW = '.github/workflows/development-build.yml';
const MANIFEST_LIMIT = 32 * 1024 * 1024;
const ARTIFACT_LIMIT = 2 ** 31 + MANIFEST_LIMIT + 4 * 1024 * 1024;

/** @param {string} route @param {...string} args @returns {*} */
function api(route, ...args) {
  try {
    let result = execFileSync('gh', ['api', `${REPO}/${route}`, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    return JSON.parse(result);
  } catch {
    throw new Error(`GitHub request failed for ${route}.`);
  }
}

/** @param {string} command @param {string[]} args @param {string} file @param {number} limit */
async function saveBounded(command, args, file, limit) {
  let child = spawn(command, args, {
    stdio: ['ignore', 'pipe', 'ignore'], timeout: 600_000,
    env: command === 'gh' ? process.env : {},
  });
  let size = 0;
  try {
    let [status] = await Promise.all([
      once(child, 'close'),
      pipeline(child.stdout, async function* (chunks) {
        for await (let chunk of chunks) {
          size += chunk.length;
          if (size > limit) throw new Error('Size limit exceeded.');
          yield chunk;
        }
      }, fs.createWriteStream(file, { flags: 'wx' })),
    ]);
    if (status[0] !== 0 || !size) throw new Error('Incomplete output.');
  } catch {
    child.kill();
    throw new Error(`Could not obtain ${file} within its size and time limits.`);
  }
  return size;
}

/** @returns {Promise<string>} */
async function downloadBuild() {
  let route = `actions/runs/${BUILD_RUN}`;
  let run = api(route);
  if (run.event !== 'push' || run.head_branch !== 'release/development' ||
    run.head_sha !== SOURCE_SHA || run.head_repository?.full_name !== GITHUB_REPOSITORY ||
    run.path !== WORKFLOW || run.conclusion !== 'success') {
    throw new Error('Expected a successful Development push build of the reviewed commit.');
  }
  let source = api(`contents/${WORKFLOW}?ref=${SOURCE_SHA}`);
  let trusted = execFileSync('git', ['rev-parse', `${process.env.GITHUB_SHA}:${WORKFLOW}`], {
    cwd: original, encoding: 'utf8',
  }).trim();
  if (source.type !== 'file' || source.path !== WORKFLOW || source.sha !== trusted) {
    throw new Error('Build workflow differs from the trusted default branch revision.');
  }
  let name = `unsigned-${SOURCE_SHA}-${run.run_attempt}`;
  let result = api(`${route}/artifacts?name=${name}`);
  let artifact = result.artifacts[0];
  if (result.total_count !== 1 || artifact?.name !== name || artifact.expired ||
    !Number.isSafeInteger(artifact.id) || !Number.isSafeInteger(artifact.size_in_bytes) ||
    artifact.size_in_bytes < 1 || artifact.size_in_bytes > ARTIFACT_LIMIT ||
    !/^sha256:[a-f0-9]{64}$/.test(artifact.digest)) {
    throw new Error('Expected one current unsigned artifact with a digest.');
  }
  let size = await saveBounded('gh', ['api', `${REPO}/actions/artifacts/${artifact.id}/zip`],
    'unsigned.zip', artifact.size_in_bytes);
  if (size !== artifact.size_in_bytes) throw new Error('Build artifact size mismatch.');
  return artifact.digest;
}

/** @returns {Promise<string>} */
async function authenticate() {
  let digest = await downloadBuild();
  if (digest !== `sha256:${await fileSha256('unsigned.zip')}`) {
    throw new Error('Build artifact digest mismatch.');
  }
  await saveBounded('unzip', ['-p', 'unsigned.zip', 'candidate.json'], 'candidate.json', MANIFEST_LIMIT);
  let bytes = fs.readFileSync('candidate.json');
  let key = createPublicKey(PUBLIC_KEY);
  let signature = Buffer.from(SIGNATURE, 'base64');
  if (key.asymmetricKeyType !== 'ed25519' || signature.length !== 64 ||
    signature.toString('base64') !== SIGNATURE || !verify(null, bytes, key, signature)) {
    throw new Error('Offline approval signature rejected.');
  }
  let json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  let manifest = validateCandidateManifest(JSON.parse(json));
  if (manifest.commit !== SOURCE_SHA || manifest.arch !== 'arm64' || manifest.platform !== 'darwin') {
    throw new Error('Signed source or platform mismatch.');
  }
  await saveBounded('unzip', ['-p', 'unsigned.zip', 'candidate.zip'], 'candidate.zip', manifest.payload.bytes);
  if (fs.statSync('candidate.zip').size !== manifest.payload.bytes ||
    await fileSha256('candidate.zip') !== manifest.payload.sha256) {
    throw new Error('Signed payload mismatch.');
  }
  fs.writeFileSync('candidate.sig', `${SIGNATURE}\n`, { flag: 'wx' });
  return `development-${manifest.version}`;
}

/** @param {number} id @param {string} tag @param {boolean} draft @param {Map<string, string>} digests */
function checkRelease(id, tag, draft, digests) {
  let ref = api(`git/ref/tags/${tag}`);
  let release = api(`releases/${id}`);
  if (ref.object.type !== 'commit' || ref.object.sha !== SOURCE_SHA ||
    release.id !== id || release.target_commitish !== SOURCE_SHA ||
    release.tag_name !== tag || release.draft !== draft || !release.prerelease ||
    (!draft && !release.immutable) || release.assets.length !== NAMES.length) {
    throw new Error('Release state, tag or asset count mismatch.');
  }
  for (let name of NAMES) {
    let asset = release.assets.find(item => item.name === name);
    if (asset?.state !== 'uploaded' || asset.size !== fs.statSync(name).size ||
      asset.digest !== digests.get(name)) {
      throw new Error(`Release asset verification failed for ${name}.`);
    }
  }
}

/** @param {string} tag */
async function publish(tag) {
  let existing = execFileSync('gh', [
    'api', '--paginate', `${REPO}/releases?per_page=100`, '--jq', '.[].tag_name',
  ], { encoding: 'utf8' });
  if (existing.split('\n').includes(tag)) throw new Error('Release or draft already exists.');
  api('git/refs', '-f', `ref=refs/tags/${tag}`, '-f', `sha=${SOURCE_SHA}`);
  let draft = api('releases', '-f', `tag_name=${tag}`, '-f', `target_commitish=${SOURCE_SHA}`,
    '-f', `name=Development ${tag.slice('development-'.length)}`, '-F', 'draft=true',
    '-F', 'prerelease=true', '-f', 'make_latest=false');
  if (!draft.draft || !draft.prerelease || draft.tag_name !== tag || draft.assets.length) {
    throw new Error('Expected a new empty Development draft.');
  }
  let digests = new Map();
  for (let name of NAMES) {
    digests.set(name, `sha256:${await fileSha256(name)}`);
    let url = `https://uploads.github.com/${REPO}/releases/${draft.id}/assets?name=${name}`;
    let response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${process.env.GH_TOKEN}`,
        'Content-Type': 'application/octet-stream',
      },
      body: await fs.openAsBlob(name),
    });
    if (response.status !== 201) throw new Error(`Upload failed for ${name} (HTTP ${response.status}).`);
  }
  checkRelease(draft.id, tag, true, digests);
  api(`releases/${draft.id}`, '-X', 'PATCH', '-F', 'draft=false', '-f', 'make_latest=false');
  checkRelease(draft.id, tag, false, digests);
  console.log(`Verified immutable Development prerelease ${tag}.`);
}

if (!/^[1-9]\d*$/.test(BUILD_RUN) || !/^[a-f0-9]{40}$/.test(SOURCE_SHA)) {
  throw new Error('Expected numeric build run ID and full reviewed SHA.');
}
let directory = fs.mkdtempSync(path.join(os.tmpdir(), 'development-'));
const original = process.cwd();
try {
  process.chdir(directory);
  await publish(await authenticate());
} finally {
  process.chdir(original);
  fs.rmSync(directory, { recursive: true, force: true });
}
