import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createCoreRoutes } from '../../src/node/server/routes/core-routes.js';
import { createOperationRoutes } from '../../src/node/server/routes/operation-routes.js';
import { portalStateDir } from '../../src/node/ops/portal-paths.js';
import { withCallerAudit } from '../../src/node/server/caller-audit.js';
import { getTaskSecretStore, _resetTaskSecretStore } from '../../packages/agent-pool-mcp/src/runner/task-secret-store.js';
import { TASK_SECRET_HEADER } from '../../src/node/server/agent-identity-resolver.js';
import { CALLER_ACTIONS } from '../../src/node/server/caller-actions.js';
import {
  managedPlaywrightPaths,
} from '../../src/node/browser/managed-playwright.js';
import { createManagedPlaywrightStatus } from '../../src/node/browser/managed-playwright-status.js';
import {
  availableMarketplaceServers,
  installedMarketplaceEntries,
  installedMarketplaceKey,
  managedPlaywrightCardState,
  managedPlaywrightWarning,
  withoutInstalledMarketplaceItem,
} from '../../web/panels/Marketplace/managedPlaywrightPresentation.js';

function request(body) {
  let req = new EventEmitter();
  req.headers = {};
  process.nextTick(() => {
    req.emit('data', JSON.stringify(body));
    req.emit('end');
  });
  return req;
}

function response() {
  return {
    status: null,
    body: '',
    writeHead(status) {
      this.status = status;
    },
    end(body = '') {
      this.body = body;
    },
    json() {
      return JSON.parse(this.body);
    },
  };
}

test('Marketplace provisions the registered managed browser and reports retryable failure', async () => {
  let attempts = 0;
  let calls = [];
  let managedPath = managedPlaywrightPaths().installRoot;
  let managed = {
    async provisionManagedPlaywright() {
      attempts += 1;
      if (attempts === 1) throw new Error('Controlled browser download failure. Retry provisioning.');
      return {
        installed: true,
        enabled: true,
        available: true,
        version: '1.66.1',
        warning: `Previous backup remains at ${managedPath}.`,
      };
    },
    async enableManagedPlaywright(enabled) {
      calls.push(enabled ? 'enable' : 'disable');
      return { installed: true, enabled, available: enabled };
    },
    managedPlaywrightInUse() {
      return false;
    },
    async removeManagedPlaywright(options) {
      calls.push(options.isInUse() ? 'remove-refused' : 'remove');
      return { installed: false, enabled: false, available: false };
    },
  };
  let routes = createOperationRoutes({
    proxyManager: {},
    projectRoot: '/tmp',
    managedPlaywright: managed,
  });
  let journal = [];
  let stateGraph = {
    get: () => undefined,
    commit: ops => journal.push(...ops.map(op => op.value)),
  };
  routes = withCallerAudit(routes, {
    'POST /api/marketplace/playwright': CALLER_ACTIONS['POST /api/marketplace/playwright'],
  }, () => stateGraph);

  let failed = response();
  await routes['POST /api/marketplace/install'](request({ name: 'playwright' }), failed);
  assert.equal(failed.status, 503);
  assert.match(failed.json().error, /Controlled browser download failure/);

  let retried = response();
  await routes['POST /api/marketplace/install'](request({ name: 'playwright' }), retried);
  assert.equal(retried.status, 200);
  assert.equal(retried.json().ok, true);
  assert.equal(retried.json().warning.includes(managedPath), false);
  assert.match(retried.json().warning, /<managed-playwright>/);
  assert.match(managedPlaywrightWarning(retried.json().warning), /Managed browser recovery needs attention/);

  for (let action of ['disable', 'enable', 'remove']) {
    let result = response();
    await routes['POST /api/marketplace/playwright'](request({ action }), result);
    assert.equal(result.status, 200);
  }
  assert.deepEqual(calls, ['disable', 'enable', 'remove']);
  assert.deepEqual(journal.map(event => event.sideEffects[0].target), [
    'POST /api/marketplace/playwright',
    'POST /api/marketplace/playwright',
    'POST /api/marketplace/playwright',
  ]);
  assert.deepEqual(journal.map(event => event.sideEffects[0].action), [
    'settings.limits',
    'settings.limits',
    'settings.limits',
  ]);
});

test('Marketplace removal preserves the managed installation while an operation is active', async () => {
  let routes = createOperationRoutes({
    proxyManager: {},
    projectRoot: '/tmp',
    managedPlaywright: {
      managedPlaywrightInUse: () => true,
      async removeManagedPlaywright({ isInUse }) {
        if (isInUse()) throw new Error('Managed Playwright is in use. Stop its browser operation before removing it.');
      },
      async provisionManagedPlaywright() {},
      async enableManagedPlaywright() {},
    },
  });
  let result = response();
  await routes['POST /api/marketplace/playwright'](request({ action: 'remove' }), result);
  assert.equal(result.status, 409);
  assert.match(result.json().error, /Stop its browser operation/);
});

