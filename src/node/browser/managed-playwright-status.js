import fs from 'node:fs';
import path from 'node:path';
import {
  CHROMIUM_REVISION,
  PLAYWRIGHT_VERSION,
  validatePlaywrightInstallation,
} from './playwright-provisioner.js';

/**
 * @typedef {import('./types/managed-playwright.d.ts').ManagedPlaywrightStatus} ManagedPlaywrightStatus
 */
/**
 * @typedef {import('./types/managed-playwright.d.ts').ManagedPlaywrightHealth} ManagedPlaywrightHealth
 */
/**
 * @typedef {import('./types/managed-playwright.d.ts').ManagedPlaywrightStatusReaderOptions} ManagedPlaywrightStatusReaderOptions
 */
/**
 * @typedef {import('./types/managed-playwright.d.ts').ManagedPlaywrightPlatformSupport} ManagedPlaywrightPlatformSupport
 */

/**
 * @param {ManagedPlaywrightStatusReaderOptions} options
 * @returns {{ status: () => ManagedPlaywrightStatus, health: () => ManagedPlaywrightHealth }}
 */
export function createManagedPlaywrightStatus({
  installRoot,
  activeDir,
  removalMarker,
  platformSupport,
  readManifest,
  readManagedEnablement,
}) {
  return {
    status() {
      return readStatus({
        installRoot,
        activeDir,
        removalMarker,
        platformSupport,
        readManifest,
        readManagedEnablement,
      });
    },
    health() {
      return readHealth({
        installRoot,
        activeDir,
        removalMarker,
        platformSupport,
        readManifest,
        readManagedEnablement,
      });
    },
  };
}

function readStatus(options) {
  let support = options.platformSupport();
  let storageChecked = false;
  try {
    let manifest = options.readManifest();
    storageChecked = true;
    let validation = validatePlaywrightInstallation(
      options.activeDir,
      manifest,
      support.platform,
      support.architecture,
      options.installRoot,
    );
    let installed = validation.packageReady;
    let installationPresent = managedInstallationPresent(options.activeDir);
    let settings = readEnablement(options.installRoot, options.readManagedEnablement);
    let enabled = statusEnabled(installed, settings, manifest);
    let cleanup = cleanupState(options);
    let browserPath = path.join(options.activeDir, 'browsers');
    let executable = installed ? validation.browserExecutable : null;
    let browserReady = Boolean(executable);
    let result = {
      supported: support.supported,
      platform: support.platform,
      architecture: support.architecture,
      nodeVersion: support.nodeVersion,
      available: statusAvailable(
        support,
        settings,
        enabled,
        browserReady,
        cleanup.removalPending,
      ),
      healthy: statusHealthy(support, settings, installed, browserReady),
      enabled,
      installed,
      installationPresent,
      browserReady,
      version: installed ? PLAYWRIGHT_VERSION : null,
      browser: 'chromium',
      browserRevision: CHROMIUM_REVISION,
      browserPath: installed ? browserPath : null,
      browserExecutable: browserReady ? executable : null,
      reason: settings.reason || statusReason(
        support,
        installed,
        enabled,
        browserReady,
        cleanup.removalPending,
      ),
      settingsValid: settings.valid,
    };
    Object.assign(result, cleanup);
    return result;
  } catch {
    return unavailableStatus(support, storageChecked && markerExists(options.removalMarker));
  }
}

function readHealth(options) {
  let current = readStatus(options);
  return {
    supported: current.supported,
    platform: current.platform,
    architecture: current.architecture,
    nodeVersion: current.nodeVersion,
    available: current.available,
    healthy: current.healthy,
    enabled: current.enabled,
    installed: current.installed,
    installationPresent: current.installationPresent,
    browserReady: current.browserReady,
    settingsValid: current.settingsValid,
    removalPending: current.removalPending,
    version: current.version,
    browser: current.browser,
    browserRevision: current.browserRevision,
    reason: current.reason,
    warning: current.warning,
  };
}

