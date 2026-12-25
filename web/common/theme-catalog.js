// Theme gallery catalog. Built-in records are the three looks the Portal ships. Records from the local
// theme gallery folder come from the server and are data only: the Portal, not the record, decides
// whether an entry can be used, and a folder record is never usable.
export const THEME_GALLERY_CONTRACT = 1;

const BUILT_IN_FAMILIES = Object.freeze([
  Object.freeze({
    id: 'portal',
    name: 'Agent Portal',
    description: null,
    descriptionKey: 'themeGallery.builtIn.family',
    task: null,
  }),
]);

function builtInLook(id, name, variant) {
  return Object.freeze({
    contract: THEME_GALLERY_CONTRACT,
    id,
    family: 'portal',
    name,
    description: null,
    descriptionKey: `themeGallery.builtIn.${variant}`,
    state: 'available',
    kind: 'skin',
    colourModes: Object.freeze(['dark', 'light']),
    tone: 'dark',
    thumbnail: null,
    pictures: Object.freeze([]),
    modePictures: Object.freeze({
      dark: `theme-pictures/${variant}-dark.webp`,
      light: `theme-pictures/${variant}-light.webp`,
    }),
    preview: null,
    apply: Object.freeze({ type: 'cascade', variant }),
    internal: false,
  });
}

export const BUILT_IN_ENTRIES = Object.freeze([
  builtInLook('portal-default', 'Default', 'default'),
  builtInLook('portal-modern', 'Modern', 'modern'),
  builtInLook('portal-classic', 'Classic', 'classic'),
]);

/**
 * Built-in records carry a locale key for their text; folder records carry their own text.
 * @param {{ description?: string|null, descriptionKey?: string }} record
 * @param {(key: string) => string} translate
 * @returns {string}
 */
export function descriptionOf(record, translate) {
  return record.descriptionKey ? translate(record.descriptionKey) : record.description ?? '';
}

/**
 * A folder record never carries a state or an apply handle: the Portal assigns both.
 * @param {Record<string, any>} record
 * @returns {Record<string, any>}
 */
export function folderEntry(record) {
  /** @type {Record<string, any>} */
  let entry = {
    ...record,
    state: 'concept',
    apply: undefined,
    internal: true,
    pictures: Array.isArray(record.pictures) ? record.pictures : [],
    preview: record.preview ?? null,
  };
  delete entry.modePictures;
  return entry;
}

/**
 * Merge the built-in records with the folder records. A folder record cannot take a built-in id or family id.
 * @param {{ families?: any[], entries?: any[], ideas?: any[], skipped?: any[], notice?: string|null }} host
 * @returns {{ families: any[], entries: any[], ideas: any[], skipped: any[], notice: string|null }}
 */
export function mergeCatalog(host = {}) {
  /** @type {Record<string, any>[]} */
  let families = [...BUILT_IN_FAMILIES];
  let familyIds = new Set(families.map((family) => family.id));
  /** @type {Record<string, any>[]} */
  let entries = [...BUILT_IN_ENTRIES];
  let entryIds = new Set(entries.map((entry) => entry.id));
  let skipped = [...(host.skipped ?? [])];

  for (let family of host.families ?? []) {
    if (familyIds.has(family.id)) {
      skipped.push({ kind: 'family', id: family.id, reason: 'id already used' });
      continue;
    }
    familyIds.add(family.id);
    families.push({ ...family, internal: true });
  }
  for (let entry of host.entries ?? []) {
    if (entryIds.has(entry.id)) {
      skipped.push({ kind: 'entry', id: entry.id, reason: 'id already used' });
      continue;
    }
    entryIds.add(entry.id);
    entries.push(folderEntry(entry));
  }
  return {
    families,
    entries,
    ideas: [...(host.ideas ?? []).map((idea) => ({ ...idea, internal: true }))],
    skipped,
    notice: host.notice ?? (skipped.length ? 'entries-skipped' : null),
  };
}
