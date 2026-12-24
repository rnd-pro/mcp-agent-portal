import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { provisionWorktree, reapOrphanWorktrees, removeWorktree } from '../../src/node/workflow-worktree.js';

const GIT_IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false'];

// The base checkout stays on an old feature branch, while finished work reaches the default branch of the remote.
describe('work merged on the remote while the base checkout follows an old branch', () => {
  let dir;
  let repoRoot;
  let worktreeRoot;
  let wt;

  function git(cwd, ...args) {
    return execFileSync('git', [...GIT_IDENTITY, ...args], { cwd, encoding: 'utf8' }).trim();
  }

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-merged-'));
    repoRoot = path.join(dir, 'shop');
    worktreeRoot = path.join(dir, 'copies');
    fs.mkdirSync(repoRoot);
    git(dir, 'init', '-q', '--bare', '-b', 'main', 'remote.git');
    git(repoRoot, 'init', '-q', '-b', 'main');
    git(repoRoot, 'commit', '-q', '--allow-empty', '-m', 'init');
    git(repoRoot, 'remote', 'add', 'origin', path.join(dir, 'remote.git'));
    git(repoRoot, 'push', '-q', 'origin', 'main');
    git(repoRoot, 'checkout', '-q', '-b', 'old-feature');
    git(repoRoot, 'push', '-q', '-u', 'origin', 'old-feature');
    wt = await provisionWorktree({ repoRoot, worktreeRoot, cardId: 'card-1', owner: 'board-test' });
    assert.equal(wt.ok, true, wt.error);
    fs.writeFileSync(path.join(wt.path, 'work.js'), 'export {};\n');
    git(wt.path, 'add', 'work.js');
    git(wt.path, 'commit', '-q', '-m', 'feat: work');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function setDefaultBranch(name = 'main') {
    git(repoRoot, 'symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${name}`);
  }

  function remove() {
    return removeWorktree({
      repoRoot, worktreePath: wt.path, branch: wt.branch, baseRef: wt.baseRef, owner: 'board-test', published: true,
    });
  }

  function reap() {
    return reapOrphanWorktrees({
      repoRoot, worktreeRoot, isLive: () => false, owner: 'board-test',
    });
  }

  it('removes the copy once the default branch of the remote has its commits', async () => {
    setDefaultBranch();
    assert.equal((await remove()).code, 'unmerged');
    git(wt.path, 'push', '-q', 'origin', 'HEAD:main');
    assert.equal((await remove()).removed, true);
    assert.ok(git(repoRoot, 'rev-parse', '--verify', wt.branch), 'the branch is kept');
  });

  it('removes the copy of a deleted card the same way', async () => {
    setDefaultBranch();
    assert.deepEqual(await reap(), []);
    git(wt.path, 'push', '-q', 'origin', 'HEAD:main');
    assert.deepEqual((await reap()).map(entry => entry.cardId), ['card-1']);
  });

  it('counts the branch of the same name on the remote when the base follows another one', async () => {
    git(repoRoot, 'branch', '-q', '--set-upstream-to=origin/main');
    git(wt.path, 'push', '-q', 'origin', 'HEAD:old-feature');
    assert.equal((await remove()).removed, true);
  });

  it('keeps the copy when no default branch is known, or when it names a branch that was not fetched', async () => {
    git(wt.path, 'push', '-q', 'origin', 'HEAD:main');
    assert.equal((await remove()).code, 'unmerged');
    setDefaultBranch('gone');
    assert.equal((await remove()).code, 'unmerged');
    assert.ok(fs.existsSync(wt.path));
  });

  it('keeps the copy when the default branch has only the same content', async () => {
    setDefaultBranch();
    git(repoRoot, 'checkout', '-q', 'main');
    git(repoRoot, 'merge', '-q', '--squash', wt.branch);
    git(repoRoot, 'commit', '-q', '-m', 'feat: squashed work');
    git(repoRoot, 'push', '-q', 'origin', 'main');
    git(repoRoot, 'checkout', '-q', 'old-feature');
    assert.equal((await remove()).code, 'unmerged');
  });

  it('does not take a local branch the base follows for a merge', async () => {
    git(repoRoot, 'branch', '-q', 'local-main', wt.branch);
    git(repoRoot, 'branch', '-q', '--set-upstream-to=local-main');
    assert.equal((await remove()).code, 'unmerged');
  });

  it('keeps the copy when its work is only on another branch of the remote', async () => {
    setDefaultBranch();
    git(wt.path, 'push', '-q', 'origin', 'HEAD:review');
    assert.equal((await remove()).code, 'unmerged');
  });
});
