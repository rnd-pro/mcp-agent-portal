import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compactRedacted } from '../chat-events/redaction.js';
import { git as runGit } from '../git-command.js';
import { inPublicationTurn, SITE_CHECKOUT } from '../shared-copy/copy-limit.js';
import { runProcessWithWatchdog } from '../ops/process.js';
import { hasEndedOwner, makeScratchFolder, removeScratchFolder } from '../scratch-folder.js';
import { commitMessageRefusal } from '../workflow-commit-gate.js';
import { liveEvidence } from './live-evidence.js';
import { copiedContentHash, ignoredFiles } from './preview-content.js';
import { PreviewRefusal, withoutLinks } from './preview-refusal.js';
import { COMMIT_ALLOWANCE, grantsAllowance, grantsLargeFiles, LARGE_FILE_BYTES } from './commit-allowance.js';

// The host's path to a site repository: a temporary checkout of the freshly fetched branch, one change made and checked
// by the site's own command, one commit and one push without force. What a preview looks like on the site is known only
// to that command. The branch is the record: a commit names card, preview and content, so a repeated request finds it.

const NETWORK_TIMEOUT_MS = 5 * 60_000;
const COMMAND_TIMEOUT_MS = 30 * 60_000;
const VERIFY_SECONDS = 15 * 60;
const OUTPUT_LIMIT = 64 * 1024 * 1024;
const { prefix: CHECKOUT_PREFIX, folder: CHECKOUT_FOLDER } = SITE_CHECKOUT;
const REMOVED = 'removed';
const COMMAND_VARIABLE = /^(?:PATH|HOME|USER|LANG|TMPDIR|TEMP|SystemRoot)$/;
const PUSH_VARIABLE = /^(?!GIT_)[A-Z_][A-Z0-9_]*$/i;

/**
 * @typedef {{ enabled: boolean, checkout: string, branch: string, command: string[], paths: string[], pushEnvironment?: Record<string, string> }} PreviewSettings
 * @typedef {{ kind: 'publish'|'remove', slug: string, title?: string, source?: string, contentHash?: string, sourceRevision?: string, card: string, rule: import('../team-memory/project-rule.js').ProjectRule, link: string|null, pushedContent?: string|null, person: boolean }} SiteRequest
 * @typedef {{ commit: string|null, link: string|null, repeated: boolean }} SiteResult
 */

/**
 * @param {any} settings `agentPortal.previewPublication`
 * @returns {PreviewRefusal|null}
 */
export function settingsRefusal(settings) {
  if (settings?.enabled !== true) return new PreviewRefusal('feature_off', 'preview publication is off on this host; the owner turns it on in the settings');
  let isText = value => typeof value === 'string' && value.trim() !== '';
  let isList = value => Array.isArray(value) && value.length > 0 && value.every(isText);
  let isEnvironment = value => value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).every(([name, item]) => PUSH_VARIABLE.test(name) && typeof item === 'string');
  let valid = {
    checkout: isText(settings.checkout),
    branch: isText(settings.branch),
    command: isList(settings.command),
    paths: isList(settings.paths) && settings.paths.some(item => item.includes('{slug}')),
    pushEnvironment: settings.pushEnvironment === undefined || isEnvironment(settings.pushEnvironment),
  };
  let missing = Object.keys(valid).filter(key => !valid[key]);
  return missing.length ? new PreviewRefusal('not_configured', `preview publication lacks these settings, or their value is invalid: ${missing.join(', ')}`) : null;
}

/**
 * Runs work one at a time, in the order it was asked for.
 * @returns {<T>(work: () => T|Promise<T>) => Promise<T>}
 */
export function createTurns() {
  let last = Promise.resolve();
  return work => {
    let turn = last.then(work);
    last = turn.then(() => {}, () => {});
    return turn;
  };
}

/**
 * @param {{ git?: typeof runGit, allowance?: import('./commit-allowance.js').CommitAllowance|null }} [options] `allowance` is
 *   the code-only seam for a test record; `null` grants nothing
 */
