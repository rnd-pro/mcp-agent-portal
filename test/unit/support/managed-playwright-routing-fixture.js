import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  admitInline,
  runUnderLease,
} from '../../../packages/agent-pool-mcp/src/capabilities/admission.js';
import {
  missing,
  present,
} from '../../../packages/agent-pool-mcp/src/operations/host-signals.js';
import { OperationLedger } from '../../../packages/agent-pool-mcp/src/operations/operation-ledger.js';
import { resolveHostResourcesPolicy } from '../../../packages/agent-pool-mcp/src/operations/profiles.js';
import { SlotLedger } from '../../../packages/agent-pool-mcp/src/runner/slot-ledger.js';
import { createManagedPlaywrightLauncher } from '../../../src/node/browser/managed-playwright-launch.js';
import { createManagedPlaywrightLeases } from '../../../src/node/browser/managed-playwright-leases.js';
import { tryFileLock } from '../../../src/node/ops/file-lock.js';
import { createManagedPlaywrightMcp } from '../../../src/node/server/managed-playwright-mcp.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const CHROME_SUPPORT = path.join(ROOT, 'test', 'browser', 'support', 'chrome.js');
const MANAGED_PW = path.join(ROOT, 'src', 'node', 'browser', 'managed-playwright.js');
const FIXTURES = path.join(ROOT, 'test', 'unit', 'support', 'managed-playwright-fixtures.js');

export const TEST_GATE_SCRIPT = path.join(ROOT, 'scripts', 'test-gate.js');

export function createRealOperations(ledgerDir) {
  let row = {
    pid: process.pid,
    ppid: 1,
    pgid: process.pid,
    startedAt: Date.now() - 1000,
    name: 'node',
  };
  let readTable = () => ({
    rows: new Map([
      [
        process.pid,
        row,
      ],
    ]),
    readAt: Date.now(),
  });
  let unknown = missing('fixture');
  let signals = {
    sampledAt: Date.now(),
    platform: process.platform,
    cpu: {
      count: 32,
      load1m: present(0, 'cores', 'fixture'),
      loadRatio1m: present(0, 'ratio', 'fixture'),
    },
    memory: {
      totalMb: present(65536, 'MB', 'fixture'),
      availableMb: present(65536, 'MB', 'fixture'),
      pressureLevel: present(1, 'level', 'fixture'),
      compressorMb: unknown,
    },
    swap: {
      totalMb: unknown,
      usedMb: unknown,
      usedRatio: unknown,
      swapOutsPerSec: unknown,
    },
    gpu: {
      utilizationPct: unknown,
    },
    disk: {
      freeMb: present(65536, 'MB', 'fixture'),
      totalMb: unknown,
    },
    missing: [],
  };
  let operations = new OperationLedger({
    ledger: new SlotLedger({ dir: ledgerDir }),
    readTable,
    readSignals: () => signals,
    readPolicy: () => resolveHostResourcesPolicy({
      budgetPercent: 100,
      reserve: {
        cpu: 0,
        ramMb: 0,
        diskMb: 0,
      },
      lightLane: {
        cpu: 0,
        ramMb: 0,
      },
      rampMs: 0,
    }),
  });
  return {
    operations,
    readTable,
  };
}

function sessionFacade(session) {
  return new Proxy(session, {
    get(target, prop, receiver) {
      if (prop === 'launchPersistentContext') return undefined;
      if (prop in target) return Reflect.get(target, prop, receiver);
      let value = target.browser?.[prop];
      return typeof value === 'function' ? value.bind(target.browser) : value;
    },
  });
}

