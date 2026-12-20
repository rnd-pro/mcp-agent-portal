import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import {
  assertNoNestedManagedRoots,
  isManagedWorkspacePath,
  resolveManagedLayout,
  resolveManagedRoot,
  resolveWorktreePath,
} from '../../src/node/workspace-lifecycle/layout.js';

const PROJECTS = path.resolve('/srv/projects');

describe('workspace lifecycle layout', () => {
  it('places the managed buckets under the projects root', () => {
    let layout = resolveManagedLayout(PROJECTS);

    assert.equal(layout.root, path.join(PROJECTS, '.agent-workspaces'));
    assert.equal(layout.worktrees, path.join(PROJECTS, '.agent-workspaces', 'worktrees'));
    assert.equal(layout.previews, path.join(PROJECTS, '.agent-workspaces', 'previews'));
    assert.equal(layout.artifacts, path.join(PROJECTS, '.agent-workspaces', 'artifacts'));
    assert.equal(layout.cache, path.join(PROJECTS, '.agent-workspaces', 'cache'));
    assert.equal(layout.trash, path.join(PROJECTS, '.agent-workspaces', 'trash'));
  });

  it('nests a task worktree under its project id', () => {
    let layout = resolveManagedLayout(PROJECTS);

    assert.equal(
      resolveWorktreePath(layout, 'agent-portal', 'card-75'),
      path.join(PROJECTS, '.agent-workspaces', 'worktrees', 'agent-portal', 'card-75'),
    );
  });

  it('refuses identifiers that could escape the worktrees bucket', () => {
    let layout = resolveManagedLayout(PROJECTS);

    assert.throws(() => resolveWorktreePath(layout, '..', 'card'), /Invalid workspace identifier "\.\."/);
    assert.throws(() => resolveWorktreePath(layout, 'proj', 'a/b'), /Invalid workspace identifier "a\/b"/);
    assert.throws(() => resolveWorktreePath(layout, '', 'card'), /Invalid workspace identifier ""/);
  });

  it('refuses a relative projects root', () => {
    assert.throws(() => resolveManagedLayout('projects'), /must be an absolute path/);
  });

  it('marks only paths inside a managed root as managed', () => {
    let roots = [PROJECTS];
    let managed = path.join(PROJECTS, '.agent-workspaces', 'worktrees', 'p', 't');

    assert.equal(isManagedWorkspacePath(managed, roots), true);
    assert.equal(isManagedWorkspacePath(path.join(PROJECTS, '.agent-workspaces-old', 'x'), roots), false);
    assert.equal(isManagedWorkspacePath(path.join(PROJECTS, 'src'), roots), false);
    assert.equal(isManagedWorkspacePath(PROJECTS, roots), false);
  });

  it('chooses the most specific override: executor, then host, then the default root', () => {
    let overrides = [
      { scope: 'host', id: 'mac-1', root: '/mnt/host-projects' },
      { scope: 'executor', id: 'codex', root: '/mnt/codex-projects' },
    ];

    assert.equal(
      resolveManagedRoot({ defaultRoot: PROJECTS, overrides, hostId: 'mac-1', executorId: 'codex' }),
      '/mnt/codex-projects',
    );
    assert.equal(
      resolveManagedRoot({ defaultRoot: PROJECTS, overrides, hostId: 'mac-1', executorId: 'claude' }),
      '/mnt/host-projects',
    );
    assert.equal(
      resolveManagedRoot({ defaultRoot: PROJECTS, overrides, hostId: 'other', executorId: 'claude' }),
      PROJECTS,
    );
  });

  it('refuses a root nested inside another managed root', () => {
    let nested = path.join(PROJECTS, '.agent-workspaces', 'worktrees');

    assert.throws(
      () => assertNoNestedManagedRoots([PROJECTS, nested]),
      /nested inside the managed folder/,
    );
  });

  it('accepts independent roots', () => {
    assert.doesNotThrow(() => assertNoNestedManagedRoots([PROJECTS, '/srv/other']));
  });
});
