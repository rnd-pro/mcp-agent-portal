import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { DEFAULT_LIFECYCLE_SETTINGS, normalizeLifecycleSettings, readScanSettings } from '../../src/node/workspace-lifecycle/settings.js';

const ROOT = path.resolve('/tmp-fixture/projects');

describe('workspace lifecycle settings', () => {
  it('refuses a key outside the path and number settings so a credential cannot be stored', () => {
    assert.throws(() => normalizeLifecycleSettings({ apiToken: 'x' }), /Unknown workspace lifecycle setting "apiToken"/);
  });

  it('refuses a projects root that is not an absolute path', () => {
    assert.throws(() => normalizeLifecycleSettings({ roots: ['projects'] }), /must be an absolute path/);
  });

  it('refuses an override whose scope is not host or executor', () => {
    assert.throws(
      () => normalizeLifecycleSettings({ overrides: [{ scope: 'global', id: 'a', root: ROOT }] }),
      /Override scope must be one of host, executor/,
    );
  });

  it('refuses a negative retention, so trash can never be purged on a negative window', () => {
    assert.throws(() => normalizeLifecycleSettings({ retentionDays: -1 }), /Retention days must be a number of zero or more/);
  });

  it('keeps the defaults for omitted keys and de-duplicates roots', () => {
    let settings = normalizeLifecycleSettings({ roots: [ROOT, ROOT] });
    assert.deepEqual(settings.roots, [ROOT]);
    assert.equal(settings.retentionDays, DEFAULT_LIFECYCLE_SETTINGS.retentionDays);
    assert.equal(settings.diskLimitBytes, 0);
  });

  it('reads a malformed saved setting as no roots so project discovery keeps working', () => {
    let scan = readScanSettings({ getSettings: () => ({ workspaceLifecycle: { apiToken: 'x' } }) });
    assert.deepEqual(scan, { roots: [], overrides: [] });
  });
});
