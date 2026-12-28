import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import {
  downloadAndInstall,
  platformSupport,
} from '../../src/node/browser/playwright-provisioner.js';
import {
  fakeChromiumExecutable,
  fakeDownload,
  fakeProvisioner,
} from './support/managed-playwright-fixtures.js';

globalThis.__MANAGED_PLAYWRIGHT_TEST_PROCESS_TABLE__ = () => ({
  rows: new Map([
    [
      process.pid,
      {
        pid: process.pid,
        ppid: 1,
        pgid: process.pid,
        startedAt: Date.now() - 1000,
        name: 'node',
      },
    ],
  ]),
  readAt: Date.now(),
});

globalThis.__MANAGED_PLAYWRIGHT_TEST_HOST_SIGNALS__ = () => {
  let unknown = {
    known: false,
    value: null,
    unit: null,
    source: null,
    reason: 'fixture',
  };
  let ok = (value, unit) => ({
    known: true,
    value,
    unit,
    source: 'fixture',
    reason: null,
  });
  return {
    sampledAt: Date.now(),
    platform: process.platform,
    cpu: {
      count: 32,
      load1m: ok(0, 'cores'),
      loadRatio1m: ok(0, 'ratio'),
    },
    memory: {
      totalMb: ok(65536, 'MB'),
      availableMb: ok(65536, 'MB'),
      pressureLevel: ok(1, 'level'),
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
      freeMb: ok(65536, 'MB'),
      totalMb: unknown,
    },
    missing: [],
  };
};

const ISOLATED_MODULE_SUFFIX = '?managed-playwright-test=1';
const ISOLATED_MODULE_PATHS = [
  '/packages/agent-pool-mcp/src/operations/host-signals.js',
  '/packages/agent-pool-mcp/src/operations/process-identity.js',
];

registerHooks({
  resolve(specifier, context, nextResolve) {
    let resolved = nextResolve(specifier, context);
    if (ISOLATED_MODULE_PATHS.some(suffix => resolved.url.endsWith(suffix))) {
      return {
        ...resolved,
        url: `${resolved.url}${ISOLATED_MODULE_SUFFIX}`,
      };
    }
    return resolved;
  },
  load(url, context, nextLoad) {
    if (!url.endsWith(ISOLATED_MODULE_SUFFIX)) return nextLoad(url, context);
    let baseUrl = url.slice(0, -ISOLATED_MODULE_SUFFIX.length);
    let loaded = nextLoad(baseUrl, context);
    if (baseUrl.endsWith('/packages/agent-pool-mcp/src/operations/host-signals.js')) {
      let text = Buffer.from(loaded.source).toString('utf8')
        .replace('export function hostSignalReader(', 'function _origHostSignalReader(');
      return {
        ...loaded,
        source: `${text}\nexport function hostSignalReader() { return () => globalThis.__MANAGED_PLAYWRIGHT_TEST_HOST_SIGNALS__(); }\n`,
      };
    }
    if (baseUrl.endsWith('/packages/agent-pool-mcp/src/operations/process-identity.js')) {
      let text = Buffer.from(loaded.source).toString('utf8')
        .replace('export function readProcessTable(', 'function _origReadProcessTable(');
      return {
        ...loaded,
        source: `${text}\nexport function readProcessTable() { return globalThis.__MANAGED_PLAYWRIGHT_TEST_PROCESS_TABLE__(); }\n`,
      };
    }
    return loaded;
  },
});

let {
  managedPlaywrightPaths,
  managedPlaywrightHealth,
  managedPlaywrightInUse,
  managedPlaywrightStatus,
  enableManagedPlaywright,
  provisionManagedPlaywright,
  removeManagedPlaywright,
  resolveManagedPlaywright,
} = await import('../../src/node/browser/managed-playwright.js');

test('provisioning rejects Node versions outside the pinned Playwright support range', () => {
  assert.equal(platformSupport('darwin', 'arm64', '24.0.0', 'macOS', '20.20.0').supported, false);
  assert.equal(platformSupport('darwin', 'arm64', '24.0.0', 'macOS', '26.10.0').supported, true);
});