test('Marketplace keeps custom and managed Playwright identities and removals independent', async () => {
  let playwrightCatalog = [{ name: 'playwright', managedInstaller: 'playwright' }];
  assert.equal(availableMarketplaceServers(playwrightCatalog, new Set(['playwright']), false).length, 1);
  assert.equal(availableMarketplaceServers(playwrightCatalog, new Set(), true).length, 0);
  let [ordinaryEntry, managedEntry] = installedMarketplaceEntries({
    playwright: { command: 'custom-playwright' },
  }, {
    supported: true,
    installed: true,
    healthy: true,
    enabled: true,
    version: '1.66.1',
    browser: 'chromium',
    browserRevision: '1260',
    platform: process.platform,
    architecture: process.arch,
    nodeVersion: process.versions.node,
    available: true,
    settingsValid: true,
    removalPending: false,
    reason: null,
    warning: null,
  });
  let ordinary = {
    ...ordinaryEntry,
    itemKey: installedMarketplaceKey(ordinaryEntry.name),
  };
  let managed = {
    ...managedEntry,
    itemKey: installedMarketplaceKey(managedEntry.name, true),
  };
  let items = [ordinary, managed];
  assert.notEqual(ordinary.itemKey, managed.itemKey);
  assert.deepEqual(withoutInstalledMarketplaceItem(items, ordinary.itemKey), [managed]);
  assert.deepEqual(withoutInstalledMarketplaceItem(items, managed.itemKey), [ordinary]);

  let removed = [];
  let servers = new Map([['playwright', { command: 'custom-playwright' }]]);
  let routes = createOperationRoutes({
    proxyManager: {
      removeServer(name) {
        removed.push(name);
        servers.delete(name);
      },
    },
    projectRoot: '/tmp',
    managedPlaywright: {
      managedPlaywrightInUse: () => false,
      async removeManagedPlaywright() {
        removed.push('managed-playwright');
        return { installed: false };
      },
      async provisionManagedPlaywright() {},
      async enableManagedPlaywright() {},
    },
  });
  let customResult = response();
  await routes['POST /api/marketplace/remove'](request({ name: 'playwright' }), customResult);
  assert.equal(customResult.status, 200);
  assert.equal(servers.has('playwright'), false);
  assert.deepEqual(removed, ['playwright']);

  servers.set('playwright', { command: 'custom-playwright' });
  let managedResult = response();
  await routes['POST /api/marketplace/playwright'](request({ action: 'remove' }), managedResult);
  assert.equal(managedResult.status, 200);
  assert.equal(servers.has('playwright'), true);
  assert.deepEqual(removed, ['playwright', 'managed-playwright']);
});

test('Marketplace keeps an invalid owned Playwright installation visible for retry and removal', () => {
  let status = {
    supported: true,
    installed: false,
    installationPresent: true,
    healthy: false,
    enabled: false,
    version: null,
    browser: 'chromium',
    browserRevision: '1260',
    platform: process.platform,
    architecture: process.arch,
    nodeVersion: process.versions.node,
    available: false,
    settingsValid: true,
    removalPending: false,
    reason: 'Pinned Playwright package entries are missing, unreadable, redirected, or outside managed storage. ' +
      'Retry provisioning or remove Managed Playwright in Marketplace.',
    warning: null,
  };
  let entries = installedMarketplaceEntries({}, status);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].managed, true);
  assert.equal(availableMarketplaceServers(
    [{ name: 'playwright', managedInstaller: 'playwright' }],
    new Set(),
    true,
  ).length, 0);
  let presentation = managedPlaywrightCardState(status);
  assert.equal(presentation.action, 'managed-retry');
  assert.equal(presentation.managedRemoval, true);
  assert.equal(managedPlaywrightCardState({ ...status, removalPending: true }).managedRemoval, false);
});

test('Marketplace repairs invalid settings only through enablement of a validated browser', () => {
  let base = {
    supported: true,
    installed: true,
    installationPresent: true,
    browserReady: true,
    healthy: false,
    enabled: false,
    settingsValid: false,
    removalPending: false,
    warning: 'Managed Playwright settings are invalid.',
  };
  let intact = managedPlaywrightCardState(base);
  assert.equal(intact.action, 'managed-toggle');
  assert.equal(intact.managedProvisionRetry, false);
  assert.equal(intact.managedRemoval, true);

  let incomplete = managedPlaywrightCardState({
    ...base,
    installed: false,
    browserReady: false,
  });
  assert.equal(incomplete.action, 'managed-unsupported');
  assert.equal(incomplete.managedProvisionRetry, false);
  assert.equal(incomplete.managedRemoval, true);

  let pending = managedPlaywrightCardState({
    ...base,
    removalPending: true,
  });
  assert.equal(pending.action, 'managed-cleanup');
  assert.equal(pending.managedRemoval, false);
  assert.equal(pending.managedProvisionRetry, false);
});

