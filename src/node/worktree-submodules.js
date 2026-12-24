// Whether the submodule repositories of a worktree hold anything a removal would lose. Git deletes them together with the
// worktree, so everything that is not proven to exist elsewhere keeps the worktree. Only local reads, no network.
import fs from 'node:fs/promises';
import path from 'node:path';

import { escapeShellArg } from '../../packages/agent-pool-mcp/src/runner/ssh.js';
import { plainGit } from './git-command.js';
import { PROJECT_GRAPH_CACHE_FILE } from './project-graph/technical-context.js';
import { fileSha256 } from './runtime-continuity/desktop-candidate-manifest.js';
import { REMOTE_URL } from './workflow-submodule-history.js';
import { headCommits, hiddenChange, statusLines } from './worktree-changes.js';

// Ignored files the system or the board's tools write again. Any other ignored file may be the only copy.
const DISPOSABLE_FILES = new Set([
  PROJECT_GRAPH_CACHE_FILE,
  '.DS_Store',
]);

function parts(result, separator = '\0') {
  return result.stdout.split(separator).filter(Boolean);
}

function gitIn(dir) {
  return (args, options) => plainGit(args, dir, options);
}

async function exists(file) {
  return fs.access(file).then(() => true, () => false);
}

// The repositories below a `modules` folder: a submodule name may contain slashes, and each may have its own submodules.
async function repositoriesIn(modulesDir) {
  let found = [];
  for (let entry of await fs.readdir(modulesDir, { withFileTypes: true })) {
    let dir = path.join(modulesDir, entry.name);
    if (!entry.isDirectory()) throw new Error(`unexpected entry ${dir}`);
    if (!await exists(path.join(dir, 'HEAD'))) {
      found.push(...await repositoriesIn(dir));
      continue;
    }
    found.push(dir);
    if (await exists(path.join(dir, 'modules'))) found.push(...await repositoriesIn(path.join(dir, 'modules')));
  }
  return found;
}

// The folders the index of a repository records as submodules.
async function submoduleFolders(checkout) {
  let listed = await plainGit(['ls-files', '-s', '-z'], checkout);
  if (!listed.ok) throw new Error(`cannot list the submodules of ${checkout}`);
  return parts(listed).filter(line => line.startsWith('160000 '))
    .map(line => path.join(checkout, line.slice(line.indexOf('\t') + 1)));
}

// Those that hold a repository.
async function submoduleCheckouts(checkout) {
  let dirs = await submoduleFolders(checkout);
  let present = await Promise.all(dirs.map(dir => exists(path.join(dir, '.git'))));
  return dirs.filter((_, index) => present[index]);
}

// A submodule folder with content but no repository, for example after a failed clone. `git status` does not show it.
async function strayFolder(checkout) {
  for (let dir of await submoduleFolders(checkout)) {
    if (await exists(path.join(dir, '.git'))) continue;
    let entries = await fs.readdir(dir).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    if (entries.length) return path.relative(checkout, dir);
  }
  return null;
}

async function gitDirOf(checkout) {
  let found = await plainGit(['rev-parse', '--absolute-git-dir'], checkout);
  if (!found.ok) throw new Error(`cannot read the repository of ${checkout}`);
  return fs.realpath(found.stdout.trim());
}

// Pairs every submodule checkout with its repository, recursively. A repository without a checkout, or a checkout with its
// repository elsewhere, is not the layout Git creates and is left to a person.
async function submodulesOf(worktreePath, modulesDir) {
  let stores = new Set(await Promise.all((await repositoriesIn(modulesDir)).map(dir => fs.realpath(dir))));
  let found = [];
  let queue = await submoduleCheckouts(worktreePath);
  for (let checkout of queue) {
    let store = await gitDirOf(checkout);
    if (!stores.delete(store)) throw new Error(`the repository of submodule ${path.relative(worktreePath, checkout)} is not stored with the worktree`);
    found.push({
      checkout,
      store,
      name: path.relative(worktreePath, checkout),
    });
    queue.push(...await submoduleCheckouts(checkout));
  }
  if (stores.size) throw new Error(`a submodule repository has no checkout: ${[...stores].join(', ')}`);
  return found;
}

// Whether the evidence folder of the card has the same bytes.
async function isKept(checkout, name, kept) {
  let recorded = kept?.files?.find(file => file.path === name);
  if (!recorded || !kept.dir) return false;
  let hashes = await Promise.all([checkout, kept.dir].map(dir => fileSha256(path.join(dir, name)).catch(() => null)));
  return hashes.every(hash => hash === recorded.sha256);
}

