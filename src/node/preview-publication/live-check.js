import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { activeShare } from './site-change.js';

// Checks a publication on the live site as a client without a login. A problem never quotes the address: it holds the
// share token.

const REQUEST_TIMEOUT_MS = 30_000;
const SAMPLED_FILES = 40;

function blobId(body) {
  return createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex');
}

// The site adds its own tags right after `<head>` and leaves the rest of a page as it is.
function sameHtml(served, source) {
  let head = source.match(/<head\b[^>]*>/i);
  if (!head) return served === source;
  let split = head.index + head[0].length;
  return served.startsWith(source.slice(0, split)) && served.endsWith(source.slice(split));
}

/**
 * @param {string} siteUrl
 * @param {string} token
 * @param {string} slug
 * @returns {string}
 */
export function previewLink(siteUrl, token, slug) {
  return `${siteUrl.replace(/\/+$/, '')}/p/${token}/${slug}/`;
}

/**
 * @param {{ siteUrl: string, slug: string, result: import('./site-repository.js').SiteResult, files: Array<{ path: string, blob: string, html: string|null }>, removal: boolean, fetchImpl: typeof fetch }} input
 * @returns {Promise<string|null>} the first problem, or null when every check passed
 */
async function liveProblem({ siteUrl, slug, result, files, removal, fetchImpl }) {
  let get = address => fetchImpl(address, {
    credentials: 'omit',
    redirect: 'follow',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  let site = siteUrl.replace(/\/+$/, '');
  let link = previewLink(site, result.share.token, slug);
  let page = await get(link);
  if (removal) return page.status === 404 ? null : `the removed link still answers HTTP ${page.status}`;
  if (page.status !== 200) return `the link answers HTTP ${page.status}`;
  if (page.url && page.url !== link) return 'the link redirects to another address';
  if (!/noindex/i.test(page.headers.get('x-robots-tag') ?? '')) return 'the link has no noindex header';
  for (let file of files.slice(0, SAMPLED_FILES)) {
    let address = file.path === 'index.html' ? link : link + file.path.split('/').map(encodeURIComponent).join('/');
    let served = await get(address);
    let current = served.status === 200 && (file.html === null
      ? blobId(Buffer.from(await served.arrayBuffer())) === file.blob
      : sameHtml(await served.text(), file.html));
    if (!current) return `the site does not serve this revision of ${file.path} yet`;
  }
  if ((await get(`${site}/${slug}/`)).status !== 404) return 'the preview opens without its link';
  let catalog = await get(`${site}/apps.registry.json`);
  if (catalog.status !== 200) return `the site catalog answers HTTP ${catalog.status}`;
  if ((await catalog.json()).demos?.some(demo => demo.slug === slug)) return 'the preview is listed in the site catalog';
  let older = result.catalog.registry.demos.map(demo => demo.slug)
    .filter(other => other !== slug)
    .map(other => ({
      slug: other,
      share: activeShare(result.catalog, other),
    })).find(({ share }) => share);
  if (!older) return null;
  let { status } = await get(previewLink(site, older.share.token, older.slug));
  return status === 200 ? null : `an older preview (${older.slug}) answers HTTP ${status}`;
}

/**
 * Repeats the live checks until they pass or the time is over: the site builds after the push.
 * @param {Omit<Parameters<typeof liveProblem>[0], 'fetchImpl'> & { fetchImpl?: typeof fetch, timeoutMs: number, pauseMs: number }} input
 * @returns {Promise<string|null>} the remaining problem, or null
 */
export async function waitForLive({ timeoutMs, pauseMs, fetchImpl = fetch, ...input }) {
  let deadline = Date.now() + timeoutMs;
  for (;;) {
    let problem = await liveProblem({
      ...input,
      fetchImpl,
    }).catch(() => 'the site could not be reached');
    if (!problem || Date.now() + pauseMs > deadline) return problem;
    await delay(pauseMs);
  }
}
