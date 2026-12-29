import assert from 'node:assert/strict';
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
import { writeManagedEnablement } from '../../src/node/browser/managed-playwright-recovery.js';
import { managedPlaywrightCardState } from '../../web/panels/Marketplace/managedPlaywrightPresentation.js';
import {
  fakeChromiumExecutable,
  fakeDownload,
  fakeProvisioner,
  startLease,
} from './support/managed-playwright-fixtures.js';

test('corrupt enablement fails closed and removal can retry retained cleanup', async () => {
  let paths = managedPlaywrightPaths();
  fs.rmSync(paths.installRoot, { recursive: true, force: true });
  await provisionManagedPlaywright({ downloadPackages: fakeDownload, spawnProcess: fakeProvisioner() });
  await provisionManagedPlaywright({
    downloadPackages: fakeDownload,
    spawnProcess: fakeProvisioner({ marker: 'replacement' }),
    removeBackup() {
      throw new Error('Controlled backup retention.');
    },
  });
  fs.writeFileSync(path.join(paths.installRoot, 'managed-settings.json'), '{');
  let status = managedPlaywrightStatus();
  assert.equal(status.settingsValid, false);
  assert.equal(status.available, false);
  assert.equal(status.healthy, false);
  assert.throws(() => resolveManagedPlaywright(), /settings are invalid/);
  fs.rmSync(path.join(paths.activeDir, 'browsers'), { recursive: true, force: true });
  fs.writeFileSync(path.join(paths.activeDir, 'managed.json'), '{');
  await assert.rejects(removeManagedPlaywright({ isInUse: () => true }), /is in use/);
  assert.equal(managedPlaywrightStatus().installed, false);
  assert.equal(managedPlaywrightStatus().enabled, false);
  assert.equal(managedPlaywrightStatus().available, false);
  assert.equal(fs.readdirSync(paths.installRoot).some(name => name.startsWith('previous-')), true);
  assert.throws(() => resolveManagedPlaywright(), /settings are invalid/);

  let retained = await removeManagedPlaywright({
    removePath(target, options) {
      if (target.includes('previous-')) throw new Error('Controlled retained backup failure.');
      fs.rmSync(target, options);
    },
  });
  assert.equal(retained.installed, false);
  assert.equal(retained.removalPending, true);
  assert.equal(fs.existsSync(path.join(paths.installRoot, 'managed-settings.json')), true);
  let recovered = await removeManagedPlaywright();
  assert.equal(recovered.removalPending, false);
  assert.equal(managedPlaywrightStatus().settingsValid, true);
  assert.equal(managedPlaywrightStatus().installed, false);
});

test('invalid settings recover through enable only when the installed browser is validated', async () => {
  let paths = managedPlaywrightPaths();
  fs.rmSync(paths.installRoot, { recursive: true, force: true });
  try {
    await provisionManagedPlaywright({
      downloadPackages: fakeDownload,
      spawnProcess: fakeProvisioner(),
    });
    fs.writeFileSync(path.join(paths.installRoot, 'managed-settings.json'), '{');
    let status = managedPlaywrightStatus();
    assert.equal(status.settingsValid, false);
    assert.equal(status.installed, true);
    assert.equal(status.browserReady, true);
    assert.throws(() => resolveManagedPlaywright(), /settings are invalid/);

    let repaired = await enableManagedPlaywright(true);
    assert.equal(repaired.settingsValid, true);
    assert.equal(repaired.available, true);
    assert.equal(resolveManagedPlaywright().launchInputs.chromiumSandbox, true);

    fs.writeFileSync(path.join(paths.installRoot, 'managed-settings.json'), '{');
    fs.rmSync(fakeChromiumExecutable(path.join(paths.activeDir, 'browsers')));
    let incomplete = managedPlaywrightStatus();
    assert.equal(incomplete.settingsValid, false);
    assert.equal(incomplete.browserReady, false);
    await assert.rejects(enableManagedPlaywright(true), /Managed Chromium is incomplete/);
    await assert.rejects(provisionManagedPlaywright({
      downloadPackages: fakeDownload,
      spawnProcess: fakeProvisioner(),
    }), /Remove Managed Playwright/);
    assert.equal((await removeManagedPlaywright()).installed, false);
  } finally {
    fs.rmSync(paths.installRoot, { recursive: true, force: true });
  }
});

