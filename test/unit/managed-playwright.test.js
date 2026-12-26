import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  managedPlaywrightPaths,
  managedPlaywrightHealth,
  managedPlaywrightStatus,
  managedPlaywrightInUse,
  enableManagedPlaywright,
  provisionManagedPlaywright,
  removeManagedPlaywright,
  resolveManagedPlaywright,
} from '../../src/node/browser/managed-playwright.js';
import {
  downloadAndInstall,
  platformSupport,
  validatePlaywrightInstallation,
} from '../../src/node/browser/playwright-provisioner.js';
import { writeManagedEnablement } from '../../src/node/browser/managed-playwright-recovery.js';
import { managedPlaywrightCardState } from '../../web/panels/Marketplace/managedPlaywrightPresentation.js';

import {
  fakeChromiumExecutable,
  fakeDownload,
  fakeProvisioner,
  startLease,
} from './support/managed-playwright-fixtures.js';

test('provisioning rejects Node versions outside the pinned Playwright support range', () => {
  assert.equal(platformSupport('darwin', 'arm64', '24.0.0', 'macOS', '20.20.0').supported, false);
  assert.equal(platformSupport('darwin', 'arm64', '24.0.0', 'macOS', '26.10.0').supported, true);
});

test('installation validation accepts only pinned Chromium layouts for supported platforms', async () => {
  let installRoot = path.join(managedPlaywrightPaths().installRoot, `layouts-${process.pid}`);
  let layouts = [
    ['linux', 'x64'],
    ['linux', 'arm64'],
    ['darwin', 'x64'],
    ['darwin', 'arm64'],
    ['win32', 'x64'],
  ];
  try {
    for (let [platform, architecture] of layouts) {
      let root = path.join(installRoot, `${platform}-${architecture}`);
      await fakeDownload('playwright', path.join(root, 'node_modules', 'playwright'));
      await fakeDownload('playwright-core', path.join(root, 'node_modules', 'playwright-core'));
      let executable = fakeChromiumExecutable(
        path.join(root, 'browsers'),
        platform,
        architecture,
      );
      fs.mkdirSync(path.dirname(executable), { recursive: true });
      fs.writeFileSync(executable, 'browser', {
        mode: 0o700,
      });
      let relativeExecutable = path.relative(root, executable);
      let manifest = {
        version: '1.66.1',
        browserRevision: '1260',
        browserExecutable: relativeExecutable,
      };
      let valid = validatePlaywrightInstallation(
        root,
        manifest,
        platform,
        architecture,
        installRoot,
      );
      assert.equal(valid.packageReady, true);
      assert.equal(valid.browserExecutable, executable);
      assert.equal(validatePlaywrightInstallation(root, {
        ...manifest,
        browserRevision: '1261',
      }, platform, architecture, installRoot).packageReady, false);
      assert.equal(validatePlaywrightInstallation(root, {
        ...manifest,
        browserExecutable: path.join('browsers', 'chromium-1261', 'chrome'),
      }, platform, architecture, installRoot).browserExecutable, null);

      let outside = path.join(installRoot, `outside-${platform}-${architecture}`);
      fs.writeFileSync(outside, 'outside', {
        mode: 0o700,
      });
      fs.rmSync(executable);
      fs.symlinkSync(outside, executable);
      assert.equal(validatePlaywrightInstallation(root, manifest, platform, architecture, installRoot)
        .browserExecutable, null);

      let outsideDirectory = path.join(installRoot, `linked-${platform}-${architecture}`);
      fs.rmSync(path.dirname(executable), { recursive: true, force: true });
      fs.mkdirSync(outsideDirectory, { recursive: true });
      fs.writeFileSync(path.join(outsideDirectory, path.basename(executable)), 'outside', {
        mode: 0o700,
      });
      fs.symlinkSync(outsideDirectory, path.dirname(executable), 'dir');
      assert.equal(validatePlaywrightInstallation(root, manifest, platform, architecture, installRoot)
        .browserExecutable, null);
    }
  } finally {
    fs.rmSync(installRoot, { recursive: true, force: true });
  }
});

test('invalid package entries block use and a clean retry replaces the damaged install', async () => {
  let paths = managedPlaywrightPaths();
  let externalRoot = `${paths.installRoot}-external-${process.pid}`;
  let marker = path.join(externalRoot, 'executed');
  fs.rmSync(paths.installRoot, {
    recursive: true,
    force: true,
  });
  fs.rmSync(externalRoot, {
    recursive: true,
    force: true,
  });
  try {
    await provisionManagedPlaywright({
      downloadPackages: fakeDownload,
      spawnProcess: fakeProvisioner(),
    });
    let coreEntry = path.join(paths.activeDir, 'node_modules', 'playwright-core', 'index.mjs');
    fs.rmSync(coreEntry);
    assert.equal(managedPlaywrightStatus().installed, false);
    await assert.rejects(enableManagedPlaywright(true), /not installed.*Provision it/);
    assert.throws(
      () => resolveManagedPlaywright(),
      /Pinned Playwright package entries.*Retry provisioning/,
    );

    fs.mkdirSync(externalRoot, {
      recursive: true,
    });
    fs.writeFileSync(marker, 'not executed');
    fs.writeFileSync(path.join(externalRoot, 'index.mjs'),
      `await import('node:fs').then(fs => fs.writeFileSync(${JSON.stringify(marker)}, 'executed'));`);
    fs.symlinkSync(path.join(externalRoot, 'index.mjs'), coreEntry);
    assert.equal(managedPlaywrightStatus().installed, false);
    assert.throws(
      () => resolveManagedPlaywright(),
      /Pinned Playwright package entries.*Retry provisioning/,
    );
    assert.equal(fs.readFileSync(marker, 'utf8'), 'not executed');

    let recovered = await provisionManagedPlaywright({
      downloadPackages: fakeDownload,
      spawnProcess: fakeProvisioner({ marker: 'recovered' }),
    });
    assert.equal(recovered.available, true);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'not executed');
  } finally {
    fs.rmSync(externalRoot, {
      recursive: true,
      force: true,
    });
  }
});

test('package directory links outside managed storage do not establish readiness', async () => {
  let paths = managedPlaywrightPaths();
  let externalRoot = `${paths.installRoot}-package-${process.pid}`;
  fs.rmSync(paths.installRoot, {
    recursive: true,
    force: true,
  });
  fs.rmSync(externalRoot, {
    recursive: true,
    force: true,
  });
  try {
    await provisionManagedPlaywright({
      downloadPackages: fakeDownload,
      spawnProcess: fakeProvisioner(),
    });
    let coreRoot = path.join(paths.activeDir, 'node_modules', 'playwright-core');
    fs.renameSync(coreRoot, externalRoot);
    fs.symlinkSync(externalRoot, coreRoot, 'dir');
    assert.equal(managedPlaywrightStatus().installed, false);
    assert.throws(
      () => resolveManagedPlaywright(),
      /Pinned Playwright package entries.*Retry provisioning/,
    );
    fs.unlinkSync(coreRoot);
    fs.renameSync(externalRoot, coreRoot);
  } finally {
    fs.rmSync(externalRoot, {
      recursive: true,
      force: true,
    });
  }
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