test('provisioning resolves the executable probe from paths with spaces and apostrophes', async () => {
  let installRoot = path.join(managedPlaywrightPaths().installRoot, `probe-${process.pid}`);
  let pathNames = [
    'ordinary',
    'folder with spaces',
    "O'Neil folder",
  ];
  try {
    for (let pathName of pathNames) {
      let stage = path.join(installRoot, pathName);
      let browserRoot = path.join(stage, 'browsers');
      let executable = fakeChromiumExecutable(browserRoot);
      fs.mkdirSync(path.dirname(executable), { recursive: true });
      fs.writeFileSync(executable, 'browser', { mode: 0o700 });
      let environment = {
        ...process.env,
        PLAYWRIGHT_BROWSERS_PATH: browserRoot,
      };
      let downloadPackages = async (_name, destination) => {
        await fakeDownload(path.basename(destination), destination);
        if (destination.endsWith(`${path.sep}playwright`)) {
          fs.writeFileSync(path.join(destination, 'index.mjs'),
            `export const chromium = { executablePath: () => ${JSON.stringify(executable)} };`);
        }
      };
      let spawnProcess = async (command, args, options) => {
        if (args[0]?.endsWith('cli.js')) {
          return {
            stdout: '',
            stderr: '',
          };
        }
        let result = spawnSync(command, args, {
          cwd: options.cwd,
          env: options.env,
          encoding: 'utf8',
        });
        if (result.status !== 0) throw new Error(result.stderr || 'Probe failed. Retry provisioning.');
        return {
          stdout: result.stdout,
          stderr: result.stderr,
        };
      };
      let relativeExecutable = await downloadAndInstall(
        stage,
        environment,
        process.execPath,
        spawnProcess,
        downloadPackages,
        undefined,
        undefined,
        installRoot,
      );
      assert.equal(path.resolve(stage, relativeExecutable), executable);
    }
  } finally {
    fs.rmSync(installRoot, { recursive: true, force: true });
  }
});

test('failed fresh provisioning never reports a usable installation and retry succeeds', async () => {
  let paths = managedPlaywrightPaths();
  fs.rmSync(paths.installRoot, {
    recursive: true,
    force: true,
  });
  await assert.rejects(provisionManagedPlaywright({
    downloadPackages: fakeDownload,
    spawnProcess: fakeProvisioner({ failAt: 'browser' }),
  }), /browser archive unavailable/);
  assert.equal(managedPlaywrightStatus().available, false);
  assert.equal(fs.existsSync(paths.activeDir), false);

  let status = await provisionManagedPlaywright({
    downloadPackages: fakeDownload,
    spawnProcess: fakeProvisioner(),
  });
  assert.equal(status.available, true);
  assert.equal(status.version, '1.66.1');
  assert.equal(status.browserRevision, '1260');
  assert.equal(Object.hasOwn(managedPlaywrightHealth(), 'browserExecutable'), false);
  assert.equal(resolveManagedPlaywright().launchInputs.chromiumSandbox, true);
  assert.equal((await enableManagedPlaywright(false)).available, false);
  assert.equal((await enableManagedPlaywright(true)).available, true);
  fs.rmSync(path.join(paths.activeDir, 'browsers', 'chromium-1260'), {
    recursive: true,
    force: true,
  });
  assert.equal(managedPlaywrightStatus().installed, true);
  assert.equal(managedPlaywrightHealth().healthy, false);
  await assert.rejects(enableManagedPlaywright(true), /incomplete.*Retry provisioning/);
  assert.equal((await provisionManagedPlaywright({
    downloadPackages: fakeDownload,
    spawnProcess: fakeProvisioner(),
  })).available, true);
  let executable = managedPlaywrightStatus().browserExecutable;
  fs.chmodSync(executable, 0o600);
  assert.equal(managedPlaywrightStatus().healthy, false);
  assert.match(managedPlaywrightHealth().reason, /incomplete.*Retry provisioning/);
  fs.chmodSync(executable, 0o700);
  let entry = path.join(paths.activeDir, 'node_modules', 'playwright', 'index.mjs');
  fs.renameSync(entry, `${entry}.missing`);
  assert.equal(managedPlaywrightStatus().healthy, false);
  assert.match(
    managedPlaywrightHealth().reason,
    /Pinned Playwright package entries.*Retry provisioning/,
  );
  assert.throws(
    () => resolveManagedPlaywright(),
    /Pinned Playwright package entries.*Retry provisioning/,
  );
  fs.renameSync(`${entry}.missing`, entry);
  for (let options of [
    {
      '': '--no-sandbox',
      args: ['--no-sandbox'],
    },
    {
      args: ['--no-sandbox'],
    },
    {
      args: ['--user-data-dir=/tmp/profile'],
    },
    {
      channel: 'chrome',
    },
    {
      executablePath: '/tmp/chrome',
    },
    {
      env: {
        HOME: '/tmp/profile',
      },
    },
    {
      chromiumSandbox: false,
    },
  ]) {
    await assert.rejects(resolveManagedPlaywright().launch(options), /does not accept/);
  }
  for (let key of ['constructor', 'toString', '__proto__']) {
    let options = Object.fromEntries([[key, 'unsafe']]);
    await assert.rejects(resolveManagedPlaywright().launch(options), /does not accept/);
  }
  for (let invalidTimeout of [
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ]) {
    await assert.rejects(
      resolveManagedPlaywright().launch({
        timeout: invalidTimeout,
      }),
      /must be a non-negative number/,
    );
  }
  assert.equal(managedPlaywrightInUse(), false);
  let browser = await resolveManagedPlaywright().launch({
    headless: false,
    timeout: 0,
  });
  assert.deepEqual(Object.keys(browser.options).sort(), [
    'chromiumSandbox',
    'executablePath',
    'headless',
    'timeout',
  ]);
  assert.equal(browser.options.headless, false);
  assert.equal(browser.options.timeout, 0);
  assert.equal(browser.options.chromiumSandbox, true);
  assert.equal(browser.options.executablePath, managedPlaywrightStatus().browserExecutable);
  await browser.closed;
  assert.equal(managedPlaywrightInUse(), false);
});

