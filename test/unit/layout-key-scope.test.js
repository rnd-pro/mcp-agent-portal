import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const { layoutStorageKey, monitoringLayoutKey, assertThemeScope } = await import('../../web/common/layout-key.js');
const { persistLayout, readLayout } = await import('../../web/common/ui-state.js');

describe('layout storage keys keep the owner layouts unscoped', () => {
  it('builds the present key byte for byte when no theme scope is given', () => {
    assert.equal(layoutStorageKey('proj1', 'explorer'), 'pg-layout-v4-proj1-explorer');
    assert.equal(layoutStorageKey(null, 'dashboard'), 'pg-layout-v4-global-dashboard');
    assert.equal(layoutStorageKey('', 'dashboard', null), 'pg-layout-v4-global-dashboard');
    assert.equal(monitoringLayoutKey(), 'pg-monitoring-v1');
  });

  it('never gives a scoped key the present prefix and refuses an invalid theme id', () => {
    let scoped = layoutStorageKey('proj1', 'explorer', 'sample-layout');
    assert.equal(scoped, 'pg-theme-layout-v1-sample-layout-proj1-explorer');
    assert.equal(scoped.startsWith('pg-layout-v4-'), false);
    assert.equal(monitoringLayoutKey('sample-layout'), 'pg-theme-monitoring-v1-sample-layout');
    for (let bad of ['', 'Sample', 'a/b', 'x y', '-lead', 'a'.repeat(41), null, 3]) {
      assert.throws(() => assertThemeScope(bad), /Invalid interface theme id/);
    }
    for (let bad of ['Sample', 'a/b', 'x y', '-lead', 3]) {
      assert.throws(() => layoutStorageKey('proj1', 'explorer', bad), /Invalid interface theme id/);
    }
    assert.equal(layoutStorageKey('proj1', 'explorer', ''), 'pg-layout-v4-proj1-explorer');
  });

  it('saving a layout under a theme scope leaves the stored present layout unchanged', () => {
    let present = layoutStorageKey('proj-keep', 'explorer');
    let presentTree = { type: 'panel', id: 'owner-tree', size: 0.3 };
    persistLayout(present, presentTree);
    let before = JSON.stringify(readLayout(present));

    let scoped = layoutStorageKey('proj-keep', 'explorer', 'sample-layout');
    persistLayout(scoped, { type: 'panel', id: 'theme-tree', size: 0.9 });

    assert.equal(JSON.stringify(readLayout(present)), before);
    assert.deepEqual(readLayout(scoped), { type: 'panel', id: 'theme-tree', size: 0.9 });
  });
});
