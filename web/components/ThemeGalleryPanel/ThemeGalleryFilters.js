import { canApply } from '../../common/theme-gallery-apply.js';
import { isConcept, isPendingInterface, kindLabel, label, toneWord } from './ThemeGalleryFacts.js';

export const FILTER_KEYS = Object.freeze(['state', 'kind', 'tone']);

/** @returns {Record<string, string>} */
export function emptyFilters() {
  return { state: 'all', kind: 'all', tone: 'all' };
}

/**
 * Options come from the catalog data. Each option carries the number of entries it would show.
 * An option without entries is left out.
 * @param {{ families: Record<string, any>[], entries: Record<string, any>[] }} catalog
 * @returns {Record<string, { value: string, text: string, count: number }[]>}
 */
export function filterOptions(catalog) {
  let families = new Map(catalog.families.map((family) => [family.id, family]));
  let options = {
    state: [
      { value: 'ready', text: label('filterReady') },
      { value: 'pending', text: label('filterPending') },
      { value: 'concept', text: label('filterConcepts') },
    ],
    kind: ['skin', 'interface'].map((kind) => ({ value: kind, text: kindLabel(kind) })),
    tone: ['light', 'dark'].map((tone) => ({ value: tone, text: toneWord(tone) })),
  };
  /** @type {Record<string, { value: string, text: string, count: number }[]>} */
  let result = {};
  for (let key of FILTER_KEYS) {
    result[key] = options[key]
      .map((option) => ({ ...option, count: countFor(catalog.entries, families, key, option.value) }))
      .filter((option) => option.count > 0);
  }
  return result;
}

/**
 * @param {Record<string, any>[]} entries
 * @param {Map<string, Record<string, any>>} families
 * @param {string} key
 * @param {string} value
 * @returns {number}
 */
function countFor(entries, families, key, value) {
  let filters = { ...emptyFilters(), [key]: value };
  return entries.filter((entry) => matchesFilters(entry, { filters, query: '', families })).length;
}

/**
 * The "Can I use it?" choice: ready, installed and not approved, or concept. Every entry belongs to exactly one of them.
 * @param {Record<string, any>} entry
 * @param {string} state
 * @returns {boolean}
 */
function matchesState(entry, state) {
  if (state === 'ready') return canApply(entry);
  if (state === 'pending') return isPendingInterface(entry);
  if (state === 'concept') return isConcept(entry);
  return true;
}

/**
 * An entry has a tone when it is its own tone or when it carries a picture for that colour mode.
 * @param {Record<string, any>} entry
 * @param {string} tone
 * @returns {boolean}
 */
function hasTone(entry, tone) {
  return entry.tone === tone || Object.hasOwn(entry.modePictures ?? {}, tone);
}

/**
 * The query matches the name, the description, the family name and the task number.
 * @param {Record<string, any>} entry
 * @param {{ filters: Record<string, string>, query: string, families: Map<string, Record<string, any>> }} context
 * @returns {boolean}
 */
export function matchesFilters(entry, context) {
  let { filters, query, families } = context;
  if (!matchesState(entry, filters.state)) return false;
  if (filters.kind !== 'all' && entry.kind !== filters.kind) return false;
  if (filters.tone !== 'all' && !hasTone(entry, filters.tone)) return false;
  if (!query) return true;
  let family = families.get(entry.family);
  let haystack = [
    entry.name,
    entry.description,
    family?.name,
    family?.task ? `#${family.task}` : '',
  ].join(' ').toLowerCase();
  return haystack.includes(query);
}

/**
 * The panel toggles a pressed value: a second press removes it.
 * @param {string} key
 * @param {{ value: string, text: string, count: number }[]} options
 * @param {{ selected: string, onChoose: (value: string) => void }} data
 * @returns {HTMLElement}
 */
export function buildFilterGroup(key, options, data) {
  let { selected, onChoose } = data;
  let group = document.createElement('div');
  group.className = 'tg-filter-group';
  group.setAttribute('role', 'group');
  let heading = label(`filter${key[0].toUpperCase()}${key.slice(1)}`);
  group.setAttribute('aria-label', heading);
  let head = document.createElement('p');
  head.className = 'tg-group-head';
  head.textContent = heading;
  group.append(head, ...options.map((option) => buildFilterButton(key, option, selected, onChoose)));
  return group;
}

/**
 * @param {string} key
 * @param {{ value: string, text: string, count: number }} option
 * @param {string} selected
 * @param {(value: string) => void} onChoose
 * @returns {HTMLButtonElement}
 */
function buildFilterButton(key, option, selected, onChoose) {
  let pressed = selected === option.value;
  let button = document.createElement('button');
  button.type = 'button';
  button.className = 'tg-row';
  button.dataset.focusKey = `filter:${key}:${option.value}`;
  button.setAttribute('aria-pressed', String(pressed));
  let text = document.createElement('span');
  text.className = 'tg-row-text';
  text.textContent = option.text;
  let count = document.createElement('span');
  count.className = 'tg-count';
  count.textContent = String(option.count);
  button.append(text, count);
  button.addEventListener('click', () => onChoose(option.value));
  return button;
}