function createFakePlaywrightModule(filePath) {
  fs.writeFileSync(filePath, [
    'let state = globalThis.__AP156_PW_STATE__;',
    'export const chromium = {',
    '  async launch(options) {',
    '    state.launches.push(options);',
    '    if (state.failLaunch) throw new Error(state.failLaunch);',
    '    let listeners = [];',
    '    let currentUrl = "about:blank";',
    '    return {',
    '      once(event, cb) { if (event === "disconnected") listeners.push(cb); },',
    '      async newContext(ctxOptions) {',
    '        state.contexts.push(ctxOptions);',
    '        return {',
    '          async newPage() {',
    '            return {',
    '              async goto(url) {',
    '                if (state.failGoto) throw new Error(state.failGoto);',
    '                currentUrl = url;',
    '              },',
    '              async title() { return "Routing Proof"; },',
    '              url() { return currentUrl; },',
    '              locator: () => ({',
    '                first: () => ({ async textContent() { return "Verified"; } }),',
    '              }),',
    '            };',
    '          },',
    '          async close() { state.closedContexts += 1; },',
    '        };',
    '      },',
    '      async close() {',
    '        state.closedBrowsers += 1;',
    '        for (let cb of listeners.splice(0)) cb();',
    '      },',
    '    };',
    '  },',
    '};',
  ].join('\n'));
}

export function createIntegratedStack() {
  let root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap156-routing-proof-')));
  let installRoot = path.join(root, 'install');
  let ledgerDir = path.join(root, 'ledger');
  fs.mkdirSync(installRoot, { recursive: true });
  fs.mkdirSync(ledgerDir, { recursive: true });
  let entry = path.join(root, 'fake-playwright.mjs');
  createFakePlaywrightModule(entry);
  let state = {
    launches: [],
    contexts: [],
    closedContexts: 0,
    closedBrowsers: 0,
    failLaunch: null,
    failGoto: null,
  };
  globalThis.__AP156_PW_STATE__ = state;
  let heldLocks = new Set();
  let {
    operations,
    readTable,
  } = createRealOperations(ledgerDir);
  let status = {
    available: true,
    installed: true,
    enabled: true,
    healthy: true,
    version: '1.66.1',
    browserRevision: '1260',
    browserExecutable: '/managed/playwright/chromium',
    reason: null,
  };
  let leases = createManagedPlaywrightLeases({
    installRoot,
    operations,
    readTable,
    admit: admitInline,
    run: runUnderLease,
    tryFileLock: lockPath => {
      let release = tryFileLock(lockPath, { staleMs: Number.MAX_SAFE_INTEGER });
      if (!release) return null;
      heldLocks.add(lockPath);
      return () => {
        heldLocks.delete(lockPath);
        release();
      };
    },
  });
  let launchManaged = createManagedPlaywrightLauncher({
    leases,
    withManagedLock: operation => operation(),
    getStatus: () => status,
  });
  let mcp = createManagedPlaywrightMcp({
    getStatus: () => status,
    resolveRuntime: () => ({
      launch: async (options, context) => sessionFacade(await launchManaged(
        entry,
        status,
        {
          executablePath: status.browserExecutable,
          chromiumSandbox: true,
        },
        options,
        context,
      )),
    }),
  });
  let proxy = {
    servers: new Map(),
    managedPlaywrightMcp: mcp,
    async requestFromChild() {
      return { tools: [] };
    },
    getHealthStatus: () => ({}),
  };
  return {
    state,
    status,
    operations,
    heldLocks,
    leases,
    mcp,
    proxy,
    async cleanup() {
      await mcp.closeAll();
      await leases.closeAll();
      delete globalThis.__AP156_PW_STATE__;
      fs.rmSync(root, {
        recursive: true,
        force: true,
      });
    },
  };
}

export function callerContext(role, taskId = 'task-proof') {
  return {
    verifiedSlug: role,
    verifiedTaskId: taskId,
    verifiedScope: { role },
    caller: {
      type: 'agent',
      name: role,
      taskId,
      runId: `run-${taskId}`,
    },
  };
}

export function parsePayload(result) {
  return JSON.parse(result.content[0].text);
}

