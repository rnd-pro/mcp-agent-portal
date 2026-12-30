import { tPortal } from '../../common/localization.js';
import { canApply } from '../../common/theme-gallery-apply.js';
import { descriptionOf } from '../../common/theme-catalog.js';
import { INTERFACE_APPLY_TYPE } from '../../common/interface-theme-gallery.js';

export const OTHER_FAMILY = 'other';

const KIND_KEYS = Object.freeze({
  skin: 'themeGallery.kindSkin',
  interface: 'themeGallery.kindInterface',
});

const TONE_KEYS = Object.freeze({
  dark: 'themeGallery.modeDark',
  light: 'themeGallery.modeLight',
});

/**
 * @param {string} key
 * @param {Record<string, string|number>} [params]
 * @returns {string}
 */
export function label(key, params) {
  return tPortal(`themeGallery.${key}`, params);
}

/**
 * @param {Record<string, any>} record
 * @returns {string}
 */
export function textOf(record) {
  return descriptionOf(record, (key) => tPortal(key));
}

/**
 * An installed interface theme, told apart from a folder entry by its apply type: a folder concept of kind
 * interface carries no apply type and is only shown.
 * @param {Record<string, any>} entry
 * @returns {boolean}
 */
export function isInstalledInterface(entry) {
  return entry.apply?.type === INTERFACE_APPLY_TYPE;
}

/**
 * @param {Record<string, any>} entry
 * @param {boolean} inUse
 * @returns {string}
 */
export function stateWord(entry, inUse) {
  if (isInstalledInterface(entry)) return label(`interface.status.${entry.state}`);
  if (!canApply(entry)) return label('stateConcept');
  return inUse ? label('stateInUse') : label('stateReady');
}

/**
 * An installed interface theme that is not approved yet. It is neither usable nor a concept.
 * @param {Record<string, any>} entry
 * @returns {boolean}
 */
export function isPendingInterface(entry) {
  return isInstalledInterface(entry) && !canApply(entry);
}

/**
 * A look that is only shown: a concept, never an installed interface theme.
 * @param {Record<string, any>} entry
 * @returns {boolean}
 */
export function isConcept(entry) {
  return !canApply(entry) && !isInstalledInterface(entry);
}

/**
 * The Portal's reason for a state that is not approved, as a sentence. Null when the state needs no reason.
 * @param {Record<string, any>} entry
 * @returns {string|null}
 */
export function interfaceReasonText(entry) {
  if (!isInstalledInterface(entry) || entry.state === 'available' || entry.state === 'needs-approval') return null;
  if (entry.state === 'changed') return label('interface.reason.changed');
  if (entry.state === 'missing') return label('interface.reason.missing');
  return label('interface.reason.invalid');
}

const REFUSAL_REASON_KEYS = Object.freeze({
  'changed-since-approval': 'interface.reason.changed',
  'folder-missing': 'interface.reason.missing',
  'manifest-invalid': 'interface.reason.invalid',
});

/**
 * The sentence for a refused approve or revoke. A reason code the gallery does not know gets the generic text, never
 * the raw code.
 * @param {string} reason
 * @returns {string}
 */
export function refusalText(reason) {
  return label(REFUSAL_REASON_KEYS[reason] ?? 'interface.reason.other');
}

/**
 * @param {string|null|undefined} kind
 * @returns {string}
 */
export function kindLabel(kind) {
  return KIND_KEYS[kind] ? tPortal(KIND_KEYS[kind]) : label('notStated');
}

/**
 * @param {Record<string, any>} entry
 * @returns {string}
 */
export function changesWord(entry) {
  return kindLabel(entry.kind);
}

/**
 * @param {string} tone
 * @returns {string}
 */
export function toneWord(tone) {
  return TONE_KEYS[tone] ? tPortal(TONE_KEYS[tone]) : '';
}

/**
 * @param {Record<string, any>} entry
 * @returns {string}
 */
export function modesWord(entry) {
  let modes = Array.isArray(entry.colourModes) ? entry.colourModes.map(toneWord).filter(Boolean) : [];
  return modes.length ? modes.join(', ') : label('modesUndecided');
}

/**
 * Colour modes not decided yet: the picture's tone is named when it is known.
 * @param {Record<string, any>} entry
 * @returns {string}
 */
export function undecidedModesWord(entry) {
  if (entry.tone === 'light') return label('modesUndecidedLight');
  if (entry.tone === 'dark') return label('modesUndecidedDark');
  return label('modesUndecided');
}

/**
 * @param {Record<string, any>} entry
 * @returns {string}
 */
export function modesCell(entry) {
  return Array.isArray(entry.colourModes) && entry.colourModes.length ? modesWord(entry) : undecidedModesWord(entry);
}

/**
 * @param {Record<string, any>} entry
 * @returns {string}
 */
export function optionsWord(entry) {
  let labels = (entry.options ?? []).map((option) => option.label);
  return labels.length ? labels.join(', ') : label('none');
}

/**
 * @param {Record<string, any>} entry
 * @param {Map<string, Record<string, any>>} families
 * @returns {string}
 */
export function familyKey(entry, families) {
  return families.has(entry.family) ? entry.family : OTHER_FAMILY;
}

/**
 * @param {Record<string, any>|null|undefined} family
 * @returns {string|null}
 */
export function taskLabel(family) {
  return family?.task ? `#${family.task}` : null;
}

/**
 * Index 0 is the thumbnail; index n is the n-th extra picture. Built-in looks have no pictures on the server.
 * @param {Record<string, any>} entry
 * @param {number} [index]
 * @returns {string|null}
 */
let pictureBase = null;

/**
 * The Portal hands over its own base address once, so built-in look pictures resolve in the bundle and in the demo alike.
 * @param {string} href
 */
export function setPictureBase(href) {
  pictureBase = href;
}

/**
 * Built-in looks carry one picture per colour mode as data paths; folder records never do.
 * @param {Record<string, any>} entry
 * @param {string|null} [mode]
 * @returns {{ mode: string, url: string }[]}
 */
export function modePictureUrls(entry, mode = null) {
  let paths = entry?.modePictures;
  if (!paths || !pictureBase || entry?.internal === true) return [];
  let modes = mode ? [mode] : Object.keys(paths);
  return modes
    .filter((key) => paths[key])
    .map((key) => ({ mode: key, url: new URL(paths[key], pictureBase).href }));
}

/**
 * @param {Record<string, any>} entry
 * @returns {boolean}
 */
export function hasPicture(entry) {
  return Boolean(pictureUrl(entry) || modePictureUrls(entry).length);
}

export function pictureUrl(entry, index = 0) {
  let present = index === 0 ? entry?.thumbnail : entry?.pictures?.[index - 1];
  if (!present || entry?.internal !== true) return null;
  return `/api/theme-gallery/picture?entry=${encodeURIComponent(entry.id)}&index=${index}`;
}