// Whether a node_modules folder holds only links and the packages npm recorded as installed there. The content of an
// installed package is not read.
async function holdsOnlyPackages(folder) {
  let installed = null;
  let isInstalled = async (name) => {
    installed ??= await fs.readFile(path.join(folder, '.package-lock.json'), 'utf8')
      .then(text => JSON.parse(text).packages ?? {}).catch(() => ({}));
    return Object.hasOwn(installed, `node_modules/${name}`);
  };
  for (let entry of await fs.readdir(folder, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile() && (entry.name === '.package-lock.json' || DISPOSABLE_FILES.has(entry.name))) continue;
    if (!entry.isDirectory()) return false;
    if (entry.name !== '.bin' && !entry.name.startsWith('@')) {
      if (!await isInstalled(entry.name)) return false;
      continue;
    }
    for (let inner of await fs.readdir(path.join(folder, entry.name), { withFileTypes: true })) {
      if (inner.isSymbolicLink()) continue;
      if (entry.name === '.bin' || !inner.isDirectory() || !await isInstalled(`${entry.name}/${inner.name}`)) return false;
    }
  }
  return true;
}

// Whether an ignored path holds a file that may exist only there. A tree of empty folders holds nothing.
async function holdsFiles(checkout, name, { repoRoot, keptOutputs }) {
  let file = path.join(checkout, name);
  let stat = await fs.lstat(file);
  let isModules = path.basename(name) === 'node_modules';
  // The board links the packages of the base checkout.
  if (isModules && stat.isSymbolicLink()) return path.resolve(await fs.readlink(file)) !== path.join(path.resolve(repoRoot), 'node_modules');
  if (stat.isFile()) return !DISPOSABLE_FILES.has(path.basename(name)) && !await isKept(checkout, name, keptOutputs);
  if (!stat.isDirectory()) return true;
  if (isModules && await holdsOnlyPackages(file)) return false;
  for (let entry of await fs.readdir(file)) {
    if (await holdsFiles(checkout, path.join(name, entry), { repoRoot, keptOutputs })) return true;
  }
  return false;
}

async function changesIn(checkout, base) {
  let status = await statusLines(checkout, ['--ignored=matching']);
  let ignored = [];
  for (let line of status) {
    if (line.startsWith('!! ') && await holdsFiles(checkout, line.slice(3), base)) ignored.push(line.slice(3));
  }
  return {
    changed: status.some(line => !line.startsWith('!! ')) || Boolean(await hiddenChange(checkout)),
    ignored,
  };
}

async function checkoutWork(checkout, place, base) {
  let { changed, ignored } = await changesIn(checkout, base);
  if (changed) return { code: 'uncommitted', detail: `${place} has changes or untracked files` };
  let stray = await strayFolder(checkout);
  if (stray) return { code: 'uncommitted', detail: `${place} has files in the folder of submodule ${stray}, which has no repository` };
  if (!ignored.length) return null;
  return { code: 'ignored_files', detail: `${place} has ignored files that may exist only there: ${ignored.slice(0, 5).join(', ')}` };
}

// The remote-tracking refs that say what a real remote holds. The refs of a clone from another checkout do not, also when
// its url was changed afterwards: they may still be the branches of that checkout.
async function publishedRefs(run) {
  let config = await run(['config', '-z', '--get-regexp', '^remote\\..*\\.(url|fetch)$']);
  let remotes = new Map();
  for (let entry of parts(config)) {
    let [key, value = ''] = entry.split('\n');
    let [, name, field] = key.match(/^remote\.(.*)\.(url|fetch)$/) ?? [];
    if (name && field === 'fetch') remotes.set(name, [...remotes.get(name) ?? [], value]);
    else if (name && !remotes.has(name)) remotes.set(name, []);
  }
  let names = [...remotes.keys()];
  let ownRefs = ([name, specs]) => specs.every(spec => spec.split(':')[1]?.startsWith(`refs/remotes/${name}/`));
  if (![...remotes].every(ownRefs) || names.some(name => names.some(other => other.startsWith(`${name}/`)))) return [];
  let published = [];
  for (let name of names) {
    let urls = await run(['remote', 'get-url', '--all', name]);
    let log = await run(['reflog', 'show', '--format=%gs', `refs/remotes/${name}/HEAD`, '--']);
    let sources = [
      ...parts(urls, '\n'),
      ...parts(log, '\n').filter(line => line.startsWith('clone: from ')).map(line => line.slice('clone: from '.length)),
    ];
    if (urls.ok && sources.length && sources.every(url => REMOTE_URL.test(url))) published.push(`--glob=refs/remotes/${name}/*`);
  }
  return published;
}

