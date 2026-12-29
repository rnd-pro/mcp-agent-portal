import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { createManagedPlaywrightLauncher } from '../../src/node/browser/managed-playwright-launch.js';
import { createManagedPlaywrightLeases } from '../../src/node/browser/managed-playwright-leases.js';
import { tryFileLock } from '../../src/node/ops/file-lock.js';
import { admitInline } from '../../packages/agent-pool-mcp/src/capabilities/admission.js';
import { resolveHostResourcesPolicy } from '../../packages/agent-pool-mcp/src/operations/profiles.js';

import {
  matchesBrowserGateLocation,
  readBrowserGateHandoff,
} from '../../src/node/browser/managed-playwright-gate.js';

function createFixture(moduleSource, {
  track,
  onRelease = () => {},
  withManagedLock,
  launchWatchdogMs,
} = {}) {
  let folder = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-launch-'));
  let entry = path.join(folder, 'playwright.mjs');
  fs.writeFileSync(entry, moduleSource);
  let controller = new AbortController();
  let lifecycle;
  let launch = createManagedPlaywrightLauncher({
    withManagedLock: withManagedLock ?? (operation => operation()),
    getStatus: () => ({ available: true, version: 'managed-1' }),
    launchWatchdogMs,
    leases: {
      reserve: context => {
        context.signal?.addEventListener(
          'abort',
          () => controller.abort(context.signal.reason),
          { once: true },
        );
        if (context.signal?.aborted) controller.abort(context.signal.reason);
        return Promise.resolve({
          run: callback => {
            lifecycle = Promise.resolve().then(() => callback(controller.signal)).then(
              value => ({ started: true, value, stop: null }),
              error => ({ started: true, error, stop: null }),
            ).finally(onRelease);
            return lifecycle;
          },
        });
      },
      track: track ?? (browser => {
        let settleClosed;
        let closed = new Promise(resolve => { settleClosed = resolve; });
        browser.once('disconnected', settleClosed);
        return {
          browser,
          signal: new AbortController().signal,
          close: async () => browser.close(),
          touch: () => {},
          closed,
        };
      }),
    },
  });
  return {
    entry,
    launch,
    lifecycle: () => lifecycle,
    cleanup: () => fs.rmSync(folder, { recursive: true, force: true }),
    controller,
  };
}

