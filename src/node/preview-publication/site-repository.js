import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compactRedacted } from '../chat-events/redaction.js';
import { git as runGit } from '../git-command.js';
import { changedPaths, commitMessageRefusal } from '../workflow-commit-gate.js';
import { PreviewRefusal } from './preview-refusal.js';
import { runCommand } from './run-command.js';
import {
  activeShare, applyPublication, applyRemoval, assertOnePreview, readCatalog, REGISTRY_FILE, SHARES_FILE,
} from './site-change.js';

// The host's path to the site repository: a temporary checkout of the freshly fetched branch, one preview changed, the
// site's own checks, one commit and a push without force. The branch itself is the record: a commit names the card and
// the content hash, so a repeated request finds what already landed. A branch that moved starts the work again.

const PUSH_ATTEMPTS = 3;
const NETWORK_TIMEOUT_MS = 5 * 60_000;
const CHECK_TIMEOUT_MS = 20 * 60_000;
const SETTINGS = [
  'checkout',
  'repository',
  'branch',
  'siteUrl',
];
const PUSH_VARIABLE = /^[A-Z][A-Z0-9_]*$/;
// Names that choose the programs Git runs, the configuration it reads or the host it reaches.
const RESERVED_VARIABLE = /^(?:PATH|HOME|SHELL|ENV|IFS|(?:GIT|NODE|SSH|LD|DYLD|XDG|BASH|CURL|SSL)_.*|.*_PROXY)$/;
const TOOL_TIMEOUT_MS = 30_000;

/**
 * @typedef {{ enabled: boolean, checkout: string, repository: string, branch: string, siteUrl: string, pushEnvironment?: Record<string, string> }} PreviewSettings
 * @typedef {{ kind: 'publish'|'remove', slug: string, title: string, type: string, source?: string, contentHash?: string, sourceRevision?: string, card: string, newLink?: boolean }} SiteRequest
 * @typedef {{ commit: string, share: import('./site-change.js').SiteShare, catalog: import('./site-change.js').SiteCatalog, repeated: boolean }} SiteResult
 */

/**
 * @param {any} settings `agentPortal.previewPublication`
 * @returns {PreviewRefusal|null}
 */
export function settingsRefusal(settings) {
  if (settings?.enabled !== true) return new PreviewRefusal('feature_off', 'preview publication is off on this host; the owner turns it on in the settings');
  let missing = SETTINGS.filter(key => typeof settings[key] !== 'string' || !settings[key].trim());
  if (missing.length) return new PreviewRefusal('not_configured', `preview publication lacks these settings: ${missing.join(', ')}`);
  return pushEnvironmentRefusal(settings.pushEnvironment);
}

function pushEnvironmentRefusal(variables) {
  if (variables === undefined) return null;
  if (!variables || typeof variables !== 'object' || Array.isArray(variables)) {
    return new PreviewRefusal('not_configured', 'pushEnvironment must be an object of variable names and text values');
  }
  let invalid = Object.keys(variables).find(name => !PUSH_VARIABLE.test(name) || RESERVED_VARIABLE.test(name)
    || typeof variables[name] !== 'string' || variables[name].includes('\0'));
  return invalid === undefined ? null : new PreviewRefusal('not_configured', `pushEnvironment does not accept this variable or its value: ${invalid}`);
}