// The first of the commits that no real remote is known to hold: null when there is none, undefined when Git cannot tell.
async function unpublishedCommit(dir, commits) {
  let published = await publishedRefs(gitIn(dir));
  if (!published.length) return undefined;
  let left = await plainGit(['rev-list', '--max-count=1', ...commits, '--not', ...published], dir, {
    timeout: 30_000, keepShallow: true,
  });
  return left.ok ? left.stdout.trim() || null : undefined;
}

async function refsOf(run, ...patterns) {
  let listed = await run(['for-each-ref', '--format=%(refname) %(objectname)', ...patterns]);
  if (!listed.ok) throw new Error(`cannot read the refs of a repository: ${listed.stderr.trim()}`);
  return parts(listed, '\n');
}

/**
 * The board clones a submodule from the one of the base checkout, so that one's real remote also proves what is published.
 * The commits of the HEAD log count as well: a submodule starts detached, where a commit belongs to no branch.
 */
async function heldCommitsOf({ checkout, name }, repoRoot) {
  let base = path.join(repoRoot, name);
  let hasBase = await exists(path.join(base, '.git'));
  let refs = (await refsOf(gitIn(checkout))).filter(line => !line.startsWith('refs/remotes/'));
  if (refs.some(line => line.startsWith('refs/stash '))) return { code: 'submodule_stash', detail: `submodule ${name} has a stash` };
  let knownTags = new Set(hasBase ? await refsOf(gitIn(base), 'refs/tags') : []);
  let commits = [...new Set([
    ...await headCommits(checkout),
    ...refs.filter(line => !knownTags.has(line)).map(line => line.split(' ')[1]),
  ])];
  let own = await unpublishedCommit(checkout, commits);
  if (own === null) return null;
  let inBase = hasBase ? await unpublishedCommit(base, commits) : undefined;
  if (inBase === null) return null;
  let commit = inBase ?? own;
  return {
    code: 'submodule_unpublished',
    detail: commit
      ? `submodule ${name} has commit ${commit.slice(0, 12)}, which no fetched branch of its remote contains`
      : `submodule ${name} has commits that cannot be shown to be on its remote; a fetch in that submodule of ${repoRoot} may show it`,
  };
}

async function heldBy({ worktreePath, modulesDir, repoRoot, keptOutputs }) {
  let submodules = await submodulesOf(worktreePath, modulesDir);
  let own = await checkoutWork(worktreePath, 'the checkout', { repoRoot, keptOutputs });
  if (own) return own;
  for (let { checkout, name } of submodules) {
    let held = await checkoutWork(checkout, `submodule ${name}`, { repoRoot });
    if (held) return held;
  }
  for (let submodule of submodules) {
    let users = await fs.readdir(path.join(submodule.store, 'worktrees')).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    if (users.length) return { code: 'submodule_shared', detail: `submodule ${submodule.name} has other worktrees: ${users.join(', ')}` };
    let held = await heldCommitsOf(submodule, repoRoot);
    if (held) return held;
  }
  return null;
}

/**
 * What the submodules and the ignored files of a worktree hold that a removal would lose.
 * @param {object} worktree
 * @param {string} worktree.worktreePath
 * @param {string} worktree.adminDir Git's own folder of the worktree
 * @param {string} worktree.repoRoot the base checkout
 * @param {{ dir?: string, files?: { path: string, sha256: string }[] }|null} [worktree.keptOutputs] the result files of the
 *   card that the host copied
 * @returns {Promise<{ initialized: boolean, held: { code: string, detail: string }|null }>}
 */
export async function submoduleWork({ worktreePath, adminDir, repoRoot, keptOutputs = null }) {
  let modulesDir = path.join(adminDir, 'modules');
  try {
    await fs.access(modulesDir);
  } catch (error) {
    if (error.code === 'ENOENT') {
      let held = await checkoutWork(worktreePath, 'the checkout', { repoRoot, keptOutputs }).catch(cause => ({
        code: 'unreadable', detail: `cannot check the ignored files: ${cause.message}`,
      }));
      return { initialized: false, held };
    }
    return { initialized: true, held: { code: 'unreadable', detail: 'cannot inspect submodules' } };
  }
  try {
    return { initialized: true, held: await heldBy({ worktreePath, modulesDir, repoRoot, keptOutputs }) };
  } catch (error) {
    return { initialized: true, held: { code: 'submodules', detail: `the submodules cannot be checked: ${error.message}` } };
  }
}

