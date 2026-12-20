import { Readable } from 'node:stream';

import { compareVersions, validVersion } from './desktop-candidate-manifest.js';

const REPOSITORY = 'rnd-pro/mcp-agent-portal';
const MAX_PAGES = 10;
const ASSETS = ['candidate.json', 'candidate.sig', 'candidate.zip'];
const DOWNLOAD_HOSTS = ['release-assets.githubusercontent.com', 'objects.githubusercontent.com'];

/** @param {Response} response @returns {Promise<Readable>} */
async function responseStream(response) {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error('GitHub release request failed.');
  }
  let body = /** @type {import('node:stream/web').ReadableStream<Uint8Array>} */ (response.body);
  return Readable.fromWeb(body);
}

/** @param {string} version @param {string} name @param {AbortSignal} signal @returns {Promise<Readable>} */
async function download(version, name, signal) {
  if (!ASSETS.includes(name)) throw new Error('Unknown Development asset.');
  let url = `https://github.com/${REPOSITORY}/releases/download/development-${version}/${name}`;
  /** @type {RequestInit} */
  let options = { redirect: 'manual', credentials: 'omit', signal };
  let response = await fetch(url, options);
  if (![301, 302, 303, 307, 308].includes(response.status)) return responseStream(response);
  await response.body?.cancel();
  let location = response.headers.get('location');
  if (!location) throw new Error('Missing GitHub asset redirect.');
  let target = new URL(location);
  if (target.protocol !== 'https:' || target.username || target.password || target.port || target.hash ||
    !DOWNLOAD_HOSTS.includes(target.hostname)) throw new Error('Unexpected GitHub asset redirect.');
  return responseStream(await fetch(target, options));
}

/**
 * @typedef {{name: string, state: string, size: number, digest: string}} ReleaseAsset
 * @typedef {{draft: boolean, prerelease: boolean, immutable: boolean, tag_name: string,
 *   assets: ReleaseAsset[]}} Release
 * @typedef {{version: string, payload: ReleaseAsset, manifest: ReleaseAsset, signature: ReleaseAsset,
 *   open: (name: string) => Promise<Readable>}} DevelopmentRelease
 */

/** @param {Release} release @param {AbortSignal} signal @returns {DevelopmentRelease|null} */
function developmentAsset(release, signal) {
  if (release?.draft !== false || release.prerelease !== true || release.immutable !== true ||
    !Array.isArray(release.assets) || release.assets.length !== ASSETS.length ||
    typeof release.tag_name !== 'string' || !release.tag_name.startsWith('development-')) return null;
  let version = release.tag_name.slice('development-'.length);
  if (version.length > 128 || !validVersion(version)) return null;
  let [manifest, signature, payload] = ASSETS.map(name => release.assets.find(asset => asset?.name === name));
  if (!manifest || !signature || !payload) return null;
  for (let asset of [manifest, signature, payload]) {
    if (asset.state !== 'uploaded' || !Number.isSafeInteger(asset.size) || asset.size < 1 ||
      typeof asset.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) return null;
  }
  return {
    version, manifest, signature, payload,
    open: name => download(version, name, name === 'candidate.zip' ? AbortSignal.timeout(300_000) : signal),
  };
}

/** @param {number} page @param {AbortSignal} signal @returns {Promise<Release[]>} */
async function releasePage(page, signal) {
  let response = await fetch(`https://api.github.com/repos/${REPOSITORY}/releases?per_page=100&page=${page}`, {
    headers: { Accept: 'application/vnd.github+json' },
    redirect: 'error',
    credentials: 'omit',
    signal,
  });
  let chunks = [];
  let size = 0;
  for await (let chunk of await responseStream(response)) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw new Error('GitHub release list exceeds its limit.');
    chunks.push(chunk);
  }
  let releases = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!Array.isArray(releases) || releases.length > 100) throw new Error('Invalid GitHub release list.');
  return releases;
}

/**
 * Ignore API-provided URLs. Rank candidate tags by version across the entire search window.
 * @param {string} currentVersion
 * @returns {Promise<{releases: DevelopmentRelease[], truncated: boolean, signal: AbortSignal}>}
 */
export async function developmentReleases(currentVersion) {
  let signal = AbortSignal.timeout(60_000);
  /** @type {DevelopmentRelease[]} */
  let releases = [];
  let truncated = false;
  for (let page = 1; page <= MAX_PAGES; page++) {
    let entries = await releasePage(page, signal);
    for (let entry of entries) {
      let asset = developmentAsset(entry, signal);
      if (asset && compareVersions(asset.version, currentVersion) > 0) releases.push(asset);
    }
    truncated = entries.length === 100;
    if (!truncated) break;
  }
  releases.sort((left, right) => compareVersions(right.version, left.version));
  return { releases, truncated, signal };
}