export function provisionIsolatedPlaywright(stateDir) {
  let script = `
    import { provisionManagedPlaywright } from ${JSON.stringify(pathToFileURL(MANAGED_PW).href)};
    import { fakeDownload, fakeProvisioner } from ${JSON.stringify(pathToFileURL(FIXTURES).href)};
    let status = await provisionManagedPlaywright({
      downloadPackages: fakeDownload,
      spawnProcess: fakeProvisioner(),
    });
    process.stdout.write(JSON.stringify({
      version: status.version,
      browserRevision: status.browserRevision,
      browserExecutable: status.browserExecutable,
    }));
  `;
  let child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      script,
    ],
    {
      env: {
        ...process.env,
        PORTAL_STATE_DIR: stateDir,
      },
      encoding: 'utf8',
      timeout: 8000,
    },
  );
  if (child.status !== 0) {
    throw new Error(`Isolated provision failed: ${child.stderr || child.stdout}`);
  }
  return JSON.parse(child.stdout);
}

export function runRegressionChromeProof(stateDir) {
  let isoHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ap156-chrome-home-')));
  let configPath = path.join(isoHome, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    hostResources: {
      budgetPercent: 100,
      reserve: {
        cpu: 0,
        ramMb: 0,
        diskMb: 0,
      },
      lightLane: {
        cpu: 0,
        ramMb: 0,
      },
      rampMs: 0,
    },
  }));
  let script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { registerHooks } from 'node:module';
    import path from 'node:path';

    globalThis.__AP156_PROCESS_TABLE__ = () => ({
      rows: new Map([[process.pid, { pid: process.pid, ppid: 1, pgid: process.pid, startedAt: Date.now() - 1000, name: 'node' }]]),
      readAt: Date.now(),
    });
    globalThis.__AP156_HOST_SIGNALS__ = () => {
      let unknown = { known: false, value: null, unit: null, source: null, reason: 'fixture' };
      let ok = (value, unit) => ({ known: true, value, unit, source: 'fixture', reason: null });
      return {
        sampledAt: Date.now(),
        platform: process.platform,
        cpu: { count: 32, load1m: ok(0, 'cores'), loadRatio1m: ok(0, 'ratio') },
        memory: { totalMb: ok(65536, 'MB'), availableMb: ok(65536, 'MB'), pressureLevel: ok(1, 'level'), compressorMb: unknown },
        swap: { totalMb: unknown, usedMb: unknown, usedRatio: unknown, swapOutsPerSec: unknown },
        gpu: { utilizationPct: unknown },
        disk: { freeMb: ok(65536, 'MB'), totalMb: unknown },
        missing: [],
      };
    };

    registerHooks({
      load(url, context, nextLoad) {
        let loaded = nextLoad(url, context);
        if (url.endsWith('/packages/agent-pool-mcp/src/operations/host-signals.js')) {
          let text = Buffer.from(loaded.source).toString('utf8')
            .replace('export function hostSignalReader(', 'function _origHostSignalReader(');
          return {
            ...loaded,
            source: text + '\\nexport function hostSignalReader() { return () => globalThis.__AP156_HOST_SIGNALS__(); }\\n',
          };
        }
        if (url.endsWith('/packages/agent-pool-mcp/src/operations/process-identity.js')) {
          let text = Buffer.from(loaded.source).toString('utf8')
            .replace('export function readProcessTable(', 'function _origReadProcessTable(');
          return {
            ...loaded,
            source: text + '\\nexport function readProcessTable() { return globalThis.__AP156_PROCESS_TABLE__(); }\\n',
          };
        }
        return loaded;
      },
    });

    let { findChrome, launchChrome } = await import(${JSON.stringify(pathToFileURL(CHROME_SUPPORT).href)});
    let { managedPlaywrightInUse, provisionManagedPlaywright } = await import(${JSON.stringify(pathToFileURL(MANAGED_PW).href)});
    let { fakeDownload, fakeProvisioner } = await import(${JSON.stringify(pathToFileURL(FIXTURES).href)});

    let state = { launches: [], closes: 0, detached: 0, mode: 'ok' };
    globalThis.__REGRESSION_PW__ = state;
    await provisionManagedPlaywright({
      downloadPackages: async (name, dest) => {
        await fakeDownload(name, dest);
        if (name === 'playwright') {
          fs.writeFileSync(path.join(dest, 'index.mjs'), [
            'let s = globalThis.__REGRESSION_PW__;',
            'export const chromium = {',
            '  async launch(options) {',
            '    s.launches.push(options);',
            '    let disconnected = [];',
            '    return {',
            '      once(event, cb) { if (event === "disconnected") disconnected.push(cb); },',
            '      async newContext() {',
            '        if (s.mode === "init-fail") throw new Error("context init failed");',
            '        if (s.mode === "agg-fail") throw new Error("context init boom");',
            '        return {',
            '          async newPage() { return {}; },',
            '          async newCDPSession() {',
            '            return {',
            '              on() {},',
            '              async send(m) { return m === "Runtime.evaluate" ? { result: { value: 42 } } : {}; },',
            '              async detach() { s.detached += 1; },',
            '            };',
            '          },',
            '        };',
            '      },',
            '      async close() {',
            '        s.closes += 1;',
            '        for (let cb of disconnected.splice(0)) cb();',
            '        if (s.mode === "agg-fail") throw new Error("close boom");',
            '      },',
            '    };',
            '  },',
            '};',
          ].join('\\n'));
        }
      },
      spawnProcess: fakeProvisioner(),
    });

    let chrome = findChrome();
    assert.ok(chrome, 'findChrome must resolve provisioned Chromium');
    await assert.rejects(launchChrome('/usr/bin/chromium'), /provisioned Playwright Chromium executable/);

    let ac = new AbortController();
    ac.abort(new Error('caller aborted'));
    await assert.rejects(launchChrome(chrome, { signal: ac.signal }), /caller aborted|abort/i);
    assert.equal(state.launches.length, 0);
    assert.equal(managedPlaywrightInUse(), false);

    let session = await launchChrome(chrome);
    await session.page.open('http://127.0.0.1:4173/', 1);
    assert.equal(await session.page.evaluate('21 * 2'), 42);
    await session.page.close();
    assert.equal(state.detached, 1);
    await session.close();
    await session.close();
    assert.equal(state.launches.length, 1);
    assert.equal(state.closes, 1);
    assert.equal(managedPlaywrightInUse(), false);

    state.mode = 'init-fail';
    await assert.rejects(launchChrome(chrome), /context init failed/);
    assert.equal(state.launches.length, 2);
    assert.equal(state.closes, 2);
    assert.equal(managedPlaywrightInUse(), false);

    state.mode = 'ok';
    let recovered = await launchChrome(chrome);
    assert.equal(await recovered.page.evaluate('21 * 2'), 42);
    await recovered.close();
    assert.equal(state.launches.length, 3);
    assert.equal(state.closes, 3);
    assert.equal(managedPlaywrightInUse(), false);

    state.mode = 'agg-fail';
    await assert.rejects(
      launchChrome(chrome),
      err => err instanceof AggregateError
        && err.errors.length === 2
        && /context init boom/.test(err.errors[0].message)
        && /close boom/.test(err.errors[1].message),
    );
    assert.equal(state.launches.length, 4);
    assert.equal(state.closes, 4);
    for (let i = 0; i < 50 && managedPlaywrightInUse(); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(managedPlaywrightInUse(), false);
    process.stdout.write('CHROME_PROOF_OK');
  `;
  try {
    return spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        script,
      ],
      {
        env: {
          ...process.env,
          HOME: isoHome,
          PORTAL_STATE_DIR: stateDir,
          PORTAL_CONFIG_PATH: configPath,
          CHROME_PATH: '',
        },
        encoding: 'utf8',
        timeout: 15000,
      },
    );
  } finally {
    fs.rmSync(isoHome, {
      recursive: true,
      force: true,
    });
  }
}
