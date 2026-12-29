import assert from 'node:assert/strict';
import test from 'node:test';
import {
  availableMarketplaceServers,
  installedMarketplaceEntries,
  managedPlaywrightCardState,
} from '../../web/panels/Marketplace/managedPlaywrightPresentation.js';

test('Marketplace keeps an invalid owned Playwright installation visible for retry and removal', () => {
  let status = {
    supported: true,
    installed: false,
    installationPresent: true,
    healthy: false,
    enabled: false,
    version: null,
    browser: 'chromium',
    browserRevision: '1260',
    platform: process.platform,
    architecture: process.arch,
    nodeVersion: process.versions.node,
    available: false,
    settingsValid: true,
    removalPending: false,
    reason: 'Pinned Playwright package entries are missing, unreadable, redirected, or outside managed storage. ' +
      'Retry provisioning or remove Managed Playwright in Marketplace.',
    warning: null,
  };
  let entries = installedMarketplaceEntries({}, status);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].managed, true);
  assert.equal(availableMarketplaceServers(
    [{ name: 'playwright', managedInstaller: 'playwright' }],
    new Set(),
    true,
  ).length, 0);
  let presentation = managedPlaywrightCardState(status);
  assert.equal(presentation.action, 'managed-retry');
  assert.equal(presentation.managedRemoval, true);
  assert.equal(managedPlaywrightCardState({ ...status, removalPending: true }).managedRemoval, false);
});

test('Marketplace presentation keeps initial managed removal separate from pending retry', () => {
  let installed = managedPlaywrightCardState({
    supported: true,
    installed: true,
    healthy: true,
    enabled: true,
    settingsValid: true,
  });
  let damagedSettings = managedPlaywrightCardState({
    supported: true,
    installed: false,
    healthy: false,
    enabled: false,
    settingsValid: false,
  });
  let pending = managedPlaywrightCardState({
    supported: true,
    installed: false,
    healthy: false,
    enabled: false,
    settingsValid: false,
    removalPending: true,
  });
  assert.equal(installed.managedRemoval, true);
  assert.equal(damagedSettings.managedRemoval, true);
  assert.equal(pending.managedRemoval, false);
  assert.equal(pending.action, 'managed-cleanup');
});
