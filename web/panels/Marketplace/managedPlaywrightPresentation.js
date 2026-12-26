import { tPortal } from '../../common/localization.js';

/**
 * @param {{
 *   supported: boolean,
 *   installed: boolean,
 *   installationPresent?: boolean,
 *   browserReady?: boolean,
 *   healthy: boolean,
 *   enabled: boolean,
 *   warning?: string | null,
 *   settingsValid?: boolean,
 *   removalPending?: boolean,
 * }} status
 * @returns {{
 *   action: string,
 *   actionLabel: string,
 *   status: string,
 *   managedRemoval: boolean,
 *   managedProvisionRetry: boolean,
 * }}
 */
export function managedPlaywrightCardState(status) {
  let settingsRecovery = status.settingsValid === false;
  let state = managedPlaywrightState(status);
  let stateLabels = {
    unsupported: 'text.managedBrowserUnavailable',
    incomplete: 'text.managedBrowserUnavailable',
    'settings-recovery': 'text.managedBrowserSettingsNeedRepair',
    'settings-incomplete': 'text.managedBrowserSettingsNeedRepair',
    enabled: 'text.managedBrowserEnabled',
    disabled: 'text.managedBrowserDisabled',
    cleanup: 'text.managedBrowserRemovalPending',
  };
  let actionLabels = {
    unsupported: 'text.managedBrowserUnavailable',
    incomplete: 'text.retry',
    'settings-recovery': 'text.managedBrowserEnable',
    'settings-incomplete': 'text.managedBrowserUnavailable',
    enabled: 'text.managedBrowserDisable',
    disabled: 'text.managedBrowserEnable',
    cleanup: 'text.retryRemoval',
  };
  let actions = {
    unsupported: 'managed-unsupported',
    incomplete: 'managed-retry',
    'settings-recovery': 'managed-toggle',
    'settings-incomplete': 'managed-unsupported',
    enabled: 'managed-toggle',
    disabled: 'managed-toggle',
    cleanup: 'managed-cleanup',
  };
  return {
    action: actions[state],
    actionLabel: tPortal(actionLabels[state]),
    status: tPortal(stateLabels[state]),
    managedRemoval: managedPlaywrightRemovable(status),
    managedProvisionRetry: canRetryManagedProvision(status, settingsRecovery),
  };
}

function managedPlaywrightState(status) {
  if (status.removalPending) return 'cleanup';
  if (!status.supported) return 'unsupported';
  let settingsState = managedPlaywrightSettingsState(status);
  if (settingsState) return settingsState;
  if (!status.healthy && (status.installationPresent || status.installed)) return 'incomplete';
  return status.enabled ? 'enabled' : 'disabled';
}

function managedPlaywrightSettingsState(status) {
  if (status.settingsValid !== false) return null;
  return status.installed && status.browserReady ? 'settings-recovery' : 'settings-incomplete';
}

function managedPlaywrightRemovable(status) {
  return !status.removalPending && (status.installationPresent
    || status.installed || status.settingsValid === false);
}

function canRetryManagedProvision(status, settingsRecovery) {
  return Boolean(status.supported && !settingsRecovery
    && (status.installationPresent || status.installed)
    && status.warning && !status.removalPending);
}

/**
 * @param {string} name
 * @param {boolean} managed
 * @returns {string}
 */
export function installedMarketplaceKey(name, managed = false) {
  return `${managed ? 'managed' : 'server'}:${name}`;
}

/**
 * @param {Array<{ itemKey: string }>} items
 * @param {string} itemKey
 * @returns {Array<{ itemKey: string }>}
 */
export function withoutInstalledMarketplaceItem(items, itemKey) {
  return items.filter(item => item.itemKey !== itemKey);
}

/**
 * @param {Record<string, object>} installed
 * @param {import('../../../src/node/browser/types/managed-playwright.d.ts').ManagedPlaywrightHealth} [managed]
 * @returns {Array<object>}
 */
export function installedMarketplaceEntries(installed, managed) {
  let entries = Object.entries(installed).map(([name, definition]) => ({ name, ...definition }));
  if (managed?.installationPresent || managed?.installed || managed?.removalPending
    || managed?.settingsValid === false) {
    entries.push({
      name: 'playwright',
      description: 'Managed Playwright and Chromium',
      category: 'official',
      source: 'https://playwright.dev/',
      managed: true,
      managedStatus: managed,
    });
  }
  return entries;
}

/**
 * @param {Array<{ name: string, managedInstaller?: string }>} servers
 * @param {Set<string>} installedNames
 * @param {boolean} managedPlaywrightListed
 * @returns {Array<{ name: string, managedInstaller?: string }>}
 */
export function availableMarketplaceServers(servers, installedNames, managedPlaywrightListed) {
  return servers.filter(server => server.managedInstaller === 'playwright'
    ? !managedPlaywrightListed
    : !installedNames.has(server.name));
}

/**
 * @param {{ managedStatus?: import('../../../src/node/browser/types/managed-playwright.d.ts').ManagedPlaywrightHealth }} server
 * @param {boolean} isInstalled
 * @returns {{
 *   status: string,
 *   action: string,
 *   actionLabel: string,
 *   isInstalled: boolean,
 *   managed: boolean,
 *   managedEnabled: boolean,
 *   managedRemoval: boolean,
 *   managedRemoveLabel: string,
 *   managedProvisionRetry: boolean,
 *   provisionLabel: string,
 * }}
 */
export function serverLifecyclePresentation(server, isInstalled) {
  let managedStatus = server.managedStatus;
  let managedState = managedStatus
    ? managedPlaywrightCardState(managedStatus)
    : null;
  return {
    status: managedState?.status
      || (isInstalled ? tPortal('text.running') : tPortal('text.available')),
    action: managedState?.action || (isInstalled ? 'remove' : 'install'),
    actionLabel: managedState?.actionLabel || (
      isInstalled ? tPortal('text.remove') : tPortal('text.install')
    ),
    isInstalled: Boolean(isInstalled),
    managed: Boolean(managedStatus),
    managedEnabled: Boolean(managedStatus?.enabled),
    managedRemoval: Boolean(managedState?.managedRemoval),
    managedRemoveLabel: tPortal('text.removeManagedBrowser'),
    managedProvisionRetry: Boolean(managedState?.managedProvisionRetry),
    provisionLabel: tPortal('text.retryManagedBrowserProvisioning'),
  };
}

/**
 * @param {unknown} warning
 * @returns {string}
 */
export function managedPlaywrightWarning(warning) {
  if (typeof warning !== 'string' || !warning) return '';
  if (/new managed Playwright pair is active and validated/i.test(warning)) {
    return tPortal('text.managedBrowserBackupProvisionWarning');
  }
  if (/Managed Playwright was removed/i.test(warning)) {
    let causeKey = /EACCES|EPERM|EROFS|permission denied|read.only/i.test(warning)
      ? 'text.managedBrowserStorageNotWritable'
      : 'text.managedBrowserBackupCleanupFailed';
    return tPortal('text.managedBrowserBackupRemovalWarning', {
      cause: tPortal(causeKey),
    });
  }
  if (/removal cleanup is still pending/i.test(warning)) {
    return tPortal('text.managedBrowserCleanupWarning');
  }
  if (/previous managed Playwright backup is retained/i.test(warning)) {
    return tPortal('text.managedBrowserBackupRetainedWarning');
  }
  if (/Managed Playwright recovery files remain/i.test(warning)) {
    return tPortal('text.managedBrowserRecoveryFilesRetainedWarning');
  }
  return tPortal('text.managedBrowserRecoveryWarning', { message: warning });
}
