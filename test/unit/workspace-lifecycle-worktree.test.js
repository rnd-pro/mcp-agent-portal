import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveManagedLayout } from '../../src/node/workspace-lifecycle/layout.js';
import { createRegistry } from '../../src/node/workspace-lifecycle/registry.js';
import { createWorkspaceLifecycle } from '../../src/node/workspace-lifecycle/service.js';
import { normalizeLifecycleSettings } from '../../src/node/workspace-lifecycle/settings.js';
import { createManagedWorktree } from '../../src/node/workspace-lifecycle/worktree.js';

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

describe('workspace lifecycle managed worktrees', () => {
  let base;
  let projectsRoot;
  let repo;
  let lifecycle;

  before(() => {
    fs.mkdirSync(FIXTURE_BASE, { recursive: true });
    base = fs.mkdtempSync(path.join(FIXTURE_BASE, 'worktree-'));
    projectsRoot = path.join(base, 'projects');
    repo = path.join(projectsRoot, 'agent-portal');
    fs.mkdirSync(repo, { recursive: true });
    git(['init', '-q', '-b', 'main'], repo);
    fs.writeFileSync(path.join(repo, 'readme.txt'), 'base\n');
    git(['add', '.'], repo);
    git(['commit', '-q', '--no-verify', '-m', 'base'], repo);
    lifecycle = createWorkspaceLifecycle({
      registry: createRegistry(path.join(base, 'registry.json')),
      getSettings: () => normalizeLifecycleSettings({ roots: [projectsRoot] }),
      getCardStatus: () => 'in-progress',
      getActiveLeases: () => [],
      isProcessAlive: () => false,
      verifyDurableOutcome: () => false,
      ownerId: 'me',
    });
  });

  after(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('creates the worktree under the managed layout on a new branch cut from the base', async () => {
    let created = await createManagedWorktree({
      repoRoot: repo, projectsRoot, projectId: 'agent-portal', taskId: 't1', branch: 'task/t1', baseRef: 'main',
    });

    assert.equal(created.path, path.join(resolveManagedLayout(projectsRoot).worktrees, 'agent-portal', 't1'));
    assert.equal(fs.readFileSync(path.join(created.path, 'readme.txt'), 'utf-8'), 'base\n');
    assert.ok(git(['worktree', 'list', '--porcelain'], repo).includes('branch refs/heads/task/t1'));
  });

  it('refuses to reuse a path that already exists', async () => {
    await assert.rejects(
      () => createManagedWorktree({
        repoRoot: repo, projectsRoot, projectId: 'agent-portal', taskId: 't1', branch: 'task/t1-again', baseRef: 'main',
      }),
      /already exists/,
    );
  });

  it('refuses a base ref that git could read as an option, before creating anything', async () => {
    let target = path.join(resolveManagedLayout(projectsRoot).worktrees, 'agent-portal', 't2');

    await assert.rejects(
      () => createManagedWorktree({
        repoRoot: repo, projectsRoot, projectId: 'agent-portal', taskId: 't2', branch: 'task/t2', baseRef: '--detach',
      }),
      /not a valid git ref/,
    );
    assert.equal(fs.existsSync(target), false);
  });

  it('registers a worktree with its repository, and refuses a worktree registered without one', async () => {
    let saved = await lifecycle.createWorktree({
      repoRoot: repo, projectsRoot, projectId: 'agent-portal', taskId: 't3', branch: 'task/t3', baseRef: 'main', cardId: 'c3',
    });

    assert.equal(saved.kind, 'worktree');
    assert.equal(saved.repoRoot, repo);
    assert.throws(
      () => lifecycle.register({
        id: 'no-repo', kind: 'worktree', path: path.join(base, 'x'), projectsRoot, projectId: 'agent-portal', taskId: 't4', ownerId: 'me',
      }),
      /needs repoRoot/,
    );
  });

  it('lists a registered worktree with its repository state and never quarantines it', async () => {
    let { items } = await lifecycle.inventory();
    let item = items.find(entry => entry.id === 'worktree-agent-portal-t3');

    assert.equal(item.decision, 'keep');
    assert.equal(item.reason, 'kind_not_quarantinable');
    assert.equal(item.branch, 'task/t3');
    assert.equal(item.uniqueCommits, 0);
  });
});