test('Marketplace lifecycle errors redact managed paths and preserve conflict status', async () => {
  let paths = managedPlaywrightPaths();
  let managed = {
    managedPlaywrightInUse: () => false,
    async enableManagedPlaywright() {
      throw new Error(`Enable failed at ${paths.installRoot}. Retry after checking managed storage.`);
    },
    async removeManagedPlaywright() {
      throw new Error(`Remove failed at ${paths.installRoot}. Retry after checking managed storage.`);
    },
    async provisionManagedPlaywright() {},
  };
  let routes = createOperationRoutes({
    proxyManager: {},
    projectRoot: '/tmp',
    managedPlaywright: managed,
  });
  for (let action of ['enable', 'disable', 'remove']) {
    let result = response();
    await routes['POST /api/marketplace/playwright'](request({ action }), result);
    assert.equal(result.status, 400);
    assert.equal(result.json().error.includes(paths.installRoot), false);
    assert.match(result.json().error, /Retry after checking managed storage/);
  }
  let conflictRoutes = createOperationRoutes({
    proxyManager: {},
    projectRoot: '/tmp',
    managedPlaywright: {
      ...managed,
      managedPlaywrightInUse: () => true,
      async removeManagedPlaywright() {
        throw new Error('Managed Playwright is in use. Stop its browser operation before removing it.');
      },
    },
  });
  let conflict = response();
  await conflictRoutes['POST /api/marketplace/playwright'](request({ action: 'remove' }), conflict);
  assert.equal(conflict.status, 409);
  assert.match(conflict.json().error, /Stop its browser operation/);
});

test('Marketplace removal returns a sanitized warning for a retained backup', async () => {
  let managedPath = managedPlaywrightPaths().installRoot;
  let routes = createOperationRoutes({
    proxyManager: {},
    projectRoot: '/tmp',
    managedPlaywright: {
      managedPlaywrightInUse: () => false,
      async enableManagedPlaywright() {
        return {};
      },
      async removeManagedPlaywright() {
        return {
          installed: false,
          removalPending: true,
          warning: `Managed Playwright was removed, but a previous backup could not be removed: Persistent cleanup failure at ${managedPath}. Retry removal when managed storage is writable.`,
        };
      },
      async provisionManagedPlaywright() {
        return {};
      },
    },
  });
  let result = response();
  await routes['POST /api/marketplace/playwright'](request({ action: 'remove' }), result);
  assert.equal(result.status, 200);
  assert.equal(result.json().warning.includes(managedPath), false);
  assert.match(managedPlaywrightWarning(result.json().warning), /Managed browser recovery needs attention/);
  assert.match(managedPlaywrightWarning(result.json().warning), /previous backup could not be removed/);
  assert.equal(managedPlaywrightWarning(result.json().warning).includes(managedPath), false);
  assert.doesNotMatch(managedPlaywrightWarning(result.json().warning), /<managed-playwright>/);
});

test('Marketplace keeps a localized retry action while cleanup remains pending', async () => {
  let attempts = 0;
  let routes = createOperationRoutes({
    proxyManager: {},
    projectRoot: '/tmp',
    managedPlaywright: {
      managedPlaywrightInUse: () => false,
      async removeManagedPlaywright() {
        attempts += 1;
        return attempts === 1
          ? {
            installed: false,
            removalPending: true,
            warning: 'Managed Playwright removal cleanup is still pending. Retry removal when managed storage is writable.',
          }
          : {
            installed: false,
            removalPending: false,
          };
      },
      async enableManagedPlaywright() {},
      async provisionManagedPlaywright() {},
    },
  });
  let pending = response();
  await routes['POST /api/marketplace/playwright'](request({ action: 'remove' }), pending);
  assert.equal(pending.json().removalPending, true);
  assert.match(managedPlaywrightWarning(pending.json().warning), /Retry removal/);
  assert.equal(managedPlaywrightCardState({ removalPending: true }).action, 'managed-cleanup');
  assert.match(managedPlaywrightCardState({ removalPending: true }).actionLabel, /Retry removal/);

  let completed = response();
  await routes['POST /api/marketplace/playwright'](request({ action: 'remove' }), completed);
  assert.equal(completed.json().removalPending, false);
  assert.equal(attempts, 2);
  assert.equal(managedPlaywrightWarning(undefined), '');
});