function managedInstallationPresent(activeDir) {
  return [
    path.join(activeDir, 'node_modules', 'playwright'),
    path.join(activeDir, 'node_modules', 'playwright-core'),
    path.join(activeDir, 'browsers'),
  ].some(target => fs.existsSync(target));
}

function readEnablement(installRoot, readManagedEnablement) {
  try {
    return {
      valid: true,
      enabled: readManagedEnablement(installRoot),
      reason: '',
    };
  } catch (error) {
    let invalid = error.message.startsWith('Managed Playwright settings are invalid');
    return {
      valid: false,
      enabled: false,
      reason: invalid
        ? error.message
        : 'Managed Playwright settings could not be read. Check managed storage, then retry or remove it.',
    };
  }
}

function cleanupState({ installRoot, removalMarker, activeDir, readManifest }) {
  let removalPending = fs.existsSync(removalMarker);
  let warning = removalPending
    ? 'Managed Playwright removal cleanup is still pending. Retry removal when managed storage is writable.'
    : retainedRecoveryWarning(installRoot, activeDir, readManifest);
  return {
    removalPending,
    warning,
  };
}

function retainedRecoveryWarning(installRoot, activeDir, readManifest) {
  if (!fs.existsSync(installRoot)) return null;
  let entries = fs.readdirSync(installRoot);
  let backups = entries.filter(name => /^previous-\d+-\d+$/.test(name));
  let stages = entries.filter(name => /^stage-\d+-\d+$/.test(name));
  let validatedBackup = backups.some(name => {
    let root = path.join(installRoot, name);
    return Boolean(validatePlaywrightInstallation(
      root,
      readManifest(root),
      undefined,
      undefined,
      installRoot,
    ).browserExecutable);
  });
  if (validatedBackup) {
    return 'A validated previous managed Playwright backup is retained. Retry provisioning to clean older recovery files.';
  }
  if (backups.length || stages.length) {
    return 'Managed Playwright recovery files remain. Retry provisioning to clean older backup and staging files.';
  }
  return null;
}

function statusReason(support, installed, enabled, browserReady, removalPending) {
  if (!support.supported) return support.reason;
  if (removalPending) {
    return 'Managed Playwright removal cleanup is pending. Retry removal when managed storage is writable.';
  }
  if (!installed) {
    return 'Pinned Playwright package entries are missing, unreadable, redirected, or outside managed storage. ' +
      'Retry provisioning or remove Managed Playwright in Marketplace.';
  }
  if (!browserReady) return 'The managed Chromium installation is incomplete. Retry provisioning.';
  if (!enabled) return 'Managed Playwright is disabled. Enable it in Agent Portal.';
  return null;
}

function statusEnabled(installed, settings, manifest) {
  if (!installed || !settings.valid) return false;
  return settings.enabled ?? manifest.enabled === true;
}

function statusAvailable(support, settings, enabled, browserReady, removalPending) {
  return support.supported && settings.valid && enabled && browserReady && !removalPending;
}

function statusHealthy(support, settings, installed, browserReady) {
  return support.supported && settings.valid && installed && browserReady;
}

function markerExists(marker) {
  try {
    return fs.existsSync(marker);
  } catch {
    return false;
  }
}

/**
 * @param {ManagedPlaywrightPlatformSupport} support
 * @param {boolean} removalPending
 * @returns {ManagedPlaywrightStatus}
 */
function unavailableStatus(support, removalPending) {
  return {
    supported: support.supported,
    platform: support.platform,
    architecture: support.architecture,
    nodeVersion: support.nodeVersion,
    available: false,
    healthy: false,
    enabled: false,
    installed: false,
    installationPresent: false,
    browserReady: false,
    version: null,
    browser: 'chromium',
    browserRevision: CHROMIUM_REVISION,
    browserPath: null,
    browserExecutable: null,
    reason: 'Managed Playwright storage could not be inspected. ' +
      'Check managed storage permissions, then retry removal or provisioning.',
    settingsValid: false,
    removalPending,
    warning: 'Managed Playwright storage is unavailable. ' +
      'Check its permissions, then retry removal or provisioning.',
  };
}
