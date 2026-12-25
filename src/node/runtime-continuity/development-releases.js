import { Readable } from 'node:stream';

import { compareVersions, validVersion } from './desktop-candidate-manifest.js';

const REPOSITORY = 'rnd-pro/mcp-agent-portal';
const MAX_PAGES = 10;
const ASSETS = ['candidate.json', 'candidate.sig', 'candidate.zip'];
const DOWNLOAD_HOSTS = ['release-assets.githubusercontent.com', 'objects.githubusercontent.com'];

export class DevelopmentRateLimitError extends Error {
  /** @param {number|null} [resetAt] */
  constructor(resetAt = null) {
    super('GitHub release API rate limit reached.');
    this.name = 'DevelopmentRateLimitError';
    this.resetAt = resetAt;
  }
}

/** @param {Response} response @returns {number|null} */
function parseRateLimitReset(response) {
  let retryAfter = Number(response.headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Date.now() + retryAfter * 1000;
  let resetSeconds = Number(response.headers.get('x-ratelimit-reset'));
  if (Number.isFinite(resetSeconds) && resetSeconds > 0) return resetSeconds * 1000;
  return null;
}

/** @param {Response} response @returns {Promise<Readable>} */
async function responseStream(response) {
  if (response.status !== 200 || !response.body) {
    let rateLimited = response.status === 429
      || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0');
    let resetAt = rateLimited ? parseRateLimitReset(response) : null;
    await response.body?.cancel();
    if (rateLimited) throw new DevelopmentRateLimitError(resetAt);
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

/**
 * @param {number} page
 * @param {AbortSignal} signal
 * @param {string|null} [etag]
 * @returns {Promise<{releases: Release[], etag: string|null, notModified: boolean}>}
 */
async function releasePage(page, signal, etag = null) {
  let headers = { Accept: 'application/vnd.github+json' };
  if (page === 1 && etag) headers['If-None-Match'] = etag;
  let response = await fetch(`https://api.github.com/repos/${REPOSITORY}/releases?per_page=100&page=${page}`, {
    headers,
    redirect: 'error',
    credentials: 'omit',
    signal,
  });
  let responseEtag = response.headers.get('etag') || null;
  if (page === 1 && etag && response.status === 304) {
    await response.body?.cancel();
    return { releases: [], etag: responseEtag || etag, notModified: true };
  }
  let chunks = [];
  let size = 0;
  for await (let chunk of await responseStream(response)) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw new Error('GitHub release list exceeds its limit.');
    chunks.push(chunk);
  }
  let releases = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!Array.isArray(releases) || releases.length > 100) throw new Error('Invalid GitHub release list.');
  return { releases, etag: responseEtag, notModified: false };
}

/**
 * Ignore API-provided URLs. Rank candidate tags by version across the entire search window.
 * @param {string} currentVersion
 * @param {{etag?: string|null}} [options]
 * @returns {Promise<{releases: DevelopmentRelease[], truncated: boolean, signal: AbortSignal, etag: string|null, notModified: boolean}>}
 */
export async function developmentReleases(currentVersion, { etag = null } = {}) {
  let signal = AbortSignal.timeout(60_000);
  /** @type {DevelopmentRelease[]} */
  let releases = [];
  let truncated = false;
  let pageOneEtag = null;
  let singlePage = false;
  for (let page = 1; page <= MAX_PAGES; page++) {
    let result = await releasePage(page, signal, page === 1 ? etag : null);
    if (result.notModified) {
      return { releases: [], truncated: false, signal, etag: result.etag, notModified: true };
    }
    if (page === 1) {
      pageOneEtag = result.etag;
      singlePage = result.releases.length < 100;
    }
    for (let entry of result.releases) {
      let asset = developmentAsset(entry, signal);
      if (asset && compareVersions(asset.version, currentVersion) > 0) releases.push(asset);
    }
    truncated = result.releases.length === 100;
    if (!truncated) break;
  }
  releases.sort((left, right) => compareVersions(right.version, left.version));
  // Only cache an ETag when the entire release window fit on page 1.
  return { releases, truncated, signal, etag: singlePage ? pageOneEtag : null, notModified: false };
}

/**
 * @param {string} commit
 * @param {{status?: string, base_commit?: {sha?: string}}} comparison GitHub's answer for `<commit>...main`
 * @returns {boolean}
 */
export function containedInMain(commit, { status, base_commit: base }) {
  return base?.sha === commit && ['ahead', 'identical'].includes(status);
}

/**
 * Whether the published main branch contains a commit, asked from the trusted repository and not from a local checkout.
 * @param {string} commit
 * @returns {Promise<boolean>} false for a commit GitHub does not know
 */
export async function commitOnMain(commit) {
  if (!/^[a-f0-9]{40}$/.test(commit)) return false;
  // The second page leaves out the list of changed files.
  let response = await fetch(`https://api.github.com/repos/${REPOSITORY}/compare/${commit}...main?per_page=1&page=2`, {
    headers: { Accept: 'application/vnd.github+json' },
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) {
    await response.body?.cancel();
    return false;
  }
  if (response.status !== 200) await responseStream(response);
  return containedInMain(commit, await response.json());
}
