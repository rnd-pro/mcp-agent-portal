import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { portalStatePath } from '../ops/portal-paths.js';
import { withFileLock, tryFileLock } from '../ops/file-lock.js';
import {
  cleanupManagedRemnants,
  readManagedEnablement,
  recoverManagedPlaywright,
  removeManagedFiles,
  writeManagedEnablement,
} from './managed-playwright-recovery.js';
import {
  CHROMIUM_REVISION,
  PLAYWRIGHT_VERSION,
  createSetupWatchdog,
  downloadAndInstall,
  platformSupport,
  sanitizedFailure,
  validatePlaywrightInstallation,
} from './playwright-provisioner.js';
import { createManagedPlaywrightLeases } from './managed-playwright-leases.js';
export { MANAGED_BROWSER_CLEANUP_TIMEOUT } from './managed-playwright-leases.js';
import { createManagedPlaywrightLauncher } from './managed-playwright-launch.js';
import { createManagedPlaywrightStatus } from './managed-playwright-status.js';
import {
  browserGateRequested,
  readBrowserGateHandoff,
  withBrowserGateHandoff,
} from './managed-playwright-gate.js';

const INSTALL_ROOT = portalStatePath([
  'managed-tools',
  'playwright',
]);
const ACTIVE_DIR = path.join(INSTALL_ROOT, 'active');
const MANIFEST_FILE = path.join(ACTIVE_DIR, 'managed.json');
const REMOVAL_MARKER = path.join(INSTALL_ROOT, 'removal.pending');
let browserLeases = createManagedPlaywrightLeases({
  installRoot: INSTALL_ROOT,
  tryFileLock,
  borrowedAdmission: () => {
    if (!browserGateRequested()) return null;
    return readBrowserGateHandoff().slot;
  },
});
let launchManagedBrowser = createManagedPlaywrightLauncher({
  withManagedLock: (operation, options) => {
    if (!browserGateRequested()) return withManagedLock(operation, options);
    readBrowserGateHandoff();
    return operation();
  },
  getStatus: () => browserGateRequested() ? readBrowserGateHandoff().status : managedPlaywrightStatus(),
  leases: browserLeases,
});

// Check both components relative to Portal state before opening any lock or manifest.
function assertManagedStorage() {
  for (let directory of [path.dirname(INSTALL_ROOT), INSTALL_ROOT]) {
    let stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory()) {
      throw new Error('Managed Playwright requires dedicated directories without links.');
    }
  }
  for (let entry of fs.readdirSync(INSTALL_ROOT, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      throw new Error('Managed Playwright storage contains a redirected entry.');
    }
  }
}

function manifestPath(root = ACTIVE_DIR) {
  return path.join(root, 'managed.json');
}

function readManifest(root = ACTIVE_DIR) {
  assertManagedStorage();
  try {
    let file = manifestPath(root);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code) || error instanceof SyntaxError) return null;
    throw error;
  }
}

function writeManifest(manifest, root = ACTIVE_DIR) {
  let file = manifestPath(root);
  let temporary = path.join(root, 'managed-' + randomUUID() + '.tmp');
  fs.mkdirSync(root, {
    recursive: true,
    mode: 0o700,
  });
  fs.writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, {
    flag: 'wx',
    mode: 0o600,
  });
  fs.renameSync(temporary, file);
}

let managedStatus = createManagedPlaywrightStatus({
  installRoot: INSTALL_ROOT,
  activeDir: ACTIVE_DIR,
  removalMarker: REMOVAL_MARKER,
  platformSupport,
  readManifest,
  readManagedEnablement,
});

/**
 * @returns {import('./types/managed-playwright.d.ts').ManagedPlaywrightStatus}
 */
export function managedPlaywrightStatus() {
  return managedStatus.status();
}

/**
 * @returns {import('./types/managed-playwright.d.ts').ManagedPlaywrightHealth}
 */
export function managedPlaywrightHealth() {
  return managedStatus.health();
}

/** @returns {boolean} */
export function managedPlaywrightInUse() {
  assertManagedStorage();
  return browserLeases.isInUse();
}

/**
 * @returns {Promise<unknown[]>} Includes a MANAGED_BROWSER_CLEANUP_TIMEOUT error when cleanup
 * remains pending. Ownership is retained until disconnect and operation settlement.
 */
