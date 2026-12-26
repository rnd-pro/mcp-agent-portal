import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeCatalog } from '../../web/common/theme-catalog.js';
import { canApply, switchLook } from '../../web/common/theme-gallery-apply.js';
import { interfaceEntry, withInterfaceEntries } from '../../web/common/interface-theme-gallery.js';
import { filterOptions } from '../../web/components/ThemeGalleryPanel/ThemeGalleryFilters.js';

const DIGEST = 'a'.repeat(64);

/**
 * @param {Record<string, unknown>} overrides
 * @returns {Record<string, unknown>}
 */
function status(overrides = {}) {
  return { id: 'sample-layout', name: 'Sample', version: '1', packageDigest: DIGEST, status: 'available', reason: null, ...overrides };
}

test('an interface entry is usable only while the Portal reports its pack available', () => {
  for (let state of ['needs-approval', 'changed', 'missing', 'invalid']) {
    assert.equal(canApply(interfaceEntry(status({ status: state }))), false, `${state} must not be usable`);
  }
  assert.equal(canApply(interfaceEntry(status())), true);
});

test('an interface entry never goes through the synchronous look switch', () => {
  assert.throws(() => switchLook(interfaceEntry(status()), {}), /look-not-available/);
});

test('a folder record cannot become an interface entry, however it is written', () => {
  let catalog = mergeCatalog({
    entries: [{
      contract: 1,
      id: 'folder-theme',
      name: 'Folder',
      description: 'Folder text',
      family: 'portal',
      kind: 'interface',
      state: 'available',
      apply: { type: 'interface', themeId: 'sample-layout' },
      colourModes: [],
      pictures: [],
    }],
  });
  let folder = catalog.entries.find((entry) => entry.id === 'folder-theme');
  assert.equal(folder.state, 'concept');
  assert.equal(canApply(folder), false);
});

test('a pack id never replaces or inherits from a built-in or folder entry', () => {
  let catalog = mergeCatalog({});
  let before = catalog.entries.map((entry) => ({ ...entry }));
  let merged = withInterfaceEntries(catalog, [status({ id: before[0].id.replace(/^interface:/, '') })]);
  assert.equal(merged.entries.length, before.length + 1);
  for (let [index, entry] of before.entries()) {
    assert.deepEqual(merged.entries[index], entry);
  }
  let added = merged.entries.at(-1);
  assert.equal(added.id.startsWith('interface:'), true);
  assert.notEqual(added.id, before[0].id);
});

test('no status records leave the catalog unchanged', () => {
  let catalog = mergeCatalog({});
  assert.equal(withInterfaceEntries(catalog, []), catalog);
});

test('interface entries are grouped in their own family, separate from the built-in one', () => {
  let merged = withInterfaceEntries(mergeCatalog({}), [status()]);
  assert.equal(merged.families.some((family) => family.id === 'interface'), true);
  assert.equal(merged.entries.at(-1).family, 'interface');
});

test('an installed interface theme that is not approved is neither usable nor counted as a concept', () => {
  let catalog = withInterfaceEntries(mergeCatalog({}), [status({ status: 'needs-approval', reason: 'not-approved' })]);
  let counts = Object.fromEntries(filterOptions(catalog).state.map((option) => [option.value, option.count]));
  let pending = catalog.entries.find((entry) => entry.kind === 'interface');
  assert.equal(canApply(pending), false);
  assert.equal(counts.pending, 1);
  assert.equal((counts.ready ?? 0) + (counts.pending ?? 0) + (counts.concept ?? 0), catalog.entries.length);
  let builtInConcepts = mergeCatalog({}).entries.filter((entry) => !canApply(entry)).length;
  assert.equal(counts.concept ?? 0, builtInConcepts);
});