test('incomplete managed packages stay removable and retryable without becoming launchable', async () => {
  let paths = managedPlaywrightPaths();
  let packageRoot = path.join(paths.activeDir, 'node_modules', 'playwright');
  let packageManifest = path.join(packageRoot, 'package.json');
  let cli = path.join(packageRoot, 'cli.js');
  let settings = path.join(paths.installRoot, 'managed-settings.json');
  fs.rmSync(paths.installRoot, { recursive: true, force: true });
  try {
    await provisionManagedPlaywright({ downloadPackages: fakeDownload, spawnProcess: fakeProvisioner() });
    fs.writeFileSync(packageManifest, JSON.stringify({ version: '1.65.0' }));
    let outdated = managedPlaywrightStatus();
    assert.equal(outdated.installationPresent, true);
    assert.equal(outdated.installed, false);
    assert.equal(outdated.settingsValid, true);
    assert.throws(() => resolveManagedPlaywright(), /Pinned Playwright package entries.*Retry provisioning/);
    let outdatedCard = managedPlaywrightCardState(outdated);
    assert.equal(outdatedCard.action, 'managed-retry');
    assert.equal(outdatedCard.managedRemoval, true);

    await assert.rejects(provisionManagedPlaywright({
      downloadPackages: async () => {
        throw new Error('Controlled retry failure. Retry provisioning.');
      },
      spawnProcess: fakeProvisioner(),
    }), /Controlled retry failure/);
    assert.equal(managedPlaywrightStatus().installationPresent, true);

    fs.writeFileSync(packageManifest, '{');
    let damaged = managedPlaywrightStatus();
    assert.equal(damaged.installationPresent, true);
    assert.equal(damaged.installed, false);
    assert.equal(managedPlaywrightCardState(damaged).action, 'managed-retry');

    fs.writeFileSync(packageManifest, JSON.stringify({ version: '1.66.1' }));
    fs.rmSync(cli);
    let missingCli = managedPlaywrightStatus();
    assert.equal(missingCli.installationPresent, true);
    assert.equal(missingCli.installed, false);
    assert.equal(managedPlaywrightCardState(missingCli).managedRemoval, true);
    assert.throws(() => resolveManagedPlaywright(), /Pinned Playwright package entries.*Retry provisioning/);
    assert.equal((await removeManagedPlaywright()).installed, false);
    assert.equal(managedPlaywrightStatus().installationPresent, false);
    assert.equal(fs.existsSync(settings), false);
  } finally {
    fs.rmSync(paths.installRoot, { recursive: true, force: true });
  }
});

test('retained backup keeps healthy enablement controls and retry provisioning cleans old remnants', async () => {
  let paths = managedPlaywrightPaths();
  fs.rmSync(paths.installRoot, {
    recursive: true,
    force: true,
  });
  await provisionManagedPlaywright({
    downloadPackages: fakeDownload,
    spawnProcess: fakeProvisioner(),
  });
  let retained = await provisionManagedPlaywright({
    downloadPackages: fakeDownload,
    spawnProcess: fakeProvisioner({ marker: 'replacement' }),
    removeBackup() {
      throw new Error('Controlled backup retention.');
    },
  });
  assert.equal(retained.available, true);
  assert.equal(retained.removalPending, false);
  assert.match(retained.warning, /staging or backup files could not be removed/);
  assert.equal(managedPlaywrightCardState(retained).action, 'managed-toggle');
  assert.equal((await enableManagedPlaywright(false)).enabled, false);
  assert.equal(managedPlaywrightCardState(managedPlaywrightStatus()).action, 'managed-toggle');

  fs.mkdirSync(path.join(paths.installRoot, 'stage-99-1234'), { recursive: true });
  let recovered = await provisionManagedPlaywright({
    downloadPackages: fakeDownload,
    spawnProcess: fakeProvisioner({ marker: 'recovered' }),
  });
  assert.equal(recovered.enabled, false);
  assert.equal(recovered.available, false);
  assert.equal(recovered.removalPending, false);
  assert.equal(fs.readdirSync(paths.installRoot).some(name => /^(stage|previous)-/.test(name)), false);
  assert.equal(managedPlaywrightStatus().enabled, false);
});