export async function closeManagedPlaywrightBrowsers() {
  return launchManagedBrowser.closeAll();
}

/**
 * @param {() => Promise<number>} operation
 * @returns {Promise<number>}
 */
export async function withManagedPlaywrightGate(operation) {
  return withBrowserGateHandoff({
    installRoot: INSTALL_ROOT,
    tryFileLock,
    withManagedLock: callback => withManagedLock(async () => {
      if (!managedPlaywrightStatus().available) throw new Error('Managed Playwright is unavailable.');
      return callback();
    }),
  }, operation);
}

function activateStage(stage, backup, removeBackup) {
  if (fs.existsSync(ACTIVE_DIR)) fs.renameSync(ACTIVE_DIR, backup);
  try {
    fs.renameSync(stage, ACTIVE_DIR);
    if (!validatePlaywrightInstallation(
      ACTIVE_DIR,
      readManifest(),
      undefined,
      undefined,
      INSTALL_ROOT,
    ).browserExecutable) {
      throw new Error('The activated Playwright package and Chromium executable failed validation.');
    }
  } catch (error) {
    if (fs.existsSync(ACTIVE_DIR)) fs.renameSync(ACTIVE_DIR,
      path.join(INSTALL_ROOT, 'stage-' + process.pid + '-' + Date.now()));
    if (fs.existsSync(backup)) fs.renameSync(backup, ACTIVE_DIR);
    throw error;
  }
  try {
    removeBackup(backup);
    return null;
  } catch (error) {
    return error;
  }
}

function cleanupProvisionRemnants(removePath) {
  try {
    return cleanupManagedRemnants({
      installRoot: INSTALL_ROOT,
      activeDir: ACTIVE_DIR,
      readManifest,
      removePath,
    });
  } catch (error) {
    return [error];
  }
}

function addProvisionCleanupWarning(status, cleanupError, remnantErrors) {
  if (!cleanupError && !remnantErrors.length) return;
  let cleanupFailure = cleanupError || remnantErrors[0];
  status.warning = [
    'The new managed Playwright pair is active and validated, but prior staging or backup files could not be removed:',
    `${sanitizedFailure(cleanupFailure, INSTALL_ROOT)}.`,
    'Retry provisioning to clean managed recovery files.',
  ].join(' ');
}

function provisioningFailure(error, stage, backup, previousHealthy) {
  assertManagedStorage();
  let cleanupFailure = '';
  let restoreFailure = '';
  try {
    fs.rmSync(stage, {
      recursive: true,
      force: true,
    });
  } catch (cleanupError) {
    cleanupFailure = ` Staging cleanup failed: ${sanitizedFailure(cleanupError, INSTALL_ROOT)}.`;
  }
  if (!fs.existsSync(ACTIVE_DIR) && fs.existsSync(backup)) {
    try {
      fs.renameSync(backup, ACTIVE_DIR);
    } catch (restoreError) {
      restoreFailure = ' The previous pair remains in recovery storage but could not be restored automatically: ' +
        `${sanitizedFailure(restoreError, INSTALL_ROOT)}.`;
    }
  }
  let active = validatePlaywrightInstallation(
    ACTIVE_DIR,
    readManifest(),
    undefined,
    undefined,
    INSTALL_ROOT,
  );
  let backupStatus = fs.existsSync(backup)
    ? validatePlaywrightInstallation(backup, readManifest(backup), undefined, undefined, INSTALL_ROOT)
    : null;
  let previousPreserved = previousHealthy && (
    Boolean(active.browserExecutable) || Boolean(backupStatus?.browserExecutable)
  );
  let recovery = previousPreserved
    ? 'The previous verified package and browser pair remains available in the active or recovery storage.'
    : 'No prior verified pair was replaced; the runtime remains unavailable until provisioning succeeds.';
  return new Error([
    `Managed Playwright setup failed: ${sanitizedFailure(error, INSTALL_ROOT)}.`,
    recovery,
    'Retry after resolving the reported cause.',
    cleanupFailure,
    restoreFailure,
  ].join(' '));
}

