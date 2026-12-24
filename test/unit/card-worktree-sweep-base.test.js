import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cardWorktreeRoot, provisionWorktree, reapOrphanWorktrees } from '../../src/node/workflow-worktree.js';

const GIT_IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false'];
const OWNER = 'board-test';

function git(cwd, ...args) {
  return execFileSync('git', [...GIT_IDENTITY, ...args], { cwd, encoding: 'utf8' }).trim();
}

// All checkouts of a repository list the same copies and share the project folder in the managed root.
describe('the sweep of copies cut from different checkouts of one repository', () => {
  let projectsRoot;
  let main;
  let release;
  let retained;

  beforeEach(() => {
    projectsRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'card-sweep-')));
    main = path.join(projectsRoot, 'shop');
    release = path.join(projectsRoot, 'shop-release');
    fs.mkdirSync(main);
    git(main, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(main, '.gitignore'), 'node_modules/\n');
    git(main, 'add', '.gitignore');
    git(main, 'commit', '-q', '-m', 'init');
    git(main, 'worktree', 'add', '-q', '-b', 'release', release);
    for (let checkout of [main, release]) fs.mkdirSync(path.join(checkout, 'node_modules/left-pad'), { recursive: true });
    retained = [];
  });

  afterEach(() => {
    fs.rmSync(projectsRoot, { recursive: true, force: true });
  });

  async function provision(cardId, repoRoot, options = {}) {
    let wt = await provisionWorktree({
      repoRoot, worktreeRoot: cardWorktreeRoot(repoRoot), cardId, owner: OWNER, projectsRoot, ...options,
    });
    assert.equal(wt.ok, true, wt.error);
    return wt;
  }

  async function sweep(repoRoot) {
    let removed = await reapOrphanWorktrees({
      repoRoot,
      worktreeRoot: cardWorktreeRoot(repoRoot),
      projectsRoots: [projectsRoot],
      isLive: () => false,
      owner: OWNER,
      reapUnmarked: true,
      onRetained: entry => retained.push(entry),
    });
    return removed.map(entry => entry.path);
  }

  it('removes a clean copy of another checkout instead of reporting its link as work', async () => {
    let wt = await provision('card-1', release);
    let removed = await sweep(main);
    assert.deepEqual(retained, []);
    assert.deepEqual([...removed, ...await sweep(release)], [wt.path]);
  });

  it('does not take a branch of the sweeping checkout for a merge', async () => {
    for (let checkout of [main, release]) fs.rmSync(path.join(checkout, 'node_modules'), { recursive: true });
    let wt = await provision('card-1', main);
    git(wt.path, 'commit', '-q', '--allow-empty', '-m', 'feat: work');
    git(release, 'merge', '-q', '--ff-only', wt.branch);
    await sweep(release);
    await sweep(main);
    assert.ok(fs.existsSync(wt.path));
    git(main, 'merge', '-q', '--ff-only', wt.branch);
    await sweep(release);
    await sweep(main);
    assert.equal(fs.existsSync(wt.path), false);
  });

  it('keeps judging by the base branch the copy was cut from after the checkout moved on', async () => {
    let wt = await provision('card-1', main);
    git(wt.path, 'commit', '-q', '--allow-empty', '-m', 'feat: work');
    git(main, 'checkout', '-q', '-b', 'local-only', wt.branch);
    assert.deepEqual(await sweep(main), []);
    assert.equal(retained[0].code, 'unmerged');
  });

  it('records the base again when a copy is resumed, and leaves a right mark alone', async () => {
    let wt = await provision('card-1', main);
    let adminDir = git(wt.path, 'rev-parse', '--absolute-git-dir');
    let owner = path.join(adminDir, 'agent-portal-owner');
    let base = path.join(adminDir, 'agent-portal-base.json');
    let read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.rmSync(base);
    let before = fs.statSync(owner);
    await provision('card-1', main);
    assert.deepEqual(read(base), {
      repoRoot: main,
      baseRef: 'main',
    });
    let after = fs.statSync(owner);
    assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs]);

    // A reader that has the former file open never sees half of the new one.
    let former = path.join(projectsRoot, 'former.json');
    fs.linkSync(base, former);
    git(main, 'checkout', '-q', '-b', 'next');
    await provision('card-1', main);
    assert.equal(read(base).baseRef, 'next');
    assert.equal(read(former).baseRef, 'main');
    assert.deepEqual(fs.readdirSync(adminDir).filter(name => name.startsWith('agent-portal-')).sort(), [
      'agent-portal-base.json',
      'agent-portal-owner',
    ]);
  });

  it('removes an old copy in a base checkout that is itself in the managed folder', async () => {
    let host = path.join(projectsRoot, '.agent-workspaces/worktrees/shop/host');
    git(main, 'worktree', 'add', '-q', '-b', 'host', host);
    let wt = await provision('card-1', host, { projectsRoot: null });
    fs.rmSync(path.join(git(wt.path, 'rev-parse', '--absolute-git-dir'), 'agent-portal-base.json'));
    assert.deepEqual(await sweep(main), []);
    assert.deepEqual(await sweep(host), [wt.path]);
  });

  it('leaves a copy without a recorded base alone', async () => {
    let byHand = path.join(projectsRoot, '.agent-workspaces/worktrees/shop/by-hand');
    git(main, 'worktree', 'add', '-q', '-b', 'agent-portal/by-hand', byHand);
    assert.deepEqual(await sweep(main), []);
    assert.deepEqual(retained, []);
  });

  it('takes only branches with the prefix of the board', async () => {
    let wt = await provision('card-1', main, { branchPrefix: 'feature' });
    assert.deepEqual(await sweep(main), []);
    assert.ok(fs.existsSync(wt.path));
  });

  it('takes only copies in the folder of its own project', async () => {
    let wt = await provision('card-1', main);
    let moved = path.join(projectsRoot, '.agent-workspaces/worktrees/cafe/card-1');
    fs.mkdirSync(path.dirname(moved));
    git(main, 'worktree', 'move', wt.path, moved);
    assert.deepEqual(await sweep(main), []);
    assert.ok(fs.existsSync(moved));
    git(main, 'worktree', 'move', moved, wt.path);
    assert.deepEqual(await sweep(main), [wt.path]);
  });
});