test('interrupted enablement replacement preserves the last complete setting', () => {
  let paths = managedPlaywrightPaths();
  fs.rmSync(paths.installRoot, { recursive: true, force: true });
  fs.mkdirSync(paths.installRoot, { recursive: true });
  let settingsFile = path.join(paths.installRoot, 'managed-settings.json');
  fs.writeFileSync(settingsFile, '{"enabled":false}\n');
  let renameSync = fs.renameSync;
  fs.renameSync = (source, destination) => {
    if (destination === settingsFile) throw new Error('Controlled atomic replacement failure.');
    return renameSync(source, destination);
  };
  try {
    assert.throws(() => writeManagedEnablement(paths.installRoot, true), /atomic replacement failure/);
  } finally {
    fs.renameSync = renameSync;
  }
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), '{"enabled":false}\n');
  assert.deepEqual(fs.readdirSync(paths.installRoot), ['managed-settings.json']);
});

test('recovery restores a validated prior pair after an interrupted activation', async () => {
  let paths = managedPlaywrightPaths();
  fs.rmSync(paths.installRoot, { recursive: true, force: true });
  await provisionManagedPlaywright({ downloadPackages: fakeDownload, spawnProcess: fakeProvisioner() });
  fs.renameSync(paths.activeDir, path.join(paths.installRoot, 'previous-42-1000'));
  fs.mkdirSync(paths.activeDir, { recursive: true });
  fs.writeFileSync(path.join(paths.activeDir, 'managed.json'), '{');
  assert.equal((await enableManagedPlaywright(true)).available, true);
  assert.equal(fs.existsSync(fakeChromiumExecutable(path.join(paths.activeDir, 'browsers'))), true);
});

test('live use leases block removal and replacement across lifecycle calls', async () => {
  let paths = managedPlaywrightPaths();
  fs.rmSync(paths.installRoot, { recursive: true, force: true });
  await provisionManagedPlaywright({ downloadPackages: fakeDownload, spawnProcess: fakeProvisioner() });
  let lease = await startLease(paths);
  try {
    assert.equal(managedPlaywrightInUse(), true);
    await assert.rejects(removeManagedPlaywright(), /is in use/);
    await assert.rejects(provisionManagedPlaywright({ downloadPackages: fakeDownload }), /is in use/);
  } finally {
    await lease.stop();
  }
  assert.equal(managedPlaywrightInUse(), false);
});

test('live provisioning owner keeps its lock past the age threshold and dead owners recover', async () => {
  let paths = managedPlaywrightPaths();
  fs.rmSync(paths.installRoot, { recursive: true, force: true });
  await provisionManagedPlaywright({ downloadPackages: fakeDownload, spawnProcess: fakeProvisioner() });
  let stage = path.join(paths.installRoot, 'stage-controlled-live-owner');
  fs.mkdirSync(stage, { recursive: true });
  fs.writeFileSync(path.join(stage, 'sentinel'), 'preserve');
  let owner = await startLease(paths, {
    lockName: 'provision.lock',
    staleMs: 30 * 60_000,
  });
  let realNow = Date.now;
  let advancedNow = realNow() + 31 * 60_000;
  Date.now = () => {
    advancedNow += 60_000;
    return advancedNow;
  };
  try {
    await assert.rejects(provisionManagedPlaywright({ downloadPackages: fakeDownload }), /Timed out waiting for lock/);
    assert.equal(fs.readFileSync(path.join(stage, 'sentinel'), 'utf8'), 'preserve');
    assert.equal(managedPlaywrightStatus().available, true);
  } finally {
    Date.now = realNow;
    await owner.stop();
  }

  let abandoned = await startLease(paths, {
    lockName: 'provision.lock',
    staleMs: 30 * 60_000,
  });
  let recoveryStage = path.join(paths.installRoot, `stage-${process.pid}-${Date.now()}`);
  fs.mkdirSync(recoveryStage, { recursive: true });
  fs.writeFileSync(path.join(recoveryStage, 'sentinel'), 'recover');
  let exited = new Promise(resolve => abandoned.child.once('exit', resolve));
  abandoned.child.kill('SIGKILL');
  await exited;
  await provisionManagedPlaywright({ downloadPackages: fakeDownload, spawnProcess: fakeProvisioner() });
  assert.equal(fs.existsSync(recoveryStage), false);
  assert.equal(managedPlaywrightStatus().available, true);
});

