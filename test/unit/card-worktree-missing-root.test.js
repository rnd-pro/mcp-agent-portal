import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cardWorktreeRoot, commitWorktree, provisionWorktree, removeWorktree } from '../../src/node/workflow-worktree.js';
import { prepareConfiguredRoots, startWorkspaceReconciler } from '../../src/node/workspace-lifecycle/runtime.js';
import { normalizeLifecycleSettings } from '../../src/node/workspace-lifecycle/settings.js';

const GIT_IDENTITY = [
  '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always',
];

function git(cwd, ...args) {
  return execFileSync('git', [...GIT_IDENTITY, ...args], { cwd, encoding: 'utf8' }).trim();
}

function commit(cwd, message) {
  git(cwd, 'commit', '-q', '--allow-empty', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

function createRepository(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  commit(dir, 'init');
  return dir;
}

// A workspace root can be on a volume that is not connected now.
describe('card copies on a workspace root that is missing', () => {
  let dir;
  let repoRoot;
  let volume;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'card-missing-root-')));
    volume = path.join(dir, 'volume');
    fs.mkdirSync(volume);
    let library = createRepository(path.join(dir, 'library'));
    commit(library, 'feat: library');
    repoRoot = createRepository(path.join(dir, 'shop'));
    git(repoRoot, 'submodule', '--quiet', 'add', library, 'packages/library');
    git(repoRoot, 'commit', '-q', '-m', 'chore: add library');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function provision(cardId, options = {}) {
    return provisionWorktree({
      repoRoot, worktreeRoot: cardWorktreeRoot(repoRoot), cardId, owner: 'board-test', projectsRoot: volume, ...options,
    });
  }

  function disconnect() {
    fs.renameSync(volume, `${volume}-off`);
  }

  function connect() {
    fs.renameSync(`${volume}-off`, volume);
  }

  function records() {
    return git(repoRoot, 'worktree', 'list', '--porcelain');
  }

  async function assertRefused(options) {
    let before = records();
    let started = await provision('first', options);
    assert.equal(started.ok, false);
    assert.ok(started.error.includes(volume), started.error);
    assert.equal(fs.existsSync(volume), false);
    assert.equal(records(), before);
  }

  it('leaves the records of all copies on it alone', async () => {
    let first = await provision('first');
    let second = await provision('second');
    let submodule = path.join(second.path, 'packages/library');
    let unpublished = commit(submodule, 'feat: only here');
    let byHand = path.join(volume, 'by-hand');
    git(repoRoot, 'worktree', 'add', '-q', '--detach', byHand);
    let detached = commit(byHand, 'feat: by hand');
    disconnect();
    await assertRefused();
    connect();
    assert.equal(git(submodule, 'rev-parse', 'HEAD'), unpublished);
    assert.equal(git(byHand, 'rev-parse', 'HEAD'), detached);
    assert.equal((await provision('first')).path, first.path);
  });

  it('does not start elsewhere when the root is no longer configured', async () => {
    let wip = path.join((await provision('first')).path, 'wip.txt');
    fs.writeFileSync(wip, 'work');
    disconnect();
    let other = path.join(dir, 'other');
    fs.mkdirSync(other);
    await assertRefused({ projectsRoot: other });
    await assertRefused({ projectsRoot: null });
    connect();
    assert.equal((await provision('first', { projectsRoot: other })).reused, true);
    assert.equal(fs.readFileSync(wip, 'utf8'), 'work');
  });

  it('does not start anew when Git lost the record as well', async () => {
    let { path: recordedPath } = await provision('first');
    disconnect();
    git(repoRoot, 'worktree', 'prune');
    await assertRefused({ recordedPath, projectsRoot: null });
  });

  it('takes an empty folder in place of the root for a missing one', async () => {
    let { path: recordedPath } = await provision('first');
    disconnect();
    fs.mkdirSync(volume);
    let before = records();
    let started = await provision('first', { recordedPath });
    assert.equal(started.ok, false);
    assert.equal(records(), before);
  });

  it('does not count its copy as removed', async () => {
    let first = await provision('first');
    disconnect();
    let result = await removeWorktree({
      repoRoot, worktreePath: first.path, branch: first.branch, baseRef: first.baseRef, owner: 'board-test',
    });
    assert.equal(result.kept, true);
    assert.ok(result.detail.includes(volume), result.detail);
    assert.equal((await commitWorktree({ worktreePath: first.path, repoRoot, baseRef: 'main', cardId: 'first' })).committed, false);
  });

  it('is not created by a lifecycle pass, which goes on with the other roots', async (t) => {
    let other = path.join(dir, 'other');
    fs.mkdirSync(other);
    disconnect();
    let settings = normalizeLifecycleSettings({ roots: [volume, other] });
    let prepared = await prepareConfiguredRoots(settings);
    assert.equal(fs.existsSync(volume), false);
    assert.ok(prepared.find(entry => entry.root === volume).error.includes(volume));
    assert.ok(fs.existsSync(path.join(other, '.agent-workspaces/worktrees')));

    let report = t.mock.method(console, 'error', () => {});
    let reconciled = new Promise((resolve) => {
      let stop = startWorkspaceReconciler({ reconcile: async () => resolve(() => stop()) }, () => settings, new EventEmitter());
    });
    (await reconciled)();
    assert.ok(report.mock.calls.some(call => String(call.arguments[0]).includes(volume)));
    assert.equal(fs.existsSync(volume), false);
  });

  describe('when only the copy is gone', () => {
    let copy;

    beforeEach(async () => {
      copy = await provision('first');
    });

    function dropFolder() {
      fs.rmSync(copy.path, { recursive: true, force: true });
    }

    // The command is the last line of the error.
    function runAdvice(refused) {
      assert.equal(refused.ok, false);
      execFileSync('/bin/sh', ['-c', refused.error.split('\n').at(-1)], {
        cwd: dir,
        stdio: 'pipe',
      });
    }

    it('replaces its record and no other', async () => {
      let second = await provision('second');
      let lost = path.join(dir, 'lost');
      git(repoRoot, 'worktree', 'add', '-q', '--detach', lost);
      fs.renameSync(lost, `${lost}-off`);
      dropFolder();
      let again = await provision('first');
      assert.equal(again.ok, true, again.error);
      assert.equal(again.reused, false);
      assert.equal(again.path, copy.path);
      assert.ok(records().includes(`worktree ${lost}\n`));
      assert.ok(fs.existsSync(second.path));
    });

    it('recovers a copy of a repository whose whole folder for copies was deleted', async () => {
      let old = await provision('old', { projectsRoot: null });
      fs.rmSync(cardWorktreeRoot(repoRoot), { recursive: true, force: true });
      assert.equal((await provision('old', { projectsRoot: null })).path, old.path);
    });

    it('keeps the record while the configured root is missing', async () => {
      dropFolder();
      let before = records();
      assert.equal((await provision('first', { projectsRoot: path.join(dir, 'gone') })).ok, false);
      assert.equal(records(), before);
    });

    it('refuses while the record has a submodule commit that is nowhere else', async () => {
      let submodule = path.join(copy.path, 'packages/library');
      let only = commit(submodule, 'feat: only here');
      dropFolder();
      let before = records();
      let refused = await provision('first');
      assert.equal(refused.ok, false);
      assert.match(refused.error, new RegExp(`packages/library.*${only.slice(0, 12)}`));
      assert.equal(records(), before);
      runAdvice(refused);
      let base = path.join(repoRoot, 'packages/library');
      assert.equal(git(base, 'rev-parse', `refs/heads/rescued-${only.slice(0, 12)}`), only);
      assert.equal(git(repoRoot, 'for-each-ref', 'refs/rescued'), '');
      assert.equal((await provision('first')).ok, true);
    });

    it('refuses again when the branch that saved the commit was deleted', async () => {
      let only = commit(path.join(copy.path, 'packages/library'), 'feat: only here');
      git(copy.path, 'add', 'packages/library');
      git(copy.path, 'commit', '-q', '-m', 'chore: move library');
      dropFolder();
      runAdvice(await provision('first'));
      assert.equal((await provision('first')).ok, true);
      assert.equal(git(path.join(copy.path, 'packages/library'), 'rev-parse', 'HEAD'), only);
      git(path.join(repoRoot, 'packages/library'), 'branch', '-q', '-D', `rescued-${only.slice(0, 12)}`);
      dropFolder();
      runAdvice(await provision('first'));
      assert.equal((await provision('first')).ok, true);
    });

    it('prints a command that a submodule path cannot change', async () => {
      let odd = "li b's $(touch ran-1)`touch ran-2`";
      git(repoRoot, 'submodule', '--quiet', 'add', path.join(dir, 'library'), odd);
      git(repoRoot, 'commit', '-q', '-m', 'chore: add another library');
      copy = await provision('second');
      let only = commit(path.join(copy.path, odd), 'feat: only here');
      dropFolder();
      runAdvice(await provision('second'));
      assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('ran-')), []);
      assert.equal(git(path.join(repoRoot, odd), 'cat-file', '-t', only), 'commit');
      assert.equal((await provision('second')).ok, true);
    });

    describe('and the base checkout has no submodule', () => {
      let library;

      beforeEach(() => {
        library = path.join(dir, 'library');
        dropBase();
      });

      function dropBase() {
        git(repoRoot, 'submodule', '--quiet', 'deinit', '-f', 'packages/library');
        fs.rmSync(path.join(repoRoot, '.git/modules'), { recursive: true, force: true });
      }

      async function assertRescued(only) {
        let refused = await provision('second');
        assert.equal(refused.ok, false);
        assert.ok(refused.error.includes(only), refused.error);
        runAdvice(refused);
        assert.equal(git(repoRoot, 'rev-parse', `refs/rescued/${only.slice(0, 12)}`), only);
        let again = await provision('second');
        assert.equal(again.ok, true, again.error);
        assert.equal(git(path.join(again.path, 'packages/library'), 'rev-parse', 'HEAD'), only);
        assert.equal(git(again.path, 'status', '--porcelain'), '');
      }

      async function provisionSecond() {
        copy = await provision('second');
        let submodule = path.join(copy.path, 'packages/library');
        assert.ok(fs.existsSync(path.join(submodule, '.git')));
        return submodule;
      }

      it('recovers when the record has only what the submodule came from', async () => {
        await provisionSecond();
        dropFolder();
        let again = await provision('second');
        assert.equal(again.ok, true, again.error);
      });

      it('refuses for a pinned commit that no branch has', async () => {
        git(library, 'checkout', '-q', '-b', 'short');
        let pin = commit(library, 'feat: pinned');
        git(library, 'checkout', '-q', 'main');
        git(library, 'branch', '-q', '-D', 'short');
        git(repoRoot, 'update-index', '--cacheinfo', `160000,${pin},packages/library`);
        git(repoRoot, 'commit', '-q', '-m', 'chore: move library');
        assert.equal(git(await provisionSecond(), 'rev-parse', 'HEAD'), pin);
        dropFolder();
        await assertRescued(pin);
      });

      it('refuses for the pinned commit when the submodule of the base checkout that had it is gone', async () => {
        let base = path.join(repoRoot, 'packages/library');
        git(repoRoot, 'submodule', '--quiet', 'update', '--init');
        let pin = commit(base, 'feat: only in the base');
        git(repoRoot, 'add', 'packages/library');
        git(repoRoot, 'commit', '-q', '-m', 'chore: move library');
        assert.equal(git(await provisionSecond(), 'rev-parse', 'HEAD'), pin);
        dropBase();
        dropFolder();
        await assertRescued(pin);
      });

      it('refuses for a commit on the branch of a remote that is only a folder without it', async () => {
        let submodule = await provisionSecond();
        let only = commit(submodule, 'feat: only here');
        git(submodule, 'update-ref', 'refs/remotes/origin/work', only);
        dropFolder();
        assert.ok((await provision('second')).error?.includes(only));
      });

      it('saves a commit of a shallow submodule', async () => {
        commit(library, 'feat: more');
        let submodule = await provisionSecond();
        let store = git(submodule, 'rev-parse', '--absolute-git-dir');
        git(submodule, 'fetch', '-q', '--depth', '1', `file://${library}`, 'main');
        git(submodule, 'checkout', '-q', '--detach', 'FETCH_HEAD');
        git(submodule, 'config', 'remote.origin.url', `file://${library}`);
        assert.ok(fs.existsSync(path.join(store, 'shallow')));
        let only = commit(submodule, 'feat: only here');
        git(copy.path, 'add', 'packages/library');
        git(copy.path, 'commit', '-q', '-m', 'chore: move library');
        dropFolder();
        await assertRescued(only);
        assert.equal(git(repoRoot, 'rev-parse', '--is-shallow-repository'), 'false');
      });

      it('recovers when a fetched branch of the real remote has the commit', async () => {
        let submodule = await provisionSecond();
        let only = commit(submodule, 'feat: pushed');
        let store = git(submodule, 'rev-parse', '--absolute-git-dir');
        git(submodule, 'config', 'remote.origin.url', 'https://example.invalid/library.git');
        fs.rmSync(path.join(store, 'logs/refs/remotes'), { recursive: true, force: true });
        git(submodule, 'update-ref', 'refs/remotes/origin/work', only);
        dropFolder();
        let again = await provision('second');
        assert.equal(again.ok, true, again.error);
      });

      it('refuses for a commit made in it, also one the card pinned, until the printed command saved it', async () => {
        let only = commit(await provisionSecond(), 'feat: only here');
        git(copy.path, 'add', 'packages/library');
        git(copy.path, 'commit', '-q', '-m', 'chore: move library');
        dropFolder();
        await assertRescued(only);
      });
    });

    it('refuses while the record has a detached commit that is on no branch', async () => {
      git(copy.path, 'checkout', '-q', '--detach');
      let only = commit(copy.path, 'feat: detached');
      git(copy.path, 'checkout', '-q', copy.branch);
      dropFolder();
      let refused = await provision('first');
      assert.equal(refused.ok, false);
      assert.match(refused.error, new RegExp(only.slice(0, 12)));
      git(repoRoot, 'branch', 'rescued', only);
      assert.equal((await provision('first')).ok, true);
    });

    it('names a command that clears a record without an owner', async () => {
      fs.rmSync(path.join(repoRoot, '.git/worktrees/first/agent-portal-owner'));
      dropFolder();
      runAdvice(await provision('first'));
      assert.equal((await provision('first')).ok, true);
    });

    it('asks to save a commit before it offers to clear a record without an owner', async () => {
      let only = commit(path.join(copy.path, 'packages/library'), 'feat: only here');
      fs.rmSync(path.join(repoRoot, '.git/worktrees/first/agent-portal-owner'));
      dropFolder();
      assert.ok((await provision('first')).error.includes(only));
    });

    it('refuses the record of another installation', async () => {
      dropFolder();
      let before = records();
      assert.match((await provision('first', { owner: 'other-board' })).error, /ownership/);
      assert.equal(records(), before);
    });
  });
});