async function provision({
  nodePath = process.execPath,
  spawnProcess,
  downloadPackages,
  removeBackup = backup => fs.rmSync(backup, {
    recursive: true,
    force: true,
  }),
  signal,
} = {}) {
  let support = platformSupport();
  if (!support.supported) throw new Error(`${support.reason} Use a supported desktop environment.`);
  let watchdog = createSetupWatchdog(signal);
  signal = watchdog.signal;
  try {
    return await withManagedLock(async () => {
      if (fs.existsSync(REMOVAL_MARKER)) {
        throw new Error('Managed Playwright removal cleanup is still pending. Retry removal before provisioning.');
      }
      if (managedPlaywrightInUse()) {
        throw new Error(
          'Managed Playwright is in use. Stop its browser operation before provisioning an update.',
        );
      }
      let stage = path.join(INSTALL_ROOT, `stage-${process.pid}-${Date.now()}`);
      let backup = path.join(INSTALL_ROOT, `previous-${process.pid}-${Date.now()}`);
      let previous = readManifest();
      let previousStatus = managedPlaywrightStatus();
      if (!previousStatus.settingsValid) {
        throw new Error(`${previousStatus.reason} Remove Managed Playwright to clear the damaged settings.`);
      }
      let previousHealthy = previousStatus.installed && Boolean(previousStatus.browserExecutable);
      let environment = {
        ...process.env,
        PLAYWRIGHT_BROWSERS_PATH: path.join(stage, 'browsers'),
      };
      try {
        for (let key of Object.keys(environment)) {
          if (/^(?:npm_(?:package_)?config_)?PLAYWRIGHT_(?:.*_)?DOWNLOAD_HOST$/i.test(key)) {
            delete environment[key];
          }
        }
        fs.mkdirSync(stage, {
          mode: 0o700,
        });
        let browserExecutable = await downloadAndInstall(
          stage,
          environment,
          nodePath,
          spawnProcess,
          downloadPackages,
          signal,
          watchdog.touch,
          INSTALL_ROOT,
        );
        writeManifest({
          version: PLAYWRIGHT_VERSION,
          browserRevision: CHROMIUM_REVISION,
          enabled: readManagedEnablement(INSTALL_ROOT) ?? previous?.enabled ?? true,
          browserExecutable,
        }, stage);
        let staged = validatePlaywrightInstallation(
          stage,
          readManifest(stage),
          undefined,
          undefined,
          INSTALL_ROOT,
        );
        if (!staged.packageReady || !staged.browserExecutable) {
          throw new Error(
            'The staged Playwright package and Chromium executable are incomplete. Retry provisioning.',
          );
        }
        assertManagedStorage();
        let cleanupError = activateStage(stage, backup, removeBackup);
        let remnantErrors = cleanupProvisionRemnants(removeBackup);
        let status = managedPlaywrightStatus();
        addProvisionCleanupWarning(status, cleanupError, remnantErrors);
        return status;
      } catch (error) {
        throw provisioningFailure(error, stage, backup, previousHealthy);
      }
    }, {
      requireUnused: true,
    });
  } catch (error) {
    if (String(error?.message || error).startsWith('Managed Playwright setup failed:')) throw error;
    throw new Error([
      `Managed Playwright could not start provisioning: ${sanitizedFailure(error, INSTALL_ROOT)}.`,
      'Check managed storage and retry.',
    ].join(' '));
  } finally {
    watchdog.close();
  }
}

/**
 * @param {boolean} enabled
 * @returns {Promise<import('./types/managed-playwright.d.ts').ManagedPlaywrightStatus>}
 */
export async function enableManagedPlaywright(enabled) {
  return withManagedLock(async () => {
    let status = managedPlaywrightStatus();
    if (!status.installed) {
      throw new Error('Managed Playwright is not installed. Provision it before changing availability.');
    }
    if (!status.browserExecutable) {
      throw new Error('Managed Chromium is incomplete. Retry provisioning before changing availability.');
    }
    writeManagedEnablement(INSTALL_ROOT, Boolean(enabled));
    writeManifest({
      version: PLAYWRIGHT_VERSION,
      browserRevision: CHROMIUM_REVISION,
      enabled: Boolean(enabled),
      browserExecutable: path.relative(ACTIVE_DIR, status.browserExecutable),
    });
    return managedPlaywrightStatus();
  });
}

/**
 * @param {{
 *   isInUse?: () => boolean,
 *   removePath?: (path: string, options?: object) => void,
 * }} [options]
 * @returns {Promise<import('./types/managed-playwright.d.ts').ManagedPlaywrightStatus>}
 */