test('failed update preserves the previous healthy installation and allows retry', async () => {
  let paths = managedPlaywrightPaths();
  fs.rmSync(paths.installRoot, {
    recursive: true,
    force: true,
  });
  await provisionManagedPlaywright({
    downloadPackages: fakeDownload,
    spawnProcess: fakeProvisioner({ marker: 'previous-browser' }),
  });
  fs.renameSync(paths.activeDir, path.join(paths.installRoot, 'previous-42-1000'));
  fs.mkdirSync(path.join(paths.installRoot, 'stage-42-1001'), { recursive: true });
  await assert.rejects(provisionManagedPlaywright({
    downloadPackages: fakeDownload,
    spawnProcess: fakeProvisioner({
      marker: 'incomplete-browser',
      failAt: 'browser',
    }),
  }), /browser archive unavailable/);
  assert.equal(managedPlaywrightStatus().available, true);
  assert.equal(fs.readFileSync(fakeChromiumExecutable(path.join(paths.activeDir, 'browsers')), 'utf8'),
    'previous-browser');
  await provisionManagedPlaywright({
    downloadPackages: fakeDownload,
    spawnProcess: fakeProvisioner({ marker: 'retried-browser' }),
  });
  assert.equal(fs.readFileSync(fakeChromiumExecutable(path.join(paths.activeDir, 'browsers')), 'utf8'),
    'retried-browser');
});

test('provisioning failures redact managed storage paths and explain recovery', async () => {
  let paths = managedPlaywrightPaths();
  fs.rmSync(paths.installRoot, {
    recursive: true,
    force: true,
  });
  await provisionManagedPlaywright({
    downloadPackages: fakeDownload,
    spawnProcess: fakeProvisioner({ marker: 'owned-fixture' }),
  });
  await assert.rejects(provisionManagedPlaywright({
    downloadPackages: async () => {
      throw new Error(`Controlled failure at ${paths.installRoot}`);
    },
  }), error => {
    assert.equal(error.message.includes(paths.installRoot), false);
    assert.match(error.message, /previous verified package and browser pair remains available/);
    assert.match(error.message, /Retry after resolving the reported cause/);
    return true;
  });
  assert.equal(managedPlaywrightStatus().available, true);
});

