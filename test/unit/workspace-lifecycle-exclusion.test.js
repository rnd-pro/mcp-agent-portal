import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  assertNotManagedPath,
  isExcludedFromScanning,
  withoutManagedPaths,
} from '../../src/node/workspace-lifecycle/exclusion.js';
import { normalizeLifecycleSettings } from '../../src/node/workspace-lifecycle/settings.js';
import { resolveProjectScopedToolParams } from '../../src/node/project-graph/project-scoped-args.js';
import { StateGraph } from '../../src/node/state-graph.js';

const ROOT = path.resolve('/srv/projects');
const OVERRIDE_ROOT = path.resolve('/mnt/fast');
const settings = {
  roots: [ROOT],
  overrides: [{ scope: 'host', id: 'mac-1', root: OVERRIDE_ROOT }],
};

describe('workspace lifecycle exclusion', () => {
  it('excludes the managed folder and everything in it', () => {
    assert.equal(isExcludedFromScanning(path.join(ROOT, '.agent-workspaces'), settings), true);
    assert.equal(isExcludedFromScanning(path.join(ROOT, '.agent-workspaces', 'worktrees', 'p', 't', 'src'), settings), true);
  });

  it('excludes the managed folder of an override root', () => {
    assert.equal(isExcludedFromScanning(path.join(OVERRIDE_ROOT, '.agent-workspaces', 'previews', 'x'), settings), true);
  });

  it('excludes a managed folder of a root that is not configured yet', () => {
    assert.equal(isExcludedFromScanning('/elsewhere/.agent-workspaces/worktrees/p/t', settings), true);
  });

  it('excludes the card copies an earlier layout keeps inside a repository', () => {
    assert.equal(isExcludedFromScanning(path.join(ROOT, 'shop', '.agent-portal-worktrees'), settings), true);
    assert.equal(isExcludedFromScanning(path.join(ROOT, 'shop', '.agent-portal-worktrees', 'card-1', 'src'), settings), true);
    assert.equal(isExcludedFromScanning(path.join(ROOT, 'shop', '.agent-portal-worktrees-old'), settings), false);
  });

  it('excludes a link that leads into a managed folder', () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exclusion-'));
    try {
      let copy = path.join(dir, '.agent-workspaces/worktrees/shop/card-1');
      fs.mkdirSync(copy, { recursive: true });
      fs.symlinkSync(copy, path.join(dir, 'shop'));
      assert.equal(isExcludedFromScanning(path.join(dir, 'shop'), settings), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps ordinary projects and look-alike names discoverable', () => {
    assert.equal(isExcludedFromScanning(path.join(ROOT, 'agent-portal'), settings), false);
    assert.equal(isExcludedFromScanning(path.join(ROOT, '.agent-workspaces-old', 'x'), settings), false);
    assert.equal(isExcludedFromScanning(ROOT, settings), false);
  });

  it('filters managed paths out of a watcher or discovery list', () => {
    let kept = withoutManagedPaths([
      path.join(ROOT, 'a'),
      path.join(ROOT, '.agent-workspaces', 'worktrees', 'a', 't'),
    ], settings);

    assert.deepEqual(kept, [path.join(ROOT, 'a')]);
  });

  it('refuses to index a managed path through Project Graph tool arguments', () => {
    let params = { arguments: { projectId: 'p1', path: '.agent-workspaces/worktrees/p/t' } };

    assert.throws(
      () => resolveProjectScopedToolParams(params, () => ROOT, settings),
      /inside a managed agent-workspaces folder/,
    );
    let ok = resolveProjectScopedToolParams({ arguments: { projectId: 'p1', path: 'src' } }, () => ROOT, settings);
    assert.equal(ok.arguments.path, path.join(ROOT, 'src'));
  });

  it('refuses an absolute managed path in Project Graph tool arguments as well', () => {
    let managed = path.join(ROOT, '.agent-workspaces', 'worktrees', 'p', 't');

    assert.throws(
      () => resolveProjectScopedToolParams({ arguments: { path: managed } }, () => ROOT, settings),
      /inside a managed agent-workspaces folder/,
    );
    let ok = resolveProjectScopedToolParams({ arguments: { path: path.join(ROOT, 'src') } }, () => ROOT, settings);
    assert.equal(ok.arguments.path, path.join(ROOT, 'src'));
  });

  it('refuses a managed file in the Project Graph arguments of a project call', () => {
    let file = '.agent-workspaces/worktrees/p/t/index.js';
    for (let target of [ROOT, '.']) {
      assert.throws(
        () => resolveProjectScopedToolParams({ arguments: { projectId: 'p1', path: target, file } }, () => ROOT, settings),
        /inside a managed agent-workspaces folder/,
      );
    }
  });

  it('refuses to register a managed path as a project in the state graph, whatever the caller', () => {
    let stateGraph = {
      _state: { projects: {} },
      getSettings: () => ({ workspaceLifecycle: { roots: [ROOT] } }),
      commit: () => 0,
    };
    let managed = path.join(ROOT, '.agent-workspaces', 'previews', 'x');

    assert.throws(
      () => StateGraph.prototype.addProject.call(stateGraph, { path: managed }, 'ide'),
      /Cannot register as a project/,
    );
    assert.deepEqual(stateGraph._state.projects, {});
  });

  it('names the action in the refusal', () => {
    assert.throws(
      () => assertNotManagedPath(path.join(ROOT, '.agent-workspaces', 'x'), settings, 'open as a project'),
      /Cannot open as a project/,
    );
  });
});

describe('workspace lifecycle settings', () => {
  it('applies defaults and normalizes roots', () => {
    let normalized = normalizeLifecycleSettings({ roots: [`${ROOT}/`] });

    assert.deepEqual(normalized.roots, [ROOT]);
    assert.equal(normalized.retentionDays, 7);
  });

  it('refuses unknown keys so a credential cannot be stored here', () => {
    assert.throws(() => normalizeLifecycleSettings({ apiToken: 'x' }), /Unknown workspace lifecycle setting "apiToken"/);
  });

  it('refuses a root nested in a managed folder', () => {
    assert.throws(
      () => normalizeLifecycleSettings({ roots: [ROOT, path.join(ROOT, '.agent-workspaces', 'worktrees')] }),
      /nested inside the managed folder/,
    );
  });

  it('refuses an override with an unknown scope or a relative root', () => {
    assert.throws(() => normalizeLifecycleSettings({ overrides: [{ scope: 'team', id: 'a', root: ROOT }] }), /scope must be one of/);
    assert.throws(() => normalizeLifecycleSettings({ overrides: [{ scope: 'host', id: 'a', root: 'rel' }] }), /absolute path/);
  });
});
