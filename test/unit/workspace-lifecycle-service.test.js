import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createRegistry } from '../../src/node/workspace-lifecycle/registry.js';
import { resolveManagedLayout } from '../../src/node/workspace-lifecycle/layout.js';
import { createWorkspaceLifecycle } from '../../src/node/workspace-lifecycle/service.js';
import { normalizeLifecycleSettings } from '../../src/node/workspace-lifecycle/settings.js';

const FIXTURE_BASE = fileURLToPath(new URL('../../tmp/workspace-lifecycle-tests', import.meta.url));
const DAY_MS = 24 * 60 * 60 * 1000;

describe('workspace lifecycle service', () => {
  let projectsRoot;
  let layout;
  let clock;
  let cards;
  let leases;
  let alive;
  let lifecycle;
  let registry;

  beforeEach(() => {
    fs.mkdirSync(FIXTURE_BASE, { recursive: true });
    projectsRoot = fs.mkdtempSync(path.join(FIXTURE_BASE, 'svc-'));
    layout = resolveManagedLayout(projectsRoot);
    fs.mkdirSync(layout.previews, { recursive: true });
    fs.mkdirSync(layout.trash, { recursive: true });
    clock = 1_000_000;
    cards = { c1: 'done' };
    leases = [];
    alive = new Set();
    registry = createRegistry(path.join(projectsRoot, 'registry.json'));
    lifecycle = createWorkspaceLifecycle({
      registry,
      getSettings: () => normalizeLifecycleSettings({ roots: [projectsRoot], retentionDays: 1 }),
      getCardStatus: cardId => cards[cardId] ?? null,
      getActiveLeases: () => leases,
      isProcessAlive: pid => alive.has(pid),
      verifyDurableOutcome: () => true,
      ownerId: 'me',
      now: () => clock,
    });
  });

  afterEach(() => {
    fs.rmSync(projectsRoot, { recursive: true, force: true });
  });

  function register(id, overrides = {}) {
    let dir = path.join(layout.previews, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), `<h1>${id}</h1>`);
    lifecycle.register({
      id, kind: 'preview', path: dir, projectsRoot, projectId: 'p', taskId: `task-${id}`,
      cardId: 'c1', agentId: null, host: 'h', ownerId: 'me', ...overrides,
    });
    return dir;
  }

  it('quarantines a safe owned preview of a Done task and accounts for the bytes', async () => {
    let dir = register('a');

    let before = await lifecycle.inventory();
    assert.equal(before.items[0].decision, 'quarantine');
    assert.ok(before.usage.reclaimableBytes > 0);

    let result = await lifecycle.quarantine('a');
    assert.equal(result.ok, true);
    assert.equal(fs.existsSync(dir), false);
  });

  it('keeps a pinned preview and one in a task that is not Done', async () => {
    register('pinned', { pinned: true });
    register('open', { cardId: 'c2' });
    cards.c2 = 'in-progress';

    let { items } = await lifecycle.inventory();
    let reasons = Object.fromEntries(items.map(item => [item.id, item.reason]));

    assert.equal(reasons.pinned, 'pinned');
    assert.equal(reasons.open, 'status_not_done');
  });

  it('keeps an entry owned by another installation and one with no owner', async () => {
    register('foreign', { ownerId: 'someone-else' });
    register('unmarked', { ownerId: null });

    let { items } = await lifecycle.inventory();

    assert.deepEqual(items.map(item => item.reason), ['ownership_unclear', 'ownership_unclear']);
  });

  it('keeps an entry with an active lease and one whose holder process is alive', async () => {
    register('leased');
    leases = [{ taskId: 'task-leased', holder: { pid: 4242 } }];
    alive.add(4242);

    let { items } = await lifecycle.inventory();

    assert.equal(items[0].reason, 'active_lease');
  });

  it('keeps a shared consumer: an entry another live entry depends on', async () => {
    register('shared');
    register('consumer', { dependsOn: ['shared'] });
    cards.c1 = 'in-progress';
    registry.update('consumer', { cardId: 'c2' });
    cards.c2 = 'in-progress';
    cards.c1 = 'done';

    let { items } = await lifecycle.inventory();
    let shared = items.find(item => item.id === 'shared');

    assert.equal(shared.dependents, 1);
    assert.equal(shared.reason, 'has_dependents');
  });

  it('refuses a path that is not registered and a path outside the managed buckets', async () => {
    let stray = path.join(projectsRoot, 'my-project');
    fs.mkdirSync(stray);
    register('outside', { path: stray });

    let { items } = await lifecycle.inventory();

    assert.equal(items[0].reason, 'outside_managed_layout');
    assert.equal((await lifecycle.quarantine('outside')).ok, false);
    assert.equal(fs.existsSync(stray), true);
    assert.equal((await lifecycle.quarantine('nope')).ok, false);
  });

  it('refuses a symlink that escapes the bucket and leaves the target alone', async () => {
    let target = path.join(projectsRoot, 'user-data');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'keep.txt'), 'mine');
    let link = path.join(layout.previews, 'link');
    fs.symlinkSync(target, link);
    lifecycle.register({
      id: 'link', kind: 'preview', path: link, projectsRoot, projectId: 'p', taskId: 't',
      cardId: 'c1', ownerId: 'me',
    });

    let result = await lifecycle.quarantine('link');

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'symlink_escape');
    assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf-8'), 'mine');
  });

  it('rechecks a lease taken after the listing, immediately before acting', async () => {
    register('late');
    await lifecycle.inventory();
    leases = [{ taskId: 'task-late', holder: { pid: 1 } }];

    let result = await lifecycle.quarantine('late');

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'active_lease');
  });

  it('restores a quarantined preview byte for byte, and purges only after retention', async () => {
    let dir = register('r');
    let original = fs.readFileSync(path.join(dir, 'index.html'), 'utf-8');
    await lifecycle.quarantine('r');

    clock += DAY_MS / 2;
    assert.deepEqual((await lifecycle.purgeExpired()).purged, []);
    let restored = await lifecycle.restore('r');
    assert.equal(restored.ok, true);
    assert.equal(fs.readFileSync(path.join(dir, 'index.html'), 'utf-8'), original);

    await lifecycle.quarantine('r');
    clock += DAY_MS * 2;
    assert.deepEqual((await lifecycle.purgeExpired()).purged, ['r']);
  });

  it('drops a purged entry from the inventory instead of failing on its missing path', async () => {
    register('gone');
    await lifecycle.quarantine('gone');
    clock += DAY_MS * 2;
    await lifecycle.purgeExpired();

    let { items } = await lifecycle.inventory();

    assert.deepEqual(items, []);
  });

  it('recovers after an interruption between the move and the registry write', async () => {
    let dir = register('crash');
    let realUpdate = registry.update;
    registry.update = () => { throw new Error('process died'); };
    await assert.rejects(() => lifecycle.quarantine('crash'), /process died/);
    registry.update = realUpdate;
    assert.equal(fs.existsSync(dir), false);

    let pass = await lifecycle.reconcile();

    assert.deepEqual(pass.recovered, ['crash']);
    assert.equal((await lifecycle.restore('crash')).ok, true);
    assert.equal(fs.existsSync(path.join(dir, 'index.html')), true);
  });

  it('dry run lists what reconcile would do and changes nothing', async () => {
    let dir = register('d');
    register('p2', { pinned: true });

    let plan = await lifecycle.dryRun();

    assert.deepEqual(plan.wouldQuarantine, ['d']);
    assert.deepEqual(plan.wouldKeep, [{ id: 'p2', reason: 'pinned' }]);
    assert.equal(fs.existsSync(dir), true);
  });
});