test('leased recovery leaves pending removal and interrupted replacement untouched until release', async () => {
  let paths = managedPlaywrightPaths();
  let removalMarker = path.join(paths.installRoot, 'removal.pending');
  fs.rmSync(paths.installRoot, { recursive: true, force: true });
  await provisionManagedPlaywright({ downloadPackages: fakeDownload, spawnProcess: fakeProvisioner() });
  let activeManifest = fs.readFileSync(path.join(paths.activeDir, 'managed.json'), 'utf8');
  let settingsFile = path.join(paths.installRoot, 'managed-settings.json');
  let settings = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile, 'utf8') : null;
  fs.writeFileSync(removalMarker, 'pending\n');
  fs.mkdirSync(path.join(paths.installRoot, 'previous-42-1000'), { recursive: true });
  fs.writeFileSync(path.join(paths.installRoot, 'previous-42-1000', 'sentinel'), 'backup');
  fs.mkdirSync(path.join(paths.installRoot, 'stage-42-1001'), { recursive: true });
  fs.writeFileSync(path.join(paths.installRoot, 'stage-42-1001', 'sentinel'), 'stage');
  let lease = await startLease(paths);
  try {
    await assert.rejects(removeManagedPlaywright(), /is in use/);
    assert.equal(fs.readFileSync(path.join(paths.activeDir, 'managed.json'), 'utf8'), activeManifest);
    assert.equal(fs.existsSync(settingsFile), settings !== null);
    if (settings !== null) assert.equal(fs.readFileSync(settingsFile, 'utf8'), settings);
    assert.equal(fs.existsSync(removalMarker), true);
    assert.equal(fs.readFileSync(path.join(paths.installRoot, 'previous-42-1000', 'sentinel'), 'utf8'), 'backup');
    assert.equal(fs.readFileSync(path.join(paths.installRoot, 'stage-42-1001', 'sentinel'), 'utf8'), 'stage');
  } finally {
    await lease.stop();
  }
  assert.equal((await removeManagedPlaywright()).installed, false);
  assert.equal(fs.existsSync(removalMarker), false);
  assert.equal(fs.existsSync(path.join(paths.installRoot, 'previous-42-1000')), false);
  assert.equal(fs.existsSync(path.join(paths.installRoot, 'stage-42-1001')), false);

  await provisionManagedPlaywright({ downloadPackages: fakeDownload, spawnProcess: fakeProvisioner() });
  await enableManagedPlaywright(false);
  let backup = path.join(paths.installRoot, 'previous-42-2000');
  fs.renameSync(paths.activeDir, backup);
  fs.mkdirSync(paths.activeDir, { recursive: true });
  fs.writeFileSync(path.join(paths.activeDir, 'managed.json'), '{');
  let brokenActive = fs.readFileSync(path.join(paths.activeDir, 'managed.json'), 'utf8');
  let disabledSettings = fs.readFileSync(path.join(paths.installRoot, 'managed-settings.json'), 'utf8');
  fs.mkdirSync(path.join(paths.installRoot, 'stage-42-2001'), { recursive: true });
  fs.writeFileSync(path.join(paths.installRoot, 'stage-42-2001', 'sentinel'), 'stage');
  lease = await startLease(paths);
  try {
    await assert.rejects(enableManagedPlaywright(true), /not installed/);
    assert.equal(fs.readFileSync(path.join(paths.activeDir, 'managed.json'), 'utf8'), brokenActive);
    assert.equal(fs.existsSync(path.join(backup, 'managed.json')), true);
    assert.equal(fs.readFileSync(path.join(paths.installRoot, 'managed-settings.json'), 'utf8'), disabledSettings);
    assert.equal(fs.readFileSync(path.join(paths.installRoot, 'stage-42-2001', 'sentinel'), 'utf8'), 'stage');
  } finally {
    await lease.stop();
  }
  let recovered = await enableManagedPlaywright(false);
  assert.equal(recovered.healthy, true);
  assert.equal(recovered.enabled, false);
  assert.equal(fs.existsSync(backup), false);
  await provisionManagedPlaywright({
    downloadPackages: fakeDownload,
    spawnProcess: fakeProvisioner({ marker: 'released-retry' }),
  });
  assert.equal(fs.existsSync(path.join(paths.installRoot, 'stage-42-2001')), false);
  assert.equal(managedPlaywrightStatus().enabled, false);
});

