import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { countStatusLines, inspectCopy } from '../../src/node/workspace-lifecycle/inventory.js';

const FIXTURE_BASE = fileURLToPath(new URL('../../tmp/workspace-lifecycle-tests', import.meta.url));
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};

function git(args, cwd) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf-8' }).trim();
}

describe('workspace lifecycle inventory', () => {
  let repo;
  let worktree;

  before(() => {
    fs.mkdirSync(FIXTURE_BASE, { recursive: true });
    repo = fs.mkdtempSync(path.join(FIXTURE_BASE, 'inventory-'));
    worktree = path.join(repo, 'wt-card-1');
    git(['init', '-q', '-b', 'main'], repo);
    fs.writeFileSync(path.join(repo, '.gitignore'), '*.log\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
    git(['add', '.'], repo);
    git(['commit', '-q', '--no-verify', '-m', 'base'], repo);
    git(['worktree', 'add', '-q', '-b', 'task/card-1', worktree, 'main'], repo);
    let adminDir = git(['rev-parse', '--absolute-git-dir'], worktree);
    fs.writeFileSync(path.join(adminDir, 'agent-portal-owner'), 'install-a\n');
    fs.writeFileSync(path.join(worktree, 'b.txt'), 'committed\n');
    git(['add', 'b.txt'], worktree);
    git(['commit', '-q', '--no-verify', '-m', 'card work'], worktree);
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'changed\n');
    fs.writeFileSync(path.join(worktree, 'new.txt'), 'untracked\n');
    fs.writeFileSync(path.join(worktree, 'build.log'), 'ignored\n');
  });

  after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it('reports branch, owner, unique commits and content state of a worktree', async () => {
    let item = await inspectCopy({ repoRoot: repo, worktreePath: worktree, baseRef: 'main' });

    assert.equal(item.branch, 'task/card-1');
    assert.equal(item.owner, 'install-a');
    assert.equal(item.uniqueCommits, 1);
    assert.equal(item.dirtyEntries, 1);
    assert.equal(item.untrackedEntries, 1);
    assert.equal(item.ignoredEntries, 1);
    assert.ok(item.bytes > 0);
    assert.deepEqual(item.uncertainty, []);
  });

  it('states uncertainty instead of guessing when the base ref does not resolve', async () => {
    let item = await inspectCopy({ repoRoot: repo, worktreePath: worktree, baseRef: 'no-such-branch' });

    assert.equal(item.uniqueCommits, null);
    assert.ok(item.uncertainty.includes('base_ref_unresolved'));
  });

  it('reports an unmarked checkout as having unknown owner, never inferring it from the path', async () => {
    let item = await inspectCopy({ repoRoot: repo, worktreePath: repo, baseRef: 'main' });

    assert.equal(item.owner, null);
    assert.ok(item.uncertainty.includes('owner_unmarked'));
  });

  it('counts status lines by kind', () => {
    assert.deepEqual(
      countStatusLines([' M a.txt', '?? new.txt', '!! build.log', 'A  b.txt']),
      { dirtyEntries: 2, untrackedEntries: 1, ignoredEntries: 1 },
    );
  });
});
