import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { provisionWorktree, reapOrphanWorktrees, removeWorktree } from '../../src/node/workflow-worktree.js';

// A finished worktree with submodules is removed by force, so every case that holds something of its own must keep it.
const OWNER = 'board';
const REMOTE = 'https://example.invalid/';
const IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false'];

describe('removing a finished worktree with submodules', () => {
  let tmpDir;
  let repoRoot;
  let worktreeRoot;
  let worktree;
  let submodule;

  function git(cwd, ...args) {
    return execFileSync('git', [...IDENTITY, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  }

  // Reaches the local "remotes" through their https url, as a real remote is recorded.
  function online(cwd, ...args) {
    return git(cwd, '-c', `url.${tmpDir}/remotes/.insteadOf=${REMOTE}`, '-c', 'protocol.file.allow=always', ...args);
  }

  function commitFile(cwd, name, text = `${name}\n`) {
    fs.writeFileSync(path.join(cwd, name), text);
    git(cwd, 'add', name);
    git(cwd, 'commit', '-qm', `add ${name}`);
    return git(cwd, 'rev-parse', 'HEAD');
  }

  function createRemote(name) {
    let dir = path.join(tmpDir, 'remotes', name);
    fs.mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    commitFile(dir, `${name}.js`);
    return dir;
  }

  // As npm leaves it: packages, a scope, command links and the record of what is installed.
  function installPackages(modules) {
    for (let name of ['pkg', '@scope/pkg']) {
      fs.mkdirSync(path.join(modules, name), { recursive: true });
      fs.writeFileSync(path.join(modules, name, 'index.js'), '');
    }
    fs.mkdirSync(path.join(modules, '.bin'));
    fs.symlinkSync('../pkg/index.js', path.join(modules, '.bin/pkg'));
    fs.writeFileSync(path.join(modules, '.package-lock.json'), JSON.stringify({
      packages: {
        'node_modules/pkg': {},
        'node_modules/@scope/pkg': {},
      },
    }));
  }

  // A nested submodule is cloned from its recorded url, so the remotes are reachable for this call only.
  async function provision(cardId) {
    let settings = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${tmpDir}/remotes/.insteadOf`,
      GIT_CONFIG_VALUE_0: REMOTE,
    };
    Object.assign(process.env, settings);
    let made = await provisionWorktree({ repoRoot, worktreeRoot, cardId, owner: OWNER });
    for (let name of Object.keys(settings)) delete process.env[name];
    assert.equal(made.ok, true, made.error);
    return made;
  }

  function remove(target = worktree, options = {}) {
    return removeWorktree({
      repoRoot,
      worktreePath: target.path,
      branch: target.branch,
      baseRef: target.baseRef,
      owner: OWNER,
      ...options,
    });
  }

  async function assertKept(code, detail) {
    let result = await remove();
    assert.equal(result.kept, true, 'the worktree is kept');
    assert.equal(result.code, code, result.detail);
    assert.match(result.detail, detail);
    assert.ok(fs.existsSync(path.join(submodule, 'sub.js')), 'the checkout is untouched');
  }

  beforeEach(async () => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-submodules-')));
    repoRoot = path.join(tmpDir, 'repo');
    worktreeRoot = path.join(tmpDir, 'worktrees');
    createRemote('nested');
    let sub = createRemote('sub');
    online(sub, 'submodule', '--quiet', 'add', `${REMOTE}nested`, 'deps/nested');
    git(sub, 'commit', '-qm', 'add nested');
    fs.mkdirSync(repoRoot);
    git(repoRoot, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'node_modules/\ntmp/\n.env\n');
    git(repoRoot, 'add', '.gitignore');
    online(repoRoot, 'submodule', '--quiet', 'add', `${REMOTE}sub`, 'vendor/sub');
    online(repoRoot, 'submodule', '--quiet', 'update', '--init', '--recursive');
    git(repoRoot, 'commit', '-qm', 'add submodule');
    worktree = await provision('card-1');
    submodule = path.join(worktree.path, 'vendor/sub');
    assert.ok(fs.existsSync(path.join(submodule, 'deps/nested/nested.js')), 'nested submodules are checked out');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('removes it when its submodules hold nothing of their own, and keeps every branch', async () => {
    installPackages(path.join(worktree.path, 'node_modules'));
    fs.mkdirSync(path.join(worktree.path, 'tmp/fixtures'), { recursive: true });
    let result = await remove();
    assert.equal(result.removed, true, result.detail);
    assert.equal(fs.existsSync(worktree.path), false);
    assert.ok(git(repoRoot, 'rev-parse', '--verify', worktree.branch), 'the card branch is kept');
    assert.ok(fs.existsSync(path.join(repoRoot, 'vendor/sub/sub.js')), 'the base checkout is untouched');
    assert.equal(git(repoRoot, 'status', '--porcelain'), '');
  });

  it('removes it after its submodule commit was pushed and the base checkout fetched it', async () => {
    git(submodule, 'switch', '-qc', 'card-work');
    let sha = commitFile(submodule, 'work.js');
    git(submodule, 'checkout', '-q', '--detach', 'HEAD~');
    await assertKept('submodule_unpublished', /vendor\/sub/);
    git(submodule, 'push', '-q', path.join(tmpDir, 'remotes/sub'), 'card-work');
    await assertKept('submodule_unpublished', /vendor\/sub/);
    online(path.join(repoRoot, 'vendor/sub'), 'fetch', '-q');
    let result = await remove();
    assert.equal(result.removed, true, result.detail);
    assert.ok(git(path.join(repoRoot, 'vendor/sub'), 'cat-file', '-t', sha));
  });

  it('removes it with an ignored result file that the evidence folder has, and keeps it when the copy differs', async () => {
    let text = 'result\n';
    let dir = path.join(tmpDir, 'evidence');
    for (let root of [worktree.path, dir]) {
      fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
      fs.writeFileSync(path.join(root, 'tmp/report.md'), text);
    }
    let keptOutputs = {
      dir,
      files: [
        {
          path: 'tmp/report.md',
          sha256: createHash('sha256').update(text).digest('hex'),
        },
      ],
    };
    await assertKept('ignored_files', /tmp\//);
    fs.writeFileSync(path.join(dir, 'tmp/report.md'), 'other');
    assert.equal((await remove(worktree, { keptOutputs })).code, 'ignored_files');
    fs.writeFileSync(path.join(dir, 'tmp/report.md'), text);
    assert.equal((await remove(worktree, { keptOutputs })).removed, true);
    assert.equal(fs.readFileSync(path.join(dir, 'tmp/report.md'), 'utf8'), text);
  });

  let held = {
    'an untracked file': ['uncommitted', /changes or untracked/, () => fs.writeFileSync(path.join(submodule, 'notes.txt'), 'work')],
    'a change in a nested submodule': ['uncommitted', /changes or untracked/, () => fs.writeFileSync(path.join(submodule, 'deps/nested/nested.js'), 'work')],
    'a hidden edit under assume-unchanged': ['uncommitted', /vendor\/sub/, () => {
      git(submodule, 'update-index', '--assume-unchanged', 'sub.js');
      fs.writeFileSync(path.join(submodule, 'sub.js'), 'work');
    }],
    'a hidden edit under skip-worktree in a nested submodule': ['uncommitted', /deps\/nested/, () => {
      let nested = path.join(submodule, 'deps/nested');
      git(nested, 'update-index', '--skip-worktree', 'nested.js');
      fs.writeFileSync(path.join(nested, 'nested.js'), 'work');
    }],
    'a stash': ['submodule_stash', /has a stash/, () => {
      fs.writeFileSync(path.join(submodule, 'sub.js'), 'work');
      git(submodule, 'stash', '-q');
    }],
    'a local branch': ['submodule_unpublished', /vendor\/sub/, () => {
      git(submodule, 'switch', '-qc', 'local');
      commitFile(submodule, 'work.js');
      git(submodule, 'checkout', '-q', '--detach', 'HEAD~');
    }],
    'a local branch of a nested submodule': ['submodule_unpublished', /vendor\/sub\/deps\/nested/, () => {
      let nested = path.join(submodule, 'deps/nested');
      git(nested, 'switch', '-qc', 'local');
      commitFile(nested, 'work.js');
      git(nested, 'checkout', '-q', '--detach', 'HEAD~');
    }],
    'a commit without a branch that was left again': ['submodule_unpublished', /vendor\/sub/, () => {
      commitFile(submodule, 'work.js');
      git(submodule, 'checkout', '-q', '--detach', 'HEAD~');
    }],
    'a tag only it has': ['submodule_unpublished', /vendor\/sub/, () => {
      let tree = git(submodule, 'rev-parse', 'HEAD^{tree}');
      git(submodule, 'tag', 'mine', git(submodule, 'commit-tree', '-m', 'tagged', tree));
    }],
    'another worktree of the submodule': ['submodule_shared', /other worktrees/, () => {
      git(submodule, 'worktree', 'add', '-q', '--detach', path.join(tmpDir, 'second'));
    }],
    'an ignored folder with material': ['ignored_files', /tmp\//, () => {
      fs.mkdirSync(path.join(worktree.path, 'tmp'));
      fs.writeFileSync(path.join(worktree.path, 'tmp/material.md'), 'only here');
    }],
    'an ignored file': ['ignored_files', /\.env/, () => fs.writeFileSync(path.join(worktree.path, '.env'), 'KEY=1')],
    'a report in node_modules of a submodule': ['ignored_files', /node_modules/, () => {
      fs.appendFileSync(path.join(git(submodule, 'rev-parse', '--absolute-git-dir'), 'info/exclude'), 'node_modules/\n');
      installPackages(path.join(submodule, 'node_modules'));
      fs.writeFileSync(path.join(submodule, 'node_modules/report.md'), 'only here');
    }],
    'a repository inside the submodule folder': ['submodules', /is not stored with the worktree/, () => {
      let store = git(submodule, 'rev-parse', '--absolute-git-dir');
      fs.rmSync(path.join(submodule, '.git'));
      fs.cpSync(store, path.join(submodule, '.git'), { recursive: true });
      git(tmpDir, 'config', '--file', path.join(submodule, '.git/config'), '--unset', 'core.worktree');
    }],
  };
  for (let [name, [code, detail, change]] of Object.entries(held)) {
    it(`keeps it with ${name}`, async () => {
      change();
      await assertKept(code, detail);
    });
  }

  it('keeps it with files in a submodule folder without a repository, and removes it with an empty one', async () => {
    let folder = path.join(submodule, 'deps/nested');
    let store = git(folder, 'rev-parse', '--absolute-git-dir');
    fs.rmSync(folder, { recursive: true });
    fs.rmSync(store, { recursive: true });
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'notes.md'), 'only here');
    await assertKept('uncommitted', /deps\/nested/);
    fs.rmSync(path.join(folder, 'notes.md'));
    let result = await remove();
    assert.equal(result.removed, true, result.detail);
  });

  it('does not take the branches of a local clone source for published', async () => {
    let base = path.join(repoRoot, 'vendor/sub');
    git(base, 'remote', 'set-url', 'origin', path.join(tmpDir, 'remotes/sub'));
    await assertKept('submodule_unpublished', /cannot be shown to be on its remote/);
    // The url of the card's own clone says nothing about where its branches came from.
    git(submodule, 'remote', 'set-url', 'origin', `${REMOTE}sub`);
    await assertKept('submodule_unpublished', /cannot be shown to be on its remote/);
  });

  it('keeps it for another owner, and without an owner', async () => {
    for (let owner of ['other', null]) {
      let result = await removeWorktree({
        repoRoot,
        worktreePath: worktree.path,
        branch: worktree.branch,
        baseRef: worktree.baseRef,
        owner,
      });
      assert.equal(result.code, 'ownership');
    }
    fs.rmSync(path.join(git(worktree.path, 'rev-parse', '--absolute-git-dir'), 'agent-portal-owner'));
    let unmarked = await removeWorktree({
      repoRoot, worktreePath: worktree.path, branch: worktree.branch, baseRef: worktree.baseRef,
    });
    assert.equal(unmarked.code, 'ownership', unmarked.detail);
    assert.ok(fs.existsSync(submodule));
  });

  it('is reaped for a finished card only, and a skipped one is not examined', async () => {
    let live = await provision('card-2');
    let kept = await provision('card-3');
    fs.writeFileSync(path.join(kept.path, 'vendor/sub/notes.txt'), 'work');
    let retained = [];
    let reap = skip => reapOrphanWorktrees({
      repoRoot,
      worktreeRoot,
      isLive: cardId => cardId === 'card-2',
      owner: OWNER,
      onRetained: entry => retained.push(entry),
      skip,
    });
    assert.deepEqual((await reap(() => true)), []);
    assert.deepEqual(retained, []);
    assert.deepEqual((await reap()).map(item => item.cardId), ['card-1']);
    assert.deepEqual(retained.map(item => [item.cardId, item.code]), [['card-3', 'uncommitted']]);
    assert.ok(fs.existsSync(path.join(live.path, 'vendor/sub/sub.js')));
  });
});