test('redirected managed storage cannot mutate a neighboring installation', async () => {
  let { installRoot } = managedPlaywrightPaths();
  let tools = path.dirname(installRoot);
  let state = path.dirname(tools);
  fs.mkdirSync(state, { recursive: true });
  let fixture = fs.mkdtempSync(path.join(state, 'redirect-'));
  for (let directory of [installRoot, tools]) {
    let saved = path.join(fixture, 'saved');
    let target = path.join(fixture, path.basename(directory));
    let neighbor = path.join(target, path.relative(directory, installRoot));
    fs.mkdirSync(path.join(neighbor, 'active'), { recursive: true });
    fs.mkdirSync(path.dirname(directory), { recursive: true });
    if (fs.existsSync(directory)) fs.renameSync(directory, saved);
    try {
      fs.symlinkSync(target, directory, 'junction');
      assert.equal(managedPlaywrightHealth().available, false);
      await assert.rejects(removeManagedPlaywright(), /without links/);
      await assert.rejects(provisionManagedPlaywright({
        downloadPackages: fakeDownload,
        spawnProcess: fakeProvisioner(),
      }), /without links/);
      assert.deepEqual(fs.readdirSync(neighbor), ['active']);
    } finally {
      if (fs.lstatSync(directory, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(directory);
      if (fs.existsSync(saved)) fs.renameSync(saved, directory);
    }
  }
  fs.rmSync(fixture, { recursive: true });
});

test('invalid active and backup manifests allow repair and explicit removal', async () => {
  let { installRoot, manifestFile } = managedPlaywrightPaths();
  await removeManagedPlaywright();
  let backupManifest = path.join(installRoot, 'previous-1-2', 'managed.json');
  fs.mkdirSync(backupManifest, { recursive: true });
  fs.mkdirSync(manifestFile, { recursive: true });
  assert.equal(managedPlaywrightStatus().available, false);
  await provisionManagedPlaywright({
    downloadPackages: fakeDownload,
    spawnProcess: fakeProvisioner(),
  });
  assert.equal(managedPlaywrightStatus().available, true);
  fs.unlinkSync(manifestFile);
  fs.mkdirSync(manifestFile);
  await removeManagedPlaywright();
  assert.equal(fs.existsSync(manifestFile), false);
});

test('browser setup ignores mirror overrides and redacts sensitive download URLs', async () => {
  let environment = process.env;
  let url = 'https://example:private@invalid.test/download?signature=private';
  let childEnv;
  try {
    process.env = {
      ...environment,
      PLAYWRIGHT_DOWNLOAD_HOST: url,
      PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST: url,
      npm_config_playwright_download_host: url,
      npm_package_config_playwright_chromium_download_host: url,
      HTTPS_PROXY: 'http://proxy.invalid',
    };
    await assert.rejects(provisionManagedPlaywright({
      downloadPackages: fakeDownload,
      async spawnProcess(command, args, options) {
        childEnv = options.env;
        throw new Error('Cannot download ' + url);
      },
    }), error => {
      assert.match(error.message, /Cannot download <download-url>/);
      assert.doesNotMatch(error.message, /private|signature/);
      return true;
    });
    assert.equal(childEnv.PLAYWRIGHT_DOWNLOAD_HOST, undefined);
    assert.equal(childEnv.PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST, undefined);
    assert.equal(childEnv.npm_config_playwright_download_host, undefined);
    assert.equal(childEnv.npm_package_config_playwright_chromium_download_host, undefined);
    assert.equal(childEnv.HTTPS_PROXY, 'http://proxy.invalid');
  } finally {
    process.env = environment;
  }
});
