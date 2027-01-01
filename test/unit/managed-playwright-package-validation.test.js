import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { validatePlaywrightInstallation } from '../../src/node/browser/playwright-provisioner.js';
import {
  fakeChromiumExecutable,
  fakeDownload,
  fakeProvisioner,
} from './support/managed-playwright-fixtures.js';

// A launch asks the host for a slot, so the memory of the computer would decide how long these tests wait. The module
// binds the source of the host signals when it loads.
const IDLE_HOST = {
  cpuCount: 14,
  load1m: 0,
  totalMb: 24576,
  availableMb: 20000,
  pressureLevel: 1,
  swapTotalMb: 7168,
  swapUsedMb: 100,
  gpuUtilizationPct: 0,
  diskFreeMb: 100_000,
};
let { AGENT_POOL_INJECTED_SIGNALS: hostSignals } = process.env;
process.env.AGENT_POOL_INJECTED_SIGNALS = JSON.stringify(IDLE_HOST);
const {
  enableManagedPlaywright,
  managedPlaywrightPaths,
  managedPlaywrightStatus,
  provisionManagedPlaywright,
  resolveManagedPlaywright,
} = await import('../../src/node/browser/managed-playwright.js');
if (hostSignals === undefined) delete process.env.AGENT_POOL_INJECTED_SIGNALS;
else process.env.AGENT_POOL_INJECTED_SIGNALS = hostSignals;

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

function writeShadowPackage(directory, marker) {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({
    name: 'playwright-core',
    version: '1.66.1',
    exports: {
      '.': {
        import: './index.mjs',
        require: './index.js',
        default: './index.js',
      },
    },
  }));
  fs.writeFileSync(path.join(directory, 'index.mjs'),
    `await import('node:fs').then(fs => fs.writeFileSync(${JSON.stringify(marker)}, 'executed'));`);
  fs.writeFileSync(path.join(directory, 'index.js'), 'module.exports = {};');
}

test('managed package shadowing is rejected from a healthy baseline and clean retry recovers', async () => {
  let paths = managedPlaywrightPaths();
  let fixtureRoot = `${paths.installRoot}-shadow-${process.pid}`;
  let marker = path.join(fixtureRoot, 'executed');
  fs.rmSync(paths.installRoot, { recursive: true, force: true });
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
  try {
    fs.mkdirSync(fixtureRoot, { recursive: true });
    for (let packageName of ['playwright', 'playwright-core']) {
      let installed = await provisionManagedPlaywright({
        downloadPackages: fakeDownload,
        spawnProcess: fakeProvisioner(),
      });
      assert.equal(installed.available, true);
      assert.equal(managedPlaywrightStatus().installed, true);
      let workingResolver = resolveManagedPlaywright();
      assert.equal(typeof workingResolver.launch, 'function');
      let opened = await workingResolver.launch({});
      await opened.closed;

      fs.writeFileSync(marker, 'not executed');
      let shadow = path.join(
        paths.activeDir,
        'node_modules',
        packageName,
        'node_modules',
        'playwright-core',
      );
      writeShadowPackage(shadow, marker);
      await assert.rejects(workingResolver.launch({}), /changed before launch/);
      assert.equal(managedPlaywrightStatus().installed, false);
      assert.throws(
        () => resolveManagedPlaywright(),
        /Pinned Playwright package entries.*Retry provisioning/,
      );
      assert.equal(fs.readFileSync(marker, 'utf8'), 'not executed');

      let recovered = await provisionManagedPlaywright({
        downloadPackages: fakeDownload,
        spawnProcess: fakeProvisioner(),
      });
      assert.equal(recovered.available, true);
      assert.equal(managedPlaywrightStatus().installed, true);
      let recoveredResolver = resolveManagedPlaywright();
      assert.equal(typeof recoveredResolver.launch, 'function');
      let reopened = await recoveredResolver.launch({});
      await reopened.closed;
      assert.equal(fs.readFileSync(marker, 'utf8'), 'not executed');
    }
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('mixed-case module directories follow the filesystem lookup behavior', async () => {
  let paths = managedPlaywrightPaths();
  let marker = path.join(paths.installRoot, `case-shadow-${process.pid}.marker`);
  fs.rmSync(paths.installRoot, { recursive: true, force: true });
  try {
    await provisionManagedPlaywright({
      downloadPackages: fakeDownload,
      spawnProcess: fakeProvisioner(),
    });
    let playwrightRoot = path.join(paths.activeDir, 'node_modules', 'playwright');
    assert.equal(managedPlaywrightStatus().installed, true);
    assert.equal(typeof resolveManagedPlaywright().launch, 'function');
    let shadow = path.join(playwrightRoot, 'Node_Modules', 'playwright-core');
    writeShadowPackage(shadow, marker);
    let effectiveLookup = fs.existsSync(path.join(
      playwrightRoot,
      'node_modules',
      'playwright-core',
    ));
    assert.equal(managedPlaywrightStatus().installed, !effectiveLookup);
    if (effectiveLookup) {
      assert.throws(() => resolveManagedPlaywright(), /Pinned Playwright package entries/);
    } else {
      let resolver = resolveManagedPlaywright();
      assert.equal(typeof resolver.launch, 'function');
      await resolver.launch({});
    }
    assert.equal(fs.existsSync(marker), false);
    let recovered = await provisionManagedPlaywright({
      downloadPackages: fakeDownload,
      spawnProcess: fakeProvisioner(),
    });
    assert.equal(recovered.available, true);
    assert.equal(managedPlaywrightStatus().installed, true);
    assert.equal(typeof resolveManagedPlaywright().launch, 'function');
  } finally {
    fs.rmSync(paths.installRoot, { recursive: true, force: true });
    fs.rmSync(marker, { force: true });
  }
});