function repositoryId(url) {
  return url.trim().replace(/^[a-z+]+:\/\/(?:[^@/]+@)?/i, '').replace(/^[^@/]+@([^:/]+):/, '$1/').replace(/(?:\.git)?\/*$/, '');
}

/**
 * @param {{ git?: typeof runGit, run?: typeof runCommand }} [options]
 */
export function createSiteRepository({ git = runGit, run = runCommand } = {}) {
  async function gitOrFail(args, cwd, code, reason) {
    let result = await git(args, cwd, { timeout: NETWORK_TIMEOUT_MS });
    if (!result.ok) throw new PreviewRefusal(code, reason);
    return result.stdout;
  }

  async function assertRepository({ checkout, repository }) {
    for (let flags of [[], ['--push']]) {
      let url = await gitOrFail(['remote', 'get-url', ...flags, 'origin'], checkout, 'site_unavailable', 'the configured site checkout has no origin');
      if (repositoryId(url) !== repositoryId(repository)) {
        throw new PreviewRefusal('site_unavailable', 'the origin of the site checkout is not the configured repository');
      }
    }
  }

  async function fetchBranch({ checkout, branch }) {
    let ref = `refs/remotes/origin/${branch}`;
    await gitOrFail(['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:${ref}`], checkout, 'site_unavailable', 'the site branch could not be fetched');
    return (await gitOrFail(['rev-parse', '--verify', `${ref}^{commit}`], checkout, 'site_unavailable', 'the site branch cannot be read')).trim();
  }

  async function catalogAt(checkout, base) {
    let [registry, shares] = await Promise.all([REGISTRY_FILE, SHARES_FILE].map(async file =>
      JSON.parse(await gitOrFail(['show', `${base}:${file}`], checkout, 'site_unavailable', `the site has no ${file}`))));
    return {
      registry,
      shares,
    };
  }

  // The last commit that touched the preview's folder says whose preview it is and which content it holds.
  async function landedPreview(checkout, base, slug) {
    let format = ['%H', ...['Card', 'Preview-Content'].map(key => `%(trailers:key=${key},valueonly,separator=%x2C)`)].join('%x00');
    let log = await gitOrFail(['log', '-1', `--format=${format}`, base, '--', `apps/${slug}`], checkout, 'site_unavailable', 'the site history cannot be read');
    let [commit, card, contentHash] = log.trim().split('\0');
    return commit ? {
      commit,
      card,
      contentHash,
    } : null;
  }

  /** @returns {Promise<SiteResult|null>} the result when nothing is left to push, or null */
  async function landedResult({ settings, base, catalog, request }) {
    let { slug } = request;
    let landed = await landedPreview(settings.checkout, base, slug);
    let shares = catalog.shares.shares.filter(share => share.demos?.includes(slug));
    let present = landed || shares.length || catalog.registry.demos.some(demo => demo.slug === slug);
    if (!present && request.kind === 'remove') throw new PreviewRefusal('not_published', 'the site has no such preview');
    if (!present) return null;
    if (landed?.card !== request.card) {
      throw new PreviewRefusal('slug_taken', 'this slug belongs to other work on the site, or someone else changed the preview; choose another slug or ask the owner');
    }
    let share = activeShare(catalog, slug);
    if (request.kind === 'remove') {
      if (share && share.demos.length > 1) throw new PreviewRefusal('owner_decision_required', 'the link also opens other demos; ask the owner to revoke it');
      return share ? null : {
        commit: landed.commit,
        share: shares.at(-1),
        catalog,
        repeated: true,
      };
    }
    if (!share && !request.newLink) throw new PreviewRefusal('owner_decision_required', 'the link of this preview was revoked; only a person may publish it under a new one');
    return share && landed.contentHash === request.contentHash ? {
      commit: landed.commit,
      share,
      catalog,
      repeated: true,
    } : null;
  }

  // Share tokens never leave this module in a reason.
  function failure(dir) {
    return async (code, reason, output = '') => {
      let text = output;
      let catalog = await readCatalog(dir).catch(() => null);
      for (let { token } of catalog?.shares.shares ?? []) text = text.replaceAll(token, '<share>');
      let detail = compactRedacted(text.trim().split('\n').slice(-12).join('\n'), 600);
      return new PreviewRefusal(code, detail ? `${reason}: ${detail}` : reason);
    };
  }

  async function assertTools(cwd) {
    for (let tool of ['node', 'npm']) {
      let result = await run(tool, ['--version'], {
        cwd,
        timeout: TOOL_TIMEOUT_MS,
      });
      if (!result.ok) throw new PreviewRefusal('tool_missing', `${tool} ${result.missing ? 'cannot be found on the PATH of' : 'does not start from'} Agent Portal on this host; the site checks need it`);
    }
  }

  async function check(dir, fail) {
    let steps = [
      ['npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], 'the site dependencies could not be installed'],
      ['npm', ['run', 'ci:build'], 'the checks of the site failed'],
      ['node', ['scripts/staticDeploy.mjs', '--dry-run'], 'the deploy dry run of the site failed'],
    ];
    for (let [command, args, reason] of steps) {
      let result = await run(command, args, {
        cwd: dir,
        timeout: CHECK_TIMEOUT_MS,
      });
      if (!result.ok) throw await fail('site_checks_failed', reason, result.output);
    }
  }

  async function commitChange({ dir, base, before, request }) {
    let { slug } = request;
    let removal = request.kind === 'remove';
    let fail = failure(dir);
    if (removal) {
      await applyRemoval({
        dir,
        share: activeShare(before, slug),
        run,
        fail,
      });
    } else {
      await applyPublication({
        dir,
        preview: request,
        source: request.source,
        run,
        fail,
      });
    }
    let changed = await changedPaths(dir);
    if (!changed.ok) throw new PreviewRefusal('site_unavailable', 'the prepared change cannot be read');
    let paths = changed.entries.map(entry => entry.path);
    let after = await readCatalog(dir);
    assertOnePreview({
      before,
      after,
      paths,
      slug,
      removal,
    });
    await gitOrFail(['add', '-A', '--', ...paths], dir, 'commit_failed', 'the prepared change cannot be staged');
    if (!removal) await assertComplete(dir, slug);
    await check(dir, fail);
    let subject = `feat(preview): ${removal ? 'revoke' : 'publish'} ${slug}`;
    let messageProblem = commitMessageRefusal({ subject });
    if (messageProblem) throw new PreviewRefusal('invalid_slug', messageProblem);
    let trailers = [`Card: ${request.card}`];
    if (!removal) trailers.push(`Source-Revision: ${request.sourceRevision}`, `Preview-Content: ${request.contentHash}`);
    let committed = await git(['commit', '-q', '-m', subject, '-m', trailers.join('\n')], dir);
    if (!committed.ok) throw await fail('commit_failed', 'the commit was refused', committed.stderr || committed.stdout);
    let range = await gitOrFail(['diff', '--name-only', '--no-renames', '-z', base, 'HEAD'], dir, 'commit_failed', 'the commit cannot be read');
    assertOnePreview({
      before,
      after,
      paths: range.split('\0').filter(Boolean),
      slug,
      removal,
    });
    return {
      commit: (await gitOrFail(['rev-parse', 'HEAD'], dir, 'commit_failed', 'the commit cannot be read')).trim(),
      catalog: after,
    };
  }

  // A file the site's own ignore rules drop would be missing from the published preview.
  async function assertComplete(dir, slug) {
    let ignored = await gitOrFail(['ls-files', '-z', '--others', '--', `apps/${slug}`], dir, 'commit_failed', 'the prepared change cannot be read');
    let [file] = ignored.split('\0').filter(Boolean);
    if (file) throw new PreviewRefusal('invalid_preview', `the site ignores this file name: ${file.slice(`apps/${slug}/`.length)}`);
  }

  /**
   * @param {{ settings: PreviewSettings, base: string, before: import('./site-change.js').SiteCatalog, request: SiteRequest }} input
   * @returns {Promise<SiteResult|null>} null when the branch moved and the work starts again
   */
  async function pushChange({ settings, base, before, request }) {
    let { checkout, branch, pushEnvironment } = settings;
    await assertTools(checkout);
    let holder = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-preview-site-'));
    let dir = path.join(holder, 'site');
    try {
      await gitOrFail(['worktree', 'add', '--detach', dir, base], checkout, 'site_unavailable', 'no clean checkout of the site could be made');
      let { commit, catalog } = await commitChange({
        dir,
        base,
        before,
        request,
      });
      let share = request.kind === 'remove' ? activeShare(before, request.slug) : activeShare(catalog, request.slug);
      let result = {
        commit,
        share,
        catalog,
        repeated: false,
      };
      let push = await git(['push', '--porcelain', 'origin', `${commit}:refs/heads/${branch}`], dir, {
        timeout: NETWORK_TIMEOUT_MS,
        env: pushEnvironment,
      });
      if (push.ok) return result;
      // The answer of a push can be lost after it landed: only the branch tells.
      let head = await fetchBranch(settings).catch(() => {
        throw new PreviewRefusal('push_unconfirmed', 'the push gave no answer and the site branch cannot be read; ask again to settle it');
      });
      if ((await git(['merge-base', '--is-ancestor', commit, head], checkout)).ok) return result;
      // Git reports a ref the repository rejected on its own line; a local hook stops the push before that.
      let rejected = /^!\t/m.test(push.stdout);
      if (rejected && head !== base) return null;
      let output = `${push.stdout}\n${push.stderr}`.replace(/^(?:To |error: failed to push ).*$/gm, '');
      for (let value of Object.values(pushEnvironment ?? {})) {
        if (value.length >= 8) output = output.replaceAll(value, '[redacted]');
      }
      let hookRefused = push.code === 1 && !rejected;
      throw await failure(dir)(
        hookRefused ? 'push_refused_by_host' : 'push_failed',
        hookRefused ? 'a Git hook of this host refused the push' : 'the push to the site repository failed',
        output,
      );
    } finally {
      await git(['worktree', 'remove', '--force', dir], checkout);
      await fs.rm(holder, {
        recursive: true,
        force: true,
      });
    }
  }

  /**
   * Brings one publication or removal to the site branch, once.
   * @param {PreviewSettings} settings
   * @param {SiteRequest} request
   * @returns {Promise<SiteResult>}
   */
  async function deliver(settings, request) {
    await assertRepository(settings);
    for (let attempt = 1; attempt <= PUSH_ATTEMPTS; attempt += 1) {
      let base = await fetchBranch(settings);
      let before = await catalogAt(settings.checkout, base);
      let landed = await landedResult({
        settings,
        base,
        catalog: before,
        request,
      });
      let result = landed ?? await pushChange({
        settings,
        base,
        before,
        request,
      });
      if (result) return result;
    }
    throw new PreviewRefusal('site_busy', `the site branch moved during ${PUSH_ATTEMPTS} attempts; ask again later`);
  }

  /**
   * The preview files of a commit, for the comparison with what the site serves.
   * @param {PreviewSettings} settings
   * @param {string} commit
   * @param {string} slug
   * @returns {Promise<Array<{ path: string, blob: string, html: string|null }>>}
   */
  async function previewFiles({ checkout }, commit, slug) {
    let folder = `apps/${slug}/`;
    let read = 'the published commit cannot be read';
    let tree = await gitOrFail(['ls-tree', '-r', '-z', commit, '--', folder], checkout, 'site_unavailable', read);
    let changed = await gitOrFail(['diff-tree', '-r', '-z', '--name-only', '--no-commit-id', '--root', commit, '--', folder], checkout, 'site_unavailable', read);
    let recent = new Set(changed.split('\0'));
    let files = tree.split('\0').filter(Boolean).map(line => {
      let [meta, file] = line.split('\t');
      return {
        file,
        blob: meta.split(' ')[2],
      };
    }).filter(({ file }) => file === `${folder}index.html` || recent.has(file));
    return Promise.all(files.map(async ({ file, blob }) => ({
      path: file.slice(folder.length),
      blob,
      html: /\.html$/i.test(file) ? await gitOrFail(['cat-file', 'blob', blob], checkout, 'site_unavailable', read) : null,
    })));
  }

  return {
    deliver,
    previewFiles,
  };
}