export async function removeManagedPlaywright({ isInUse, removePath = fs.rmSync } = {}) {
  return withManagedLock(async () => {
    if (managedPlaywrightInUse() || (typeof isInUse === 'function' && isInUse())) {
      throw new Error('Managed Playwright is in use. Stop its browser operation before removing it.');
    }
    if (!fs.existsSync(REMOVAL_MARKER)) {
      fs.writeFileSync(REMOVAL_MARKER, `${Date.now()}\n`, {
        flag: 'wx',
        mode: 0o600,
      });
    }
    let cleanupFailures = removeManagedFiles({
      installRoot: INSTALL_ROOT,
      activeDir: ACTIVE_DIR,
      removalMarker: REMOVAL_MARKER,
      removePath,
      preserveMarkerOnBackupFailure: true,
    });
    let status = managedPlaywrightStatus();
    if (cleanupFailures.length) {
      status.warning = [
        'Managed Playwright was removed, but a previous backup could not be removed:',
        sanitizedFailure(cleanupFailures[0], INSTALL_ROOT),
        'Retry removal when managed storage is writable.',
      ].join(' ');
    }
    return status;
  }, {
    requireUnused: true,
  });
}

async function withManagedLock(operation, { requireUnused = false, signal } = {}) {
  assertManagedStorage();
  let lockPath = path.join(INSTALL_ROOT, 'provision.lock');
  let protectedOperation = async () => {
    let inUse = managedPlaywrightInUse();
    if (inUse && requireUnused) {
      throw new Error('Managed Playwright is in use. Stop its browser operation before changing installation files.');
    }
    if (!inUse) {
      recoverManagedPlaywright({
        installRoot: INSTALL_ROOT,
        activeDir: ACTIVE_DIR,
        removalMarker: REMOVAL_MARKER,
        readManifest,
        writeManifest,
      });
    }
    return operation();
  };
  let options = {
    timeoutMs: 10_000,
    staleMs: 30 * 60_000,
    expireLiveOwnerByAge: false,
  };
  if (!signal) return withFileLock(lockPath, protectedOperation, options);
  let deadline = Date.now() + options.timeoutMs;
  signal.throwIfAborted();
  let release = tryFileLock(lockPath, options);
  while (!release) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for managed Playwright provisioning.');
    await delay(10, undefined, { signal });
    release = tryFileLock(lockPath, options);
  }
  try {
    signal.throwIfAborted();
    return await protectedOperation();
  } finally {
    release();
  }
}

/**
 * @param {{
 *   nodePath?: string,
 *   spawnProcess?: (...args: any[]) => Promise<{ stdout: string, stderr: string }>,
 *   downloadPackages?: (...args: any[]) => Promise<void>,
 *   removeBackup?: (backup: string) => void,
 *   signal?: AbortSignal,
 * }} [options]
 * @returns {Promise<import('./types/managed-playwright.d.ts').ManagedPlaywrightStatus>}
 */
export async function provisionManagedPlaywright(options = {}) {
  return provision(options);
}

/** @returns {import('./types/managed-playwright.d.ts').ManagedPlaywrightResolver} */
export function resolveManagedPlaywright() {
  let handoff = browserGateRequested() ? readBrowserGateHandoff() : null;
  let status = handoff?.status ?? managedPlaywrightStatus();
  if (!status.available) throw new Error(status.reason || 'Managed Playwright is unavailable.');
  let entry = path.join(handoff?.installRoot ?? INSTALL_ROOT, 'active', 'node_modules', 'playwright', 'index.mjs');
  let browserPath = status.browserPath;
  let launchInputs = Object.freeze({
    executablePath: status.browserExecutable,
    chromiumSandbox: true,
  });
  return {
    ...status,
    packageEntry: entry,
    browserPath,
    launchInputs,
    launch: (options = {}, context = {}) =>
      launchManagedBrowser(entry, status, launchInputs, options, context),
  };
}

/** @returns {{ installRoot: string, activeDir: string, manifestFile: string, moduleFile: string }} */
export function managedPlaywrightPaths() {
  return {
    installRoot: INSTALL_ROOT,
    activeDir: ACTIVE_DIR,
    manifestFile: MANIFEST_FILE,
    moduleFile: fileURLToPath(import.meta.url),
  };
}

/**
 * @param {unknown} error
 * @returns {string}
 */
export function sanitizedManagedPlaywrightFailure(error) {
  return sanitizedFailure(error, INSTALL_ROOT);
}