// The commit of a submodule that the worktree started with, so it came from elsewhere. Later pins may be the card's own.
async function firstPin(repoRoot, adminDir, name) {
  let log = await fs.readFile(path.join(adminDir, 'logs/HEAD'), 'utf8').catch(() => '');
  // Without the entry of its creation the log was shortened, and the first commit is not known.
  let [, start] = log.match(/^0+ ([0-9a-f]+) /) ?? [];
  let pin = start ? await plainGit(['rev-parse', '--verify', '--quiet', `${start}:${name}`], repoRoot) : null;
  return pin?.ok ? [pin.stdout.trim()] : [];
}

// Other repositories on this computer that may have the commits: the base checkout, where a saved commit may be as well,
// its submodule, and those the submodule was fetched from.
async function localSources(run, base, repoRoot) {
  let urls = parts(await run(['config', '-z', '--get-regexp', '^remote\\..*\\.url$'])).map(entry => entry.slice(entry.indexOf('\n') + 1));
  let dirs = [repoRoot, ...urls.filter(url => path.isAbsolute(url))];
  return await exists(path.join(base, '.git')) ? [base, ...dirs] : dirs;
}

async function hasCommit(dir, commit) {
  let left = await plainGit(['rev-list', '--max-count=1', commit, '--not', '--all'], dir, { timeout: 30_000, keepShallow: true });
  return left.ok && !left.stdout.trim();
}

// The submodule of the base checkout takes the commit as a branch. Without one the base repository itself keeps it, under
// a ref that is neither a branch nor pushed by default: that needs no network.
async function rescueCommand({ store, base, repoRoot, commit }) {
  let hasBase = await exists(path.join(base, '.git'));
  let ref = `${hasBase ? 'refs/heads/rescued-' : 'refs/rescued/'}${commit.slice(0, 12)}`;
  let args = [`--git-dir=${store}`, `--work-tree=${store}`, 'push', hasBase ? base : repoRoot, `${commit}:${ref}`];
  return `git ${args.map(escapeShellArg).join(' ')}`;
}

/**
 * What the submodule repositories in the Git record of a worktree hold that is not known to be anywhere else, when the
 * folder of the worktree is gone.
 * @param {{ worktreePath: string, adminDir: string, repoRoot: string }} input
 * @returns {Promise<string|null>} for a commit, with the command that saves it as the last line
 */
export async function storedSubmoduleWork({ worktreePath, adminDir, repoRoot }) {
  let modulesDir = path.join(adminDir, 'modules');
  let isAbsent = await fs.lstat(modulesDir).then(() => false, error => error.code === 'ENOENT');
  if (isAbsent) return null;
  for (let store of await repositoriesIn(modulesDir)) {
    // Its setting names the lost checkout as the work tree, where Git cannot start.
    let run = (args, options) => plainGit([`--git-dir=${store}`, `--work-tree=${store}`, ...args], store, options);
    let setting = await run(['config', '--get', 'core.worktree']);
    let name = path.relative(worktreePath, path.resolve(store, setting.stdout.trim()));
    let users = await fs.readdir(path.join(store, 'worktrees')).catch(() => []);
    if (users.length) return `submodule ${name} has other worktrees, its repository is ${store}`;
    let refs = (await refsOf(run)).filter(line => !line.startsWith('refs/remotes/'));
    if (refs.some(line => line.startsWith('refs/stash '))) return `submodule ${name} has a stash, its repository is ${store}`;
    let base = path.join(repoRoot, name);
    let sources = await localSources(run, base, repoRoot);
    let known = [...await firstPin(repoRoot, adminDir, name), ...await publishedRefs(run)];
    for (let commit of new Set([...await headCommits(store, run), ...refs.map(line => line.split(' ')[1])])) {
      let left = await run(['rev-list', '--max-count=1', commit, '--not', ...known], { timeout: 30_000, keepShallow: true });
      if (left.ok && !left.stdout.trim()) continue;
      let found = await Promise.all(sources.map(dir => hasCommit(dir, commit)));
      if (found.includes(true)) continue;
      return `submodule ${name} has commit ${commit}, which was found nowhere else. To save it, run this command, then retry:\n${
        await rescueCommand({ store, base, repoRoot, commit })}`;
    }
  }
  return null;
}
