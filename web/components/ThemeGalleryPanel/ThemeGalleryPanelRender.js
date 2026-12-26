import { canApply } from '../../common/theme-gallery-apply.js';
import { buildTray } from './ThemeGalleryBars.js';
import { buildDetailPane } from './ThemeGalleryDetail.js';
import { buildFamilyView, buildIdeas } from './ThemeGalleryFamily.js';
import {
  buildCompareView,
  buildEmptyResult,
  buildOverview,
  buildResults,
} from './ThemeGalleryMain.js';
import { buildFilterGroup, filterOptions, FILTER_KEYS } from './ThemeGalleryFilters.js';
import { buildFamilyList } from './ThemeGallerySide.js';

/**
 * The side column: families, filters and the related ideas.
 * @param {Record<string, HTMLElement>} hosts
 * @param {{
 *   catalog: { families: Record<string, any>[], entries: Record<string, any>[], ideas: Record<string, any>[] },
 *   familiesInOrder: Record<string, any>[],
 *   familyMap: Map<string, Record<string, any>>,
 *   selected: string|null,
 *   filters: Record<string, string>,
 *   onPickFamily: (id: string) => void,
 *   onChooseFilter: (key: string, value: string) => void,
 * }} data
 */
export function renderSide(hosts, data) {
  let { catalog, familiesInOrder, familyMap, selected, filters } = data;
  hosts.families.replaceChildren(...buildFamilyList({
    families: familiesInOrder,
    entries: catalog.entries,
    familyMap,
    selected,
    onPick: data.onPickFamily,
  }));
  let options = filterOptions(catalog);
  hosts.filters.replaceChildren(...FILTER_KEYS
    .filter((key) => options[key].length)
    .map((key) => buildFilterGroup(key, options[key], {
      selected: filters[key],
      onChoose: (value) => data.onChooseFilter(key, value),
    })));
  let ideas = buildIdeas(catalog.ideas);
  hosts.ideas.replaceChildren(...(ideas ? [ideas] : []));
  hosts.ideas.hidden = !ideas;
}

/**
 * The comparison strip. It is shown only while there are picks.
 * @param {HTMLElement} host
 * @param {{ entries: Record<string, any>[], onOpen: () => void, onClear: () => void }} data
 */
export function renderTray(host, data) {
  host.hidden = !data.entries.length;
  host.replaceChildren(...buildTray(data));
}

/**
 * @param {HTMLElement} host
 * @param {Record<string, any>} entry
 * @param {Parameters<typeof buildDetailPane>[1]} context
 */
export function renderDetail(host, entry, context) {
  host.replaceChildren(buildDetailPane(entry, context));
}

/**
 * The main area shows one view. Each view builder receives the same data object.
 * @type {Readonly<Record<string, (data: Record<string, any>) => HTMLElement[]>>}
 */
const MAIN_VIEWS = Object.freeze({
  compare: (data) => [buildCompareView(data.entries, data.compare)],
  family: (data) => (data.family ? [buildFamilyView(data.family, data.shown, data.familyContext)] : []),
  overview: (data) => [buildOverview({
    ...data.overview,
    shown: data.shown,
    families: data.overview.familiesFor(data.shown),
  })],
  results: (data) => (data.shown.length
    ? [buildResults({ shown: data.shown, total: data.total, cardFor: data.cardFor, onShowFamilies: data.onClearAll })]
    : [buildEmptyResult(data.onClearAll)]),
});

/**
 * @param {HTMLElement} grid
 * @param {Record<string, any>} data
 */
export function renderMain(grid, data) {
  grid.replaceChildren(...MAIN_VIEWS[data.view](data));
}

/**
 * @param {Record<string, any>[]} entries
 * @param {Record<string, string>} modeLabels
 * @param {string|null} variant
 * @param {string|null} mode
 * @returns {string} the look as the user reads it, for example "Modern, light"
 */
export function lookName(entries, modeLabels, variant, mode) {
  let entry = entries.find((item) => canApply(item) && item.kind !== 'interface' && item.apply.variant === variant);
  let name = entry?.name ?? variant ?? '';
  let modeName = mode ? modeLabels[mode] : '';
  return modeName ? `${name}, ${modeName.toLowerCase()}` : name;
}

/**
 * The mode the use control and the mode buttons show: the chosen one, or the one in use, or the first.
 * @param {Record<string, any>} entry
 * @param {{ current: string|null, chosen: string|null, inUse: boolean }} state
 * @returns {string|null}
 */
export function modeFor(entry, state) {
  let modes = Array.isArray(entry.colourModes) ? entry.colourModes : [];
  if (!modes.length) return null;
  if (state.inUse && modes.includes(state.current)) return state.current;
  if (state.chosen && modes.includes(state.chosen)) return state.chosen;
  return modes.includes(state.current) ? state.current : modes[0];
}

/**
 * @param {{ notice: string|null, skipped: any[] }} catalog
 * @param {(key: string, params?: Record<string, string|number>) => string} translate
 * @returns {string|null} the notice text, or null when there is nothing to report
 */
export function noticeText(catalog, translate) {
  if (!catalog.notice && catalog.skipped.length === 0) return null;
  let text = {
    'manifest-unreadable': translate('themeGallery.noticeUnreadable'),
    'request-failed': translate('themeGallery.noticeRequestFailed'),
  }[catalog.notice];
  return text ?? translate('themeGallery.noticeSkipped', { count: catalog.skipped.length });
}