export function createSiteRepository({ git = runGit, allowance = COMMIT_ALLOWANCE } = {}) {
  // A fetch and a push both write the remote ref of the checkout: at the same time one of them would fail on its lock.
  let inRefTurn = createTurns();

  async function gitOrFail(args, cwd, code, reason, env) {
    let result = await git(args, cwd, { timeout: NETWORK_TIMEOUT_MS, env });
    if (!result.ok) throw failure(code, reason, result.stderr || result.stdout);
    return result.stdout;
  }

  function failure(code, reason, output = '') {
    let lines = withoutLinks(output).trim().split('\n').slice(-12);
    let detail = compactRedacted(lines.join('\n'), 600);
    return new PreviewRefusal(code, detail ? `${reason}: ${detail}` : reason);
  }

  /**
   * The repository a publication is pushed to, as the owner's rule has to name it.
   * @param {PreviewSettings} settings
   * @returns {Promise<string>} `owner/name`
   */
  async function repositoryName({ checkout }) {
    let urls = await gitOrFail(['remote', 'get-url', '--push', '--all', 'origin'], checkout, 'site_unavailable', 'the configured site checkout has no origin');
    let url = urls.trim();
    if (url.includes('\n')) throw new PreviewRefusal('site_unavailable', 'the origin of the site checkout pushes to more than one address');
    return url.replace(/(?:\.git)?\/*$/, '').split(/[/:]/).slice(-2).join('/');
  }

  async function fetchBranch({ checkout, branch }) {
    let ref = `refs/remotes/origin/${branch}`;
    await inRefTurn(() => gitOrFail(['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:${ref}`], checkout, 'site_unavailable', 'the site branch could not be fetched'));
    return (await gitOrFail(['rev-parse', '--verify', `${ref}^{commit}`], checkout, 'site_unavailable', 'the site branch cannot be read')).trim();
  }

  async function hasFiles(checkout, base, paths) {
    return Boolean(await gitOrFail(['ls-tree', '-r', '--name-only', base, '--', ...paths], checkout, 'site_unavailable', 'the site branch cannot be read'));
  }

  async function lastCommit(checkout, base, filter) {
    let format = ['%H', ...['Card', 'Preview-Content'].map(key => `%(trailers:key=${key},valueonly,separator=%x2C)`)].join('%x00');
    let log = await gitOrFail(['--literal-pathspecs', 'log', '-1', `--format=${format}`, base, ...filter], checkout, 'site_unavailable', 'the site history cannot be read');
    let [commit, card, content] = log.trim().split('\0');
    return commit ? {
      commit,
      card,
      content,
    } : null;
  }

  // A shallow checkout hides commits.
  async function isShallow(checkout) {
    return (await git(['rev-parse', '--is-shallow-repository'], checkout)).stdout.trim() !== 'false';
  }

  // Whether the readable history has, or may have, a commit of this card for the slug. A squashed message keeps the lines
  // of a commit where Git reads no trailer.
  async function mayHaveLanded(checkout, base, { slug, card }) {
    let format = '--format=%(trailers:key=Card,valueonly,separator=%x2C)%x00%B%x00';
    let log = await gitOrFail(['log', format, `--grep=^[[:space:]]*Preview: ${slug}[[:space:]]*$`, base], checkout, 'site_unavailable', 'the site history cannot be read');
    let fields = log.split('\0').slice(0, -1);
    return fields.some((field, index) => (index % 2
      ? field.split('\n').some(line => line.trim() === `Card: ${card}`)
      : !field.trim()));
  }

  // How a person settles a preview of this card that other work replaced.
  function wayOut({ slug, card }, content, shallow) {
    let complete = shallow ? 'the site checkout on this host is shallow and may hide the commits of this card: first complete it with git fetch --unshallow and ask again; if this answer stays, ' : '';
    let step = 'ask the owner to restore the preview folder on the site branch in a commit with the trailers';
    let trailers = `"Card: ${card}"${content ? ',' : ' and'} "Preview: ${slug}"`;
    let result = content ? ` and "Preview-Content: ${content}", then ask again`
      : '; the preview can then be removed, but its check cannot be repeated, because this card does not know which content reached the site';
    return `the site shows other work under this slug, and this card may have published there before; ${complete}${step} ${trailers}${result}`;
  }

  // Git still lists a checkout whose folder is gone. `git worktree prune` would also drop other people's records, whose
  // folders may only be out of reach, with their index and unreferenced commits.
  async function dropLostCheckouts(checkout) {
    let list = await git(['worktree', 'list', '--porcelain', '-z'], checkout);
    let dirs = list.stdout.split('\0').filter(line => line.startsWith('worktree ')).map(line => line.slice('worktree '.length));
    let temp = await fs.realpath(os.tmpdir());
    for (let dir of dirs) {
      let holder = path.dirname(dir);
      if (path.basename(dir) !== CHECKOUT_FOLDER || !hasEndedOwner(path.basename(holder), CHECKOUT_PREFIX)) continue;
      if (await fs.realpath(path.dirname(holder)).catch(() => null) !== temp) continue;
      let isMissing = await fs.lstat(dir).then(() => false, error => error.code === 'ENOENT');
      if (isMissing) await git(['worktree', 'remove', '--force', dir], checkout);
    }
  }

  // Gives the work a clean temporary checkout of the commit and removes it, however the work ends.
  async function inCheckout(checkout, commit, work) {
    let holder = await makeScratchFolder(CHECKOUT_PREFIX);
    let dir = path.join(holder, CHECKOUT_FOLDER);
    try {
      await dropLostCheckouts(checkout);
      await gitOrFail(['worktree', 'add', '--detach', dir, commit], checkout, 'site_unavailable', 'no clean checkout of the site could be made');
      return await work(dir);
    } finally {
      await git(['worktree', 'remove', '--force', dir], checkout);
      await removeScratchFolder(holder);
    }
  }

  // The command runs in its own process group, so it is ended when the host stops.
  function runCommand({ command: [program, ...args] }, dir, input) {
    let hostStop = new AbortController();
    let abort = () => hostStop.abort();
    process.once('exit', abort);
    return runProcessWithWatchdog(program, [...args, ...input], {
      cwd: dir,
      env: Object.fromEntries(Object.entries(process.env).filter(([name]) => COMMAND_VARIABLE.test(name))),
      collect: true,
      silent: true,
      timeoutMs: COMMAND_TIMEOUT_MS,
      inactivityMs: COMMAND_TIMEOUT_MS,
      maxBuffer: OUTPUT_LIMIT,
      signal: hostStop.signal,
    }).finally(() => process.off('exit', abort));
  }

  // The site's command changes the checkout, runs the site's checks and prints the link as its last line.
  async function runSiteCommand(settings, dir, request) {
    let input = request.kind === 'remove' ? [] : [
      `--title=${request.title}`,
      `--source=${request.source}`,
      `--revision=${request.contentHash}`,
    ];
    let { stdout } = await runCommand(settings, dir, [request.kind, `--slug=${request.slug}`, ...input]).catch(error => {
      throw failure('site_command_failed', 'the command of the site refused the change or did not run', error.stderr || error.stdout || error.message);
    });
    let link = stdout.trim().split('\n').at(-1);
    if (!/^https?:\/\/\S+$/.test(link)) throw new PreviewRefusal('site_command_failed', 'the command of the site printed no link in its last line');
    return link;
  }

  // A commit of this card and this audited revision on the site branch uses the allowance up, whatever came after it.
  async function hasLanded(checkout, base, { card, sourceRevision }) {
    let log = await gitOrFail(['log', '--format=%B%x00', `--grep=^Source-Revision: ${sourceRevision}$`, base], checkout, 'site_unavailable', 'the site history cannot be read');
    return log.split('\0').some(body => {
      let lines = body.split('\n').map(line => line.trim());
      return lines.includes(`Card: ${card}`) && lines.includes(`Source-Revision: ${sourceRevision}`);
    });
  }

  // The blob behind every path of a change, with its size in bytes; a deleted path has none. Sizes are read one at a time.
  async function changeEntries(dir, refs) {
    let raw = await gitOrFail(['diff', '--raw', '-z', '--no-renames', '--no-abbrev', ...refs], dir, 'commit_failed', 'the change cannot be read');
    let fields = raw.split('\0').filter(Boolean);
    let entries = [];
    for (let index = 0; index < fields.length; index += 2) {
      let [, , , blob, status] = fields[index].split(' ');
      let bytes = status === 'D' ? 0 : Number(await gitOrFail(['cat-file', '-s', blob], dir, 'commit_failed', 'the size of a file cannot be read'));
      entries.push({ path: fields[index + 1], bytes });
    }
    return entries;
  }

  function largeOf(entries) {
    return entries.filter(entry => entry.bytes > LARGE_FILE_BYTES).map(({ path, bytes }) => ({ path, bytes }));
  }

  // Every path of the change is counted, with renames split. The host's own counting is not read here; this preview
  // only adds paths, so a folded rename cannot change its count.
  async function commitAllowed(dir, base, request) {
    let staged = await changeEntries(dir, ['--cached', base]);
    if (!grantsAllowance(allowance, { ...allowanceFields(request), stagedFiles: staged.length })) return false;
    if (!grantsLargeFiles(allowance, largeOf(staged))) return false;
    if (await isShallow(dir)) return false;
    return !(await hasLanded(dir, base, request));
  }

  // Returns the commit and whether its push may carry the large-file variable. Both variables reach only the one commit
  // call of a granted publication; an undefined value removes an inherited variable from that call alone.
  async function commitChange(dir, base, allowed, subject, request) {
    let removal = request.kind === 'remove';
    let trailers = [
      `Card: ${request.card}`,
      `Preview: ${request.slug}`,
      `Preview-Content: ${removal ? REMOVED : request.contentHash}`,
      ...(removal ? [] : [`Source-Revision: ${request.sourceRevision}`]),
      `Permission: ${request.rule.document}@${request.rule.revision}`,
    ];
    let granted = await commitAllowed(dir, base, request);
    await gitOrFail(['commit', '-q', '-m', subject, '-m', trailers.join('\n')], dir, 'commit_failed', 'the commit was refused', {
      ALLOW_LARGE_COMMIT: granted ? '1' : undefined,
      ALLOW_LARGE_FILES: granted ? '1' : undefined,
    });
    // Read from the commit, so a file a commit hook added is seen too; the push may carry the large files only if the
    // commit still holds exactly the approved set.
    let committed = await changeEntries(dir, [base, 'HEAD']);
    let foreign = committed.map(entry => entry.path).find(file => !allowed.some(item => (item.endsWith('/') ? file.startsWith(item) : file === item)));
    if (foreign) throw new PreviewRefusal('foreign_change', `the change would touch a file of the site outside this preview: ${foreign}`);
    let commit = (await gitOrFail(['rev-parse', 'HEAD'], dir, 'commit_failed', 'the commit cannot be read')).trim();
    let largeAllowed = granted
      && grantsAllowance(allowance, { ...allowanceFields(request), stagedFiles: committed.length })
      && grantsLargeFiles(allowance, largeOf(committed));
    return { commit, largeAllowed };
  }

  function allowanceFields(request) {
    return { kind: request.kind, slug: request.slug, card: request.card, sourceRevision: request.sourceRevision };
  }

  /**
   * Brings one publication or removal to the site branch, once.
   * @param {PreviewSettings} settings
   * @param {SiteRequest} request
   * @param {() => Promise<void>} beforePush throws when the publication may not be pushed any more; the push follows at once
   * @returns {Promise<SiteResult>}
   */
  async function deliver(settings, request, beforePush) {
    let { checkout, branch, pushEnvironment } = settings;
    let { slug, card, link: knownLink } = request;
    let subject = `feat(preview): ${request.kind} ${slug}`;
    let messageProblem = commitMessageRefusal({ subject });
    if (messageProblem) throw new PreviewRefusal('invalid_slug', messageProblem);
    let place = item => item.replaceAll('{slug}', slug);
    let own = settings.paths.filter(item => item.includes('{slug}')).map(place);
    let base = await fetchBranch(settings);
    let lastChange = await lastCommit(checkout, base, ['--', ...own]);
    let landed = await lastCommit(checkout, base, [`--grep=^Preview: ${slug}$`]);
    if (lastChange && lastChange.card !== card) {
      let shallow = await isShallow(checkout);
      if (shallow || await mayHaveLanded(checkout, base, request)) {
        let known = landed?.card === card && landed.content !== REMOVED ? landed.content : null;
        throw new PreviewRefusal('slug_taken', wayOut(request, known || request.pushedContent, shallow));
      }
      throw new PreviewRefusal('slug_taken', 'this slug belongs to other work on the site; choose another slug', {
        isNotOnSite: true,
      });
    }
    if (request.kind === 'remove' && !landed && !await hasFiles(checkout, base, own)) {
      return {
        commit: null,
        link: null,
        repeated: true,
      };
    }
    if (request.kind === 'publish' && landed?.content === REMOVED && !request.person) {
      throw new PreviewRefusal('owner_decision_required', 'this preview was removed; only a person may publish it again');
    }
    let done = landed?.content === (request.kind === 'remove' ? REMOVED : request.contentHash);
    if (done && knownLink) {
      return {
        commit: landed.commit,
        link: knownLink,
        repeated: true,
      };
    }

    return inCheckout(checkout, base, async dir => {
      let link = await runSiteCommand(settings, dir, request);
      if (request.source && await copiedContentHash(request.source, request).catch(() => null) !== request.contentHash) {
        throw new PreviewRefusal('copy_changed', 'the copied preview changed while the site command ran; ask again');
      }
      let [dropped] = await ignoredFiles(dir, own);
      if (dropped) throw new PreviewRefusal('invalid_preview', `the site ignores this file name: ${dropped}`);
      await gitOrFail(['add', '-A'], dir, 'commit_failed', 'the prepared change cannot be staged');
      if ((await git(['diff', '--cached', '--quiet', base], dir)).ok) {
        if (!done) throw new PreviewRefusal('site_command_failed', 'the command of the site changed nothing');
        return {
          commit: landed.commit,
          link,
          repeated: true,
        };
      }
      let { commit, largeAllowed } = await commitChange(dir, base, settings.paths.map(place), subject, request);
      let push = await inRefTurn(async () => {
        await beforePush();
        return git(['push', '--porcelain', 'origin', `${commit}:refs/heads/${branch}`], dir, {
          timeout: NETWORK_TIMEOUT_MS,
          env: { ...pushEnvironment, ALLOW_LARGE_FILES: largeAllowed ? '1' : undefined },
        });
      });
      if (!push.ok) {
        throw failure('push_failed', 'the push to the site was refused or gave no answer; ask again, a change that landed is not repeated', `${push.stdout}\n${push.stderr}`);
      }
      return {
        commit,
        link,
        repeated: false,
      };
    });
  }

  /**
   * Lets the site's command compare the live site with the newest state of the site branch. Changes nothing.
   * @param {PreviewSettings} settings
   * @param {SiteRequest} request
   * @param {string} commit the delivered change
   * @returns {Promise<import('./live-evidence.js').LiveEvidence>}
   */
  async function verify(settings, request, commit) {
    let { checkout } = settings;
    let base = await fetchBranch(settings);
    await gitOrFail(['merge-base', '--is-ancestor', commit, base], checkout, 'site_unavailable', 'the site branch does not hold the change any more');
    let input = ['verify', `--slug=${request.slug}`, `--timeout=${VERIFY_SECONDS}`];
    let run = await inCheckout(checkout, base, dir => runCommand(settings, dir, input).catch(error => error));
    let { stdout = '', stderr = '', code, message } = run;
    let evidence = liveEvidence({
      code,
      stdout,
    }, request, base);
    if (!evidence) throw failure('site_command_failed', 'the verify command of the site gave no evidence for this change', stderr || stdout || message);
    return evidence;
  }

  let inTurn = ({ checkout }, publish) => inPublicationTurn(checkout, publish,
    problem => new PreviewRefusal('site_unavailable', problem ? `the lock for publications to this site cannot be written: ${problem.message}`
      : 'another process publishes to this site now; ask again'));

  return {
    repositoryName,
    // The turn begins before the fetch, so a publication that waited starts from the newest site.
    /** @type {typeof deliver} */
    deliver: (settings, ...rest) => inTurn(settings, () => deliver(settings, ...rest)),
    /** @type {typeof verify} */
    verify: (settings, ...rest) => inTurn(settings, () => verify(settings, ...rest)),
  };
}
