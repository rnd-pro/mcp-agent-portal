import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { PreviewRefusal } from './preview-refusal.js';

// One change of the site checkout, made by the site's own scripts, and the check that it touches one preview only.

export const REGISTRY_FILE = 'apps.registry.json';
export const SHARES_FILE = 'shares.json';
const SCRIPT_TIMEOUT_MS = 5 * 60_000;

/**
 * @typedef {{ slug: string, visibility?: string, home?: unknown, sourceDir?: string, links?: string[] }} SiteDemo
 * @typedef {{ token: string, demos?: string[], revoked?: boolean }} SiteShare
 * @typedef {{ registry: { demos: SiteDemo[] }, shares: { shares: SiteShare[] } }} SiteCatalog
 * @typedef {(command: string, args: string[], options: { cwd: string, timeout: number }) => Promise<{ ok: boolean, output: string, missing?: boolean }>} RunCommand
 */

/**
 * @param {SiteCatalog} catalog
 * @param {string} slug
 * @returns {SiteShare|null} the link in use, the same one the site's scripts reuse
 */
export function activeShare(catalog, slug) {
  return catalog.shares.shares.find(share => !share.revoked && share.demos?.includes(slug)) ?? null;
}

/**
 * @param {string} dir
 * @returns {Promise<SiteCatalog>}
 */
export async function readCatalog(dir) {
  let [registry, shares] = await Promise.all([REGISTRY_FILE, SHARES_FILE].map(async file =>
    JSON.parse(await fs.readFile(path.join(dir, file), 'utf8'))));
  return {
    registry,
    shares,
  };
}

/**
 * @param {{ dir: string, preview: { slug: string, title: string, type: string }, source: string, run: RunCommand, fail: (code: string, reason: string, output?: string) => Promise<Error> }} input
 */
export async function applyPublication({ dir, preview, source, run, fail }) {
  let { slug, title, type } = preview;
  let script = async (name, ...args) => {
    let result = await run('node', [`scripts/${name}.mjs`, ...args], {
      cwd: dir,
      timeout: SCRIPT_TIMEOUT_MS,
    });
    if (!result.ok) throw await fail('site_script_failed', `${name} failed`, result.output);
  };
  let appDir = path.join(dir, 'apps', slug);
  await fs.rm(appDir, {
    recursive: true,
    force: true,
  });
  if (type === 'album') {
    await script('createReviewAlbum', slug, '--src', source, '--title', title);
    return;
  }
  // The script registers new demos only: a revision drops its own entry first and is registered again.
  let { registry } = await readCatalog(dir);
  registry.demos = registry.demos.filter(demo => demo.slug !== slug);
  await fs.writeFile(path.join(dir, REGISTRY_FILE), `${JSON.stringify(registry, null, 2)}\n`);
  await script('createStaticApp', slug, title);
  await fs.rm(appDir, {
    recursive: true,
    force: true,
  });
  await fs.cp(source, appDir, {
    recursive: true,
  });
  if (!activeShare(await readCatalog(dir), slug)) await script('shareToken', 'add', title, slug);
}

/**
 * @param {{ dir: string, share: SiteShare, run: RunCommand, fail: (code: string, reason: string, output?: string) => Promise<Error> }} input
 */
export async function applyRemoval({ dir, share, run, fail }) {
  let result = await run('node', ['scripts/shareToken.mjs', 'revoke', share.token], {
    cwd: dir,
    timeout: SCRIPT_TIMEOUT_MS,
  });
  if (!result.ok) throw await fail('site_script_failed', 'shareToken failed', result.output);
}

function withoutDemo(registry, slug) {
  return {
    ...registry,
    demos: registry.demos.filter(demo => demo.slug !== slug),
  };
}

/**
 * Refuses a change that reaches past one preview: another path, another registry entry, another share, or a listing.
 * @param {{ before: SiteCatalog, after: SiteCatalog, paths: string[], slug: string, removal: boolean }} input
 */
export function assertOnePreview({ before, after, paths, slug, removal }) {
  let allowed = file => file === SHARES_FILE || (!removal && (file === REGISTRY_FILE || file.startsWith(`apps/${slug}/`)));
  let foreign = paths.find(file => !allowed(file));
  if (foreign) throw new PreviewRefusal('foreign_change', `the change would touch a file of the site outside this preview: ${foreign}`);
  if (!isDeepStrictEqual(withoutDemo(before.registry, slug), withoutDemo(after.registry, slug))) {
    throw new PreviewRefusal('foreign_change', 'the change would alter other entries of the site registry');
  }
  let demo = after.registry.demos.find(item => item.slug === slug);
  if (!removal && (demo?.visibility !== 'unlisted' || demo.home || demo.sourceDir !== `apps/${slug}` || demo.links?.length)) {
    throw new PreviewRefusal('foreign_change', 'the preview must be registered as unlisted, with no links to other demos');
  }
  let known = before.shares.shares;
  let expected = removal
    ? known.map(share => (share === activeShare(before, slug) ? { ...share, revoked: true } : share))
    : known;
  let added = after.shares.shares.slice(known.length);
  let addedOk = removal || activeShare(before, slug)
    ? added.length === 0
    : added.length === 1 && !added[0].revoked && isDeepStrictEqual(added[0].demos, [slug]);
  if (!addedOk || !isDeepStrictEqual(after.shares.shares.slice(0, known.length), expected)) {
    throw new PreviewRefusal('foreign_change', 'the change would alter other share links');
  }
}