test('explicit disable survives recovery from a corrupt replacement after backup cleanup fails', async () => {
  let paths = managedPlaywrightPaths();
  fs.rmSync(paths.installRoot, {
    recursive: true,
    force: true,
  });
  await provisionManagedPlaywright({
    downloadPackages: fakeDownload,
    spawnProcess: fakeProvisioner({ marker: 'previous-browser' }),
  });
  let result = await provisionManagedPlaywright({
    downloadPackages: fakeDownload,
    spawnProcess: fakeProvisioner({ marker: 'replacement-browser' }),
    removeBackup(backup) {
      throw new Error(`Controlled cleanup failure at ${backup}`);
    },
  });
  assert.equal(result.available, true);
  assert.equal(managedPlaywrightStatus().browserExecutable,
    fakeChromiumExecutable(path.join(paths.activeDir, 'browsers')));
  assert.equal(fs.readFileSync(managedPlaywrightStatus().browserExecutable, 'utf8'), 'replacement-browser');
  assert.match(result.warning, /new managed Playwright pair is active and validated/);
  assert.equal(result.warning.includes(paths.installRoot), false);
  assert.equal(fs.readdirSync(paths.installRoot).some(name => name.startsWith('previous-')), true);
  assert.match(managedPlaywrightHealth().warning, /previous managed Playwright backup is retained/);
  let browser = await resolveManagedPlaywright().launch();
  assert.equal(browser.options.chromiumSandbox, true);
  await browser.closed;
  assert.equal((await enableManagedPlaywright(false)).available, false);
  fs.rmSync(path.join(paths.activeDir, 'browsers'), {
    recursive: true,
    force: true,
  });
  fs.writeFileSync(path.join(paths.installRoot, 'managed-settings-999-01234567-abcd.tmp'), '{"enabled":true}\n');
  let restart = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    "let { removeManagedPlaywright, managedPlaywrightHealth, resolveManagedPlaywright } = await import('./src/node/browser/managed-playwright.js'); try { await removeManagedPlaywright({ isInUse: () => true }); } catch (error) { if (!/in use/.test(error.message)) throw error; } let health = managedPlaywrightHealth(); if (!health.healthy || health.enabled || health.available) throw new Error('Recovery did not preserve the disabled state.'); try { resolveManagedPlaywright(); throw new Error('Disabled browser unexpectedly resolved.'); } catch (error) { if (!/disabled/.test(error.message)) throw error; }",
  ], {
    cwd: process.cwd(),
    env: process.env,
    encoding: 'utf8',
  });
  assert.equal(restart.status, 0, restart.stderr);
  assert.equal(fs.existsSync(path.join(paths.installRoot, 'managed-settings-999-01234567-abcd.tmp')), false);
  let recovered = managedPlaywrightStatus();
  assert.equal(recovered.healthy, true);
  assert.equal(recovered.enabled, false);
  assert.equal(recovered.available, false);
  assert.throws(() => resolveManagedPlaywright(), /disabled/);
  assert.equal((await enableManagedPlaywright(true)).available, true);
  await provisionManagedPlaywright({
    downloadPackages: fakeDownload,
    spawnProcess: fakeProvisioner({ marker: 'removal-replacement' }),
    removeBackup() {
      throw new Error('Persistent backup cleanup failure.');
    },
  });
  let removed = await removeManagedPlaywright({
    removePath(target, options) {
      if (target.includes('previous-')) {
        throw new Error('Persistent cleanup failure. Retry removal after managed storage is writable.');
      }
      fs.rmSync(target, options);
    },
  });
  assert.equal(removed.installed, false);
  assert.equal(removed.warning.includes(paths.installRoot), false);
  assert.match(removed.warning, /Managed Playwright was removed/);
  assert.match(removed.warning, /Persistent cleanup failure/);
  assert.equal(fs.existsSync(paths.activeDir), false);
  await assert.rejects(enableManagedPlaywright(false), /not installed/);
  await assert.rejects(enableManagedPlaywright(true), /not installed/);
  assert.equal(managedPlaywrightStatus().installed, false);
  assert.equal(fs.readdirSync(paths.installRoot).some(name => name.startsWith('previous-')), false);
});
