import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { validatePlaywrightInstallation } from './playwright-provisioner.js';

/**
 * @param {string} root
 * @returns {boolean|null}
 */
export function readManagedEnablement(root) {
  try {
    let settings = JSON.parse(fs.readFileSync(path.join(root, 'managed-settings.json'), 'utf8'));
    if (!settings || typeof settings.enabled !== 'boolean') {
      throw new Error('Managed Playwright settings are invalid. Explicitly enable or remove Managed Playwright to recover.');
    }
    return settings.enabled;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) {
      throw new Error('Managed Playwright settings are invalid. Explicitly enable or remove Managed Playwright to recover.');
    }
    throw error;
  }
}

/**
 * @param {string} root
 * @param {boolean} enabled
 * @returns {void}
 */
export function writeManagedEnablement(root, enabled) {
  fs.mkdirSync(root, {
    recursive: true,
    mode: 0o700,
  });
  let file = path.join(root, 'managed-settings.json');
  let temporary = path.join(root, `managed-settings-${process.pid}-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, `${JSON.stringify({ enabled })}\n`, {
      mode: 0o600,
    });
    fs.renameSync(temporary, file);
  } catch (error) {
    try {
      fs.unlinkSync(temporary);
    } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') error.cleanupError = cleanupError;
    }
    throw error;
  }
}

function removeManagedSettingTemps(root) {
  for (let name of fs.readdirSync(root)) {
    if (!/^managed-settings-\d+-[0-9a-f-]+\.tmp$/.test(name)) continue;
    fs.rmSync(path.join(root, name), { force: true });
  }
}

/**
 * @param {{
 *   installRoot: string,
 *   activeDir: string,
 *   removalMarker: string,
 *   removePath?: (path: string, options?: object) => void,
 *   preserveMarkerOnBackupFailure?: boolean,
 * }} options
 * @returns {Error[]}
 */
export function removeManagedFiles({
  installRoot,
  activeDir,
  removalMarker,
  removePath = fs.rmSync,
  preserveMarkerOnBackupFailure = false,
}) {
  removePath(activeDir, {
    recursive: true,
    force: true,
  });
  let entries = fs.readdirSync(installRoot).filter(name => /^(stage|previous)-\d+-\d+$/.test(name));
  let failures = [];
  for (let name of entries) {
    try {
      removePath(path.join(installRoot, name), {
        recursive: true,
        force: true,
      });
    } catch (error) {
      if (!preserveMarkerOnBackupFailure || !name.startsWith('previous-')) throw error;
      failures.push(error);
    }
  }
  if (!failures.length) {
    removePath(path.join(installRoot, 'managed-settings.json'), {
      force: true,
    });
    removePath(removalMarker, {
      force: true,
    });
  }
  removeManagedSettingTemps(installRoot);
  return failures;
}

/**
 * @param {{
 *   installRoot: string,
 *   activeDir: string,
 *   readManifest: (root?: string) => Record<string, unknown>|null,
 *   removePath?: (path: string, options?: object) => void,
 * }} options
 * @returns {Error[]}
 */
export function cleanupManagedRemnants({
  installRoot,
  activeDir,
  readManifest,
  removePath = fs.rmSync,
}) {
  let active = validatePlaywrightInstallation(activeDir, readManifest(), undefined, undefined, installRoot);
  if (!active.packageReady || !active.browserExecutable) return [];
  let remnants = fs.readdirSync(installRoot)
    .filter(name => /^(stage|previous)-\d+-\d+$/.test(name));
  let failures = [];
  for (let name of remnants) {
    try {
      removePath(path.join(installRoot, name), {
        recursive: true,
        force: true,
      });
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}

/**
 * @param {{
 *   installRoot: string,
 *   activeDir: string,
 *   removalMarker: string,
 *   readManifest: (root?: string) => Record<string, unknown>|null,
 *   writeManifest: (manifest: Record<string, unknown>, root?: string) => void,
 * }} options
 * @returns {void}
 */
export function recoverManagedPlaywright({
  installRoot,
  activeDir,
  removalMarker,
  readManifest,
  writeManifest,
}) {
  fs.mkdirSync(installRoot, {
    recursive: true,
    mode: 0o700,
  });
  removeManagedSettingTemps(installRoot);
  if (fs.existsSync(removalMarker)) {
    removeManagedFiles({
      installRoot,
      activeDir,
      removalMarker,
      preserveMarkerOnBackupFailure: true,
    });
    return;
  }
  let entries = fs.readdirSync(installRoot).filter(name => /^(stage|previous)-\d+-\d+$/.test(name));
  let backups = entries.filter(name => name.startsWith('previous-'))
    .sort((left, right) => Number(right.split('-').at(-1)) - Number(left.split('-').at(-1)));
  let active = validatePlaywrightInstallation(activeDir, readManifest(), undefined, undefined, installRoot);
  let enabled;
  try {
    enabled = readManagedEnablement(installRoot);
  } catch {
    return;
  }
  if (!active.packageReady || !active.browserExecutable) {
    let validBackup = backups.find(name => validatePlaywrightInstallation(
      path.join(installRoot, name),
      readManifest(path.join(installRoot, name)),
      undefined,
      undefined,
      installRoot,
    ).browserExecutable);
    if (!validBackup) return;
    let backup = path.join(installRoot, validBackup);
    let backupManifest = readManifest(backup);
    if (enabled !== null && backupManifest.enabled !== enabled) {
      backupManifest.enabled = enabled;
      writeManifest(backupManifest, backup);
    }
    let recovery = path.join(installRoot, 'stage-' + process.pid + '-' + Date.now());
    if (fs.existsSync(activeDir)) fs.renameSync(activeDir, recovery);
    fs.renameSync(backup, activeDir);
    let restored = validatePlaywrightInstallation(
      activeDir,
      readManifest(),
      undefined,
      undefined,
      installRoot,
    );
    if (!restored.packageReady || !restored.browserExecutable) {
      fs.renameSync(activeDir, backup);
      if (fs.existsSync(recovery)) fs.renameSync(recovery, activeDir);
      return;
    }
    active = restored;
  }
  if (enabled !== null && readManifest()?.enabled !== enabled) {
    writeManifest({
      ...readManifest(),
      enabled,
    });
  }
}