test('Marketplace presentation keeps initial managed removal separate from pending retry', () => {
  let installed = managedPlaywrightCardState({
    supported: true,
    installed: true,
    healthy: true,
    enabled: true,
    settingsValid: true,
  });
  let damagedSettings = managedPlaywrightCardState({
    supported: true,
    installed: false,
    healthy: false,
    enabled: false,
    settingsValid: false,
  });
  let pending = managedPlaywrightCardState({
    supported: true,
    installed: false,
    healthy: false,
    enabled: false,
    settingsValid: false,
    removalPending: true,
  });
  assert.equal(installed.managedRemoval, true);
  assert.equal(damagedSettings.managedRemoval, true);
  assert.equal(pending.managedRemoval, false);
  assert.equal(pending.action, 'managed-cleanup');
});

test('unavailable managed storage leaves unrelated Marketplace entries available', () => {
  fs.mkdirSync(portalStateDir(), { recursive: true });
  let fixtureRoot = fs.mkdtempSync(path.join(portalStateDir(), 'marketplace-storage-'));
  let managedPath = path.join(fixtureRoot, 'managed-playwright');
  fs.mkdirSync(managedPath);
  let statusReader = createManagedPlaywrightStatus({
    installRoot: managedPath,
    activeDir: path.join(managedPath, 'active'),
    removalMarker: path.join(managedPath, 'removal.pending'),
    platformSupport: () => ({
      supported: true,
      platform: process.platform,
      architecture: process.arch,
      nodeVersion: process.versions.node,
      reason: null,
    }),
    readManifest: () => null,
    readManagedEnablement: () => null,
  });
  let readdirSync = fs.readdirSync;
  let inspectedManagedStorage = false;
  fs.readdirSync = (target, ...args) => {
    if (target === managedPath) {
      inspectedManagedStorage = true;
      let error = new Error('Controlled managed storage access failure at a private path.');
      error.code = 'EACCES';
      throw error;
    }
    return readdirSync(target, ...args);
  };
  try {
    let routes = createCoreRoutes({
      proxyManager: {
        servers: new Map(),
        monitors: new Map(),
      },
      projectRoot: '/tmp',
      readManagedPlaywrightHealth: statusReader.health,
    });
    let result = response();
    routes['GET /api/marketplace']({}, result);
    let body = result.json();
    assert.equal(result.status, 200);
    assert.ok(body.available.some(server => server.name === 'filesystem'));
    assert.equal(body.managed.playwright.available, false);
    assert.equal(body.managed.playwright.healthy, false);
    assert.equal(body.managed.playwright.enabled, false);
    assert.equal(inspectedManagedStorage, true);
    assert.match(body.managed.playwright.warning, /Check its permissions/);
    assert.equal(JSON.stringify(body.managed.playwright).includes(managedPath), false);
    assert.equal(JSON.stringify(body.managed.playwright).includes('private path'), false);
  } finally {
    fs.readdirSync = readdirSync;
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('Marketplace rejects inherited lifecycle action names without calling an operation', async () => {
  let calls = 0;
  let routes = createOperationRoutes({
    proxyManager: {},
    projectRoot: '/tmp',
    managedPlaywright: {
      managedPlaywrightInUse: () => false,
      async enableManagedPlaywright() {
        calls += 1;
      },
      async removeManagedPlaywright() {
        calls += 1;
      },
      async provisionManagedPlaywright() {},
    },
  });
  for (let action of ['constructor', 'toString', '__proto__']) {
    let result = response();
    await routes['POST /api/marketplace/playwright'](request({ action }), result);
    assert.equal(result.status, 400);
  }
  assert.equal(calls, 0);
});

test('identified runs cannot change managed browser availability', async () => {
  fs.mkdirSync(portalStateDir(), { recursive: true });
  let dir = fs.mkdtempSync(path.join(portalStateDir(), 'marketplace-caller-'));
  _resetTaskSecretStore();
  try {
    let store = getTaskSecretStore({ dir });
    let { secret } = store.mint({ taskId: 'test-availability', serverAssignedSlug: 'implementer' });
    let routes = createOperationRoutes({ proxyManager: {}, projectRoot: dir, managedPlaywright: {} });
    for (let action of ['install', 'enable', 'disable', 'remove']) {
      let install = action === 'install';
      let req = request(install ? { name: 'playwright' } : { action });
      req.headers[TASK_SECRET_HEADER] = secret;
      let result = response();
      let endpoint = install ? 'install' : 'playwright';
      await routes['POST /api/marketplace/' + endpoint](req, result);
      assert.equal(result.status, 403);
      assert.match(result.json().error, /cannot change settings/);
    }
  } finally {
    _resetTaskSecretStore();
    fs.rmSync(dir, { recursive: true });
  }
});