test('holds the managed session boundary through close and uses the provisioned browser inputs', async () => {
  let source = `
    let listener;
    let browser = {
      once(event, callback) { if (event === 'disconnected') listener = callback; },
      async close() { listener?.(); },
    };
    export const chromium = {
      launch: async options => {
        if (options.executablePath !== '/managed/playwright/chromium') throw new Error('wrong executable');
        if (options.chromiumSandbox !== true) throw new Error('sandbox disabled');
        if (options.headless !== true) throw new Error('headless was not the default');
        return browser;
      },
    };
  `;
  let fixture = createFixture(source);
  try {
    let session = await fixture.launch(
      fixture.entry,
      { available: true, version: 'managed-1' },
      {
        executablePath: '/managed/playwright/chromium',
        chromiumSandbox: true,
      },
      {},
      { project: 'regression-project', idleTimeoutMs: 60_000 },
    );
    assert.equal(typeof session.close, 'function');
    assert.equal(typeof session.touch, 'function');
    assert.ok(session.browser);
    await session.close();
    await fixture.lifecycle();
  } finally {
    fixture.cleanup();
  }
});
test('public launch cancels while waiting for the provisioning lock', async () => {
  let waiting;
  let entered = new Promise(resolve => { waiting = resolve; });
  let fixture = createFixture('throw new Error("must not import");', {
    withManagedLock: async (operation, { signal }) => {
      waiting();
      await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      return operation();
    },
  });
  let controller = new AbortController();
  try {
    let ready = fixture.launch(
      fixture.entry, { version: 'managed-1' }, {}, {}, { signal: controller.signal },
    );
    await entered;
    controller.abort(new Error('cancelled at lock'));
    await assert.rejects(ready, /cancelled at lock/);
    assert.equal(fixture.lifecycle(), undefined);
  } finally {
    fixture.cleanup();
  }
});
test('a stalled launch times out for the caller and closes a late browser once', async () => {
  let source = `
    let finish;
    export let closes = 0;
    export let complete = () => {
      let disconnected;
      finish({
        once(event, callback) { disconnected = callback; },
        async close() { closes++; disconnected(); },
      });
    };
    export const chromium = {
      launch: () => new Promise(resolve => { finish = resolve; }),
    };
  `;
  let fixture = createFixture(source);
  try {
    let module = await import(pathToFileURL(fixture.entry).href);
    await assert.rejects(fixture.launch(
      fixture.entry, { version: 'managed-1' }, {}, { timeout: 10 },
    ), /launch timed out/);
    assert.equal(typeof fixture.lifecycle()?.then, 'function');
    module.complete();
    await fixture.lifecycle();
    assert.equal(module.closes, 1);
  } finally {
    fixture.cleanup();
  }
});
test('releases the admitted operation when managed browser launch fails', async () => {
  let source = 'export const chromium = { launch: async () => { throw new Error("launch rejected"); } };';
  let released = 0;
  let fixture = createFixture(source, {
    track: () => assert.fail('a failed launch cannot be tracked'),
    onRelease: () => { released += 1; },
  });
  let originalLifecycle = fixture.lifecycle;
  try {
    await assert.rejects(
      fixture.launch(fixture.entry, { available: true, version: 'managed-1' }, {}, {}),
      /launch rejected/,
    );
    await originalLifecycle();
    assert.equal(released, 1);
  } finally {
    fixture.cleanup();
  }
});
test('rejects negative, NaN, and Infinity launch timeouts before taking a lock, lease, or launch', async () => {
  let lockCalls = 0;
  let reserveCalls = 0;
  let trackCalls = 0;
  let launch = createManagedPlaywrightLauncher({
    withManagedLock: () => {
      lockCalls += 1;
      throw new Error('must not acquire lock');
    },
    getStatus: () => ({
      available: true,
      version: 'managed-1',
    }),
    leases: {
      reserve: async () => {
        reserveCalls += 1;
        throw new Error('must not reserve lease');
      },
      track: () => {
        trackCalls += 1;
        throw new Error('must not track browser');
      },
    },
  });
  for (let invalidTimeout of [
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ]) {
    await assert.rejects(
      launch('file:///missing-playwright.mjs', {
        version: 'managed-1',
      }, {}, {
        timeout: invalidTimeout,
      }),
      /must be a non-negative number/,
    );
  }
  assert.deepEqual([
    lockCalls,
    reserveCalls,
    trackCalls,
  ], [
    0,
    0,
    0,
  ]);
});
test('forwards timeout 0 to Playwright while bounding a stalled launch by the outer watchdog', async () => {
  let source = `
    let finish;
    export let seenOptions = null;
    export let closes = 0;
    export let complete = () => {
      let disconnected;
      finish({
        once(event, callback) { disconnected = callback; },
        async close() { closes += 1; disconnected(); },
      });
    };
    export const chromium = {
      launch: options => {
        seenOptions = options;
        return new Promise(resolve => { finish = resolve; });
      },
    };
  `;
  let released = 0;
  let fixture = createFixture(source, {
    launchWatchdogMs: 25,
    onRelease: () => { released += 1; },
  });
  try {
    let module = await import(pathToFileURL(fixture.entry).href);
    await assert.rejects(
      fixture.launch(
        fixture.entry,
        { version: 'managed-1' },
        {
          executablePath: '/managed/chromium',
          chromiumSandbox: true,
        },
        { timeout: 0 },
      ),
      /launch timed out/,
    );
    assert.equal(module.seenOptions.timeout, 0);
    assert.equal(module.seenOptions.chromiumSandbox, true);
    assert.equal(released, 0);
    module.complete();
    await fixture.lifecycle();
    assert.equal(module.closes, 1);
    assert.equal(released, 1);
  } finally {
    fixture.cleanup();
  }
});
test('caps the outer watchdog when launch timeout exceeds 30000 ms', async () => {
  let source = `
    let finish;
    export let seenOptions = null;
    export let closes = 0;
    export let complete = () => {
      let disconnected;
      finish({
        once(event, callback) { disconnected = callback; },
        async close() { closes += 1; disconnected(); },
      });
    };
    export const chromium = {
      launch: options => {
        seenOptions = options;
        return new Promise(resolve => { finish = resolve; });
      },
    };
  `;
  let released = 0;
  let fixture = createFixture(source, {
    launchWatchdogMs: 25,
    onRelease: () => { released += 1; },
  });
  try {
    let module = await import(pathToFileURL(fixture.entry).href);
    await assert.rejects(
      fixture.launch(
        fixture.entry,
        { version: 'managed-1' },
        {},
        { timeout: 60_000 },
      ),
      /launch timed out/,
    );
    assert.equal(module.seenOptions.timeout, 60_000);
    module.complete();
    await fixture.lifecycle();
    assert.equal(module.closes, 1);
    assert.equal(released, 1);
  } finally {
    fixture.cleanup();
  }
});
test('abort cancellation during a timeout 0 launch closes a late browser once without retrying', async () => {
  let source = `
    let finish;
    export let launches = 0;
    export let closes = 0;
    export let complete = () => {
      let disconnected;
      finish({
        once(event, callback) { disconnected = callback; },
        async close() { closes += 1; disconnected(); },
      });
    };
    export const chromium = {
      launch: () => {
        launches += 1;
        return new Promise(resolve => { finish = resolve; });
      },
    };
  `;
  let released = 0;
  let fixture = createFixture(source, {
    launchWatchdogMs: 5_000,
    onRelease: () => { released += 1; },
  });
  let abort = new AbortController();
  try {
    let module = await import(pathToFileURL(fixture.entry).href);
    let ready = fixture.launch(
      fixture.entry,
      { version: 'managed-1' },
      {},
      { timeout: 0 },
      { signal: abort.signal },
    );
    await new Promise(resolve => setImmediate(resolve));
    abort.abort(new DOMException('caller cancelled zero-timeout launch', 'AbortError'));
    await assert.rejects(ready, /caller cancelled zero-timeout launch/);
    module.complete();
    await fixture.lifecycle();
    assert.equal(module.launches, 1);
    assert.equal(module.closes, 1);
    assert.equal(released, 1);
  } finally {
    fixture.cleanup();
  }
});
test('does not import or launch when host admission is contended', async () => {
  let launch = createManagedPlaywrightLauncher({
    withManagedLock: operation => operation(),
    getStatus: () => ({ available: true, version: 'managed-1' }),
    leases: {
      reserve: async () => { throw new Error('browser lease capacity is full'); },
      track: () => assert.fail('a refused launch cannot be tracked'),
    },
  });
  await assert.rejects(
    launch('file:///missing-playwright.mjs', { version: 'managed-1' }, {}, {}),
    /capacity is full/,
  );
});
test('cancellation during launch closes a late browser without retrying', async () => {
  let folder = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-launch-late-'));
  let marker = path.join(folder, 'closed');
  let source = `
    import fs from 'node:fs';
    let resolveLaunch;
    let listener;
    let browser = {
      once(event, callback) { if (event === 'disconnected') listener = callback; },
      async close() { fs.writeFileSync(${JSON.stringify(marker)}, 'closed'); listener?.(); },
    };
    export const chromium = {
      launch: () => new Promise(resolve => { setTimeout(() => resolve(browser), 20); }),
    };
  `;
  let fixture = createFixture(source);
  let abort = new AbortController();
  try {
    let ready = fixture.launch(
      fixture.entry,
      { available: true, version: 'managed-1' },
      {},
      {},
      { signal: abort.signal },
    );
    await new Promise(resolve => setImmediate(resolve));
    abort.abort(new DOMException('caller cancelled', 'AbortError'));
    await assert.rejects(ready, /caller cancelled/);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(fs.readFileSync(marker, 'utf8'), 'closed');
    await fixture.lifecycle();
  } finally {
    fixture.cleanup();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

function createOwnedLeases(folder, onRelease) {
  return createManagedPlaywrightLeases({
    installRoot: folder,
    tryFileLock,
    operations: { host: 'test', read: () => ({ operations: {} }) },
    readTable: () => ({ rows: new Map() }),
    admit: async () => ({ lease: { leaseId: 'owned', holder: {} } }),
    run: async ({ run, abort }) => {
      try {
        await run(abort);
      } finally {
        onRelease();
      }
      return { stop: null };
    },
  });
}

test('queued cancellation reports a failed owned release during concurrent shutdown', async () => {
  let folder = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-queued-release-'));
  let requestStarted;
  let started = new Promise(resolve => { requestStarted = resolve; });
  let unblock;
  let gate = new Promise(resolve => { unblock = resolve; });
  let failure = new Error('queued release failed');
  let peer = { leaseId: 'peer', state: 'running', vector: { exclusive: [] } };
  let releases = [];
  let holder;
  let leases = createManagedPlaywrightLeases({
    installRoot: folder,
    tryFileLock,
    readTable: () => ({
      rows: new Map([[process.pid, { pid: process.pid, startedAt: 1, name: 'node' }]]),
    }),
    operations: {
      host: 'test',
      read: () => ({ operations: { peer } }),
      policy: () => resolveHostResourcesPolicy(),
      request: async request => {
        holder = request.holder;
        requestStarted();
        await gate;
        return { lease: { leaseId: 'queued', state: 'waiting' } };
      },
      release: async (...args) => { releases.push(args); throw failure; },
    },
    admit: admitInline,
  });
  try {
    let reservation = leases.reserve();
    let rejected = assert.rejects(reservation, error => error === failure);
    await started;
    let shutdown = leases.closeAll();
    let concurrent = leases.closeAll();
    unblock();
    await rejected;
    assert.deepEqual(await shutdown, [failure]);
    assert.deepEqual(await concurrent, [failure]);
    assert.equal(releases.length, 1);
    assert.equal(releases[0][0], 'queued');
    assert.equal(releases[0][2], holder);
    assert.equal(peer.state, 'running');
  } finally {
    unblock();
    await leases.closeAll();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
test('a host release failure reaches session cleanup and concurrent shutdown once', async () => {
  let folder = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-release-failure-'));
  let entry = path.join(folder, 'playwright.mjs');
  fs.writeFileSync(entry, `
    import { EventEmitter } from 'node:events';
    export const chromium = {
      launch: async () => {
        let browser = new EventEmitter();
        browser.close = async () => browser.emit('disconnected');
        return browser;
      },
    };
  `);
  let releaseStarted;
  let started = new Promise(resolve => { releaseStarted = resolve; });
  let unblock;
  let gate = new Promise(resolve => { unblock = resolve; });
  let failure = new Error('host release failed');
  let releases = [];
  let holder = {
    token: 'owned-holder',
  };
  let leases = createManagedPlaywrightLeases({
    installRoot: folder,
    tryFileLock,
    operations: {
      host: 'test',
      read: () => ({
        operations: {},
      }),
      policy: () => ({
        heartbeatMs: 1000,
      }),
      markRunning: async () => ({}),
      release: async (...args) => {
        releases.push(args);
        releaseStarted();
        await gate;
        throw failure;
      },
    },
    readTable: () => ({
      rows: new Map(),
    }),
    admit: async () => ({
      lease: {
        leaseId: 'owned',
        holder,
      },
    }),
  });
  let launch = createManagedPlaywrightLauncher({
    withManagedLock: operation => operation(),
    getStatus: () => ({
      available: true,
      version: 'managed-1',
    }),
    leases,
  });
  try {
    let session = await launch(entry, { version: 'managed-1' }, {});
    let closed = assert.rejects(session.closed, error => error === failure);
    let closing = assert.rejects(session.close(), error => error === failure);
    await started;
    let shutdown = launch.closeAll();
    unblock();
    await Promise.all([closed, closing]);
    assert.deepEqual(await shutdown, [failure]);
    assert.deepEqual(await launch.closeAll(), [failure]);
    assert.equal(releases.length, 1);
    assert.equal(releases[0][0], 'owned');
    assert.equal(releases[0][2], holder);
  } finally {
    unblock();
    await launch.closeAll();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
test('shutdown reports a stalled launch without releasing its protection', async () => {
  let folder = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-launch-stalled-'));
  let entry = path.join(folder, 'playwright.mjs');
  fs.writeFileSync(entry, `
    let start;
    export const started = new Promise(resolve => { start = resolve; });
    let finish;
    export const complete = () => {
      let disconnected;
      finish({
        once(event, callback) { disconnected = callback; },
        async close() { disconnected(); },
      });
    };
    export const chromium = {
      launch: () => new Promise(resolve => { finish = resolve; start(); }),
    };
  `);
  let module = await import(pathToFileURL(entry).href);
  let released = 0;
  let leases = createOwnedLeases(folder, () => { released++; });
  let launch = createManagedPlaywrightLauncher({
    withManagedLock: operation => operation(),
    getStatus: () => ({ available: true, version: 'managed-1' }),
    leases,
  });
  try {
    let ready = launch(entry, { version: 'managed-1' }, {});
    let rejected = assert.rejects(ready, /shutting down/);
    await module.started;
    let failures = await launch.closeAll();
    await rejected;
    assert.match(failures[0].message, /shutdown timed out/);
    assert.equal(released, 0);
    assert.equal(leases.isInUse(), true);
    module.complete();
    await launch.closeAll();
    assert.equal(released, 1);
    assert.equal(leases.isInUse(), false);
  } finally {
    await launch.closeAll();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
test('shutdown reports a late close failure while retaining the session until disconnect', async () => {
  let folder = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-launch-failure-'));
  let entry = path.join(folder, 'playwright.mjs');
  fs.writeFileSync(entry, `
    let start;
    export const started = new Promise(resolve => { start = resolve; });
    let finish;
    export const browser = {
      closes: 0,
      once(event, callback) { if (event === 'disconnected') finish = callback; },
      async close() { this.closes++; throw new Error('controlled close failure'); },
      disconnect() { finish(); },
    };
    export const chromium = {
      launch: () => new Promise(resolve => {
        start(() => resolve(browser));
      }),
    };
  `);
  let module = await import(pathToFileURL(entry).href);
  let released = 0;
  let leases = createOwnedLeases(folder, () => { released++; });
  let launch = createManagedPlaywrightLauncher({
    withManagedLock: operation => operation(),
    getStatus: () => ({ available: true, version: 'managed-1' }),
    leases,
  });
  try {
    let ready = launch(entry, { version: 'managed-1' }, {});
    let rejected = assert.rejects(ready, /shutting down/);
    let completeLaunch = await module.started;
    let shutdown = launch.closeAll();
    completeLaunch();
    await rejected;
    let finished = false;
    shutdown.then(() => { finished = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false);
    assert.equal(module.browser.closes, 1);
    assert.equal(released, 0);
    assert.equal(fs.readdirSync(folder).filter(name => name.startsWith('browser-')).length, 1);
    module.browser.disconnect();
    assert.match((await shutdown)[0].message, /controlled close failure/);
    await leases.closeAll();
    assert.equal(released, 1);
    assert.equal(module.browser.closes, 1);
    assert.equal(leases.isInUse(), false);
  } finally {
    module.browser.disconnect();
    await leases.closeAll();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
test('isolated regression handoff rejects an arbitrary installation root', () => {
  let previous = process.env.PORTAL_BROWSER_GATE_HANDOFF;
  let root = fs.mkdtempSync(path.join(os.tmpdir(), 'unauthorized-browser-gate-'));
  let installRoot = path.join(root, 'managed-tools', 'playwright');
  let ledgerDir = path.join(root, 'agent-pool-ledger');
  fs.mkdirSync(installRoot, { recursive: true });
  fs.mkdirSync(ledgerDir);
  fs.writeFileSync(path.join(ledgerDir, 'slots.json'), JSON.stringify({ operations: {} }));
  let pin = `browser-${process.pid}-00000000-0000-0000-0000-000000000000.lock`;
  fs.writeFileSync(path.join(installRoot, pin), JSON.stringify({ pid: process.pid, host: os.hostname() }));
  process.env.PORTAL_BROWSER_GATE_HANDOFF = JSON.stringify({
    installRoot,
    ledgerDir,
    gate: { pid: process.pid },
    pin,
    leaseId: 'parent',
  });
  try {
    assert.throws(readBrowserGateHandoff, /canonical account installation/);
    assert.equal(matchesBrowserGateLocation(installRoot, ledgerDir, root), true);
    assert.equal(matchesBrowserGateLocation(installRoot, ledgerDir, path.join(root, 'other')), false);
  } finally {
    if (previous === undefined) delete process.env.PORTAL_BROWSER_GATE_HANDOFF;
    else process.env.PORTAL_BROWSER_GATE_HANDOFF = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
