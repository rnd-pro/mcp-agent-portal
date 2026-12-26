// Gallery entries of kind interface. The Portal's own status of installed packs (GET /api/interface-themes) is the
// only source: a folder on disk never makes an entry usable. Only the status "available" makes an entry usable, and
// canApply in theme-gallery-apply.js is the one rule that checks it.
import { tPortal } from './localization.js';

export const INTERFACE_FAMILY_ID = 'interface';
export const INTERFACE_APPLY_TYPE = 'interface';
const ENTRY_PREFIX = 'interface:';
const STATUS_API = '/api/interface-themes';

/**
 * @returns {Record<string, any>}
 */
export function interfaceFamily() {
  return {
    id: INTERFACE_FAMILY_ID,
    name: tPortal('themeGallery.interface.family'),
    description: null,
    descriptionKey: 'themeGallery.interface.familyDescription',
    task: null,
    internal: true,
  };
}

/**
 * One status record of an installed pack becomes one gallery entry. The entry id carries a prefix, so a pack id can
 * never equal a built-in or folder entry id.
 * @param {Record<string, any>} status
 * @returns {Record<string, any>}
 */
export function interfaceEntry(status) {
  let usable = status.status === 'available';
  return {
    contract: 1,
    id: `${ENTRY_PREFIX}${status.id}`,
    name: status.name ?? status.id,
    description: null,
    descriptionKey: 'themeGallery.interface.description',
    family: INTERFACE_FAMILY_ID,
    kind: 'interface',
    state: usable ? 'available' : status.status,
    internal: false,
    colourModes: [],
    tone: null,
    options: [],
    thumbnail: null,
    pictures: [],
    preview: null,
    apply: { type: INTERFACE_APPLY_TYPE, themeId: status.id },
    interfaceId: status.id,
    packageDigest: status.packageDigest ?? null,
    version: status.version ?? null,
    reason: status.reason ?? null,
  };
}

/**
 * @param {{ families: any[], entries: any[], skipped: any[] }} catalog
 * @param {Array<Record<string, any>>} statuses
 * @returns {{ families: any[], entries: any[], skipped: any[] }}
 */
export function withInterfaceEntries(catalog, statuses) {
  if (statuses.length === 0) return catalog;
  let entries = [...catalog.entries];
  let ids = new Set(entries.map((entry) => entry.id));
  let skipped = [...catalog.skipped];
  for (let status of statuses) {
    let entry = interfaceEntry(status);
    if (ids.has(entry.id)) {
      skipped.push({ kind: 'entry', id: entry.id, reason: 'id already used' });
      continue;
    }
    ids.add(entry.id);
    entries.push(entry);
  }
  let hasFamily = catalog.families.some((family) => family.id === INTERFACE_FAMILY_ID);
  let families = hasFamily ? catalog.families : [...catalog.families, interfaceFamily()];
  return { ...catalog, families, entries, skipped };
}

/**
 * Reads the Portal's status of installed packs. A failed request is a result, not an exception: the gallery shows
 * the failure and its other entries stay usable.
 * @returns {Promise<{ ok: true, themes: Array<Record<string, any>> } | { ok: false, detail: string }>}
 */
export async function fetchInterfaceStatus() {
  try {
    let response = await fetch(STATUS_API);
    if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` };
    let body = await response.json();
    return { ok: true, themes: Array.isArray(body.themes) ? body.themes : [] };
  } catch (error) {
    return { ok: false, detail: error.message };
  }
}
