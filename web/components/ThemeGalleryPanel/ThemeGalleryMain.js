import { tPortal } from '../../common/localization.js';
import { canApply } from '../../common/theme-gallery-apply.js';
import { buildCard } from './ThemeGalleryView.js';
import { buildFamilySheet } from './ThemeGalleryFamily.js';
import { buildCompare } from './ThemeGalleryCompare.js';
import { familyKey, isConcept, isPendingInterface, label } from './ThemeGalleryFacts.js';

/**
 * @param {Record<string, any>[]} ready
 * @param {(entry: Record<string, any>) => any} cardContext
 * @returns {HTMLElement}
 */
function buildReadySection(ready, cardContext) {
  let section = document.createElement('section');
  section.className = 'tg-ready';
  section.toggleAttribute('data-more', ready.length > 3);
  let head = document.createElement('div');
  head.className = 'tg-ready-head';
  let title = document.createElement('h2');
  title.className = 'tg-gallery-title';
  title.textContent = tPortal('themeGallery.readySection');
  let note = document.createElement('p');
  note.className = 'tg-sheet-text';
  note.textContent = tPortal('themeGallery.readyNote');
  head.append(title, note);
  section.append(head, ...ready.map((entry) => buildCard(entry, { ...cardContext(entry), inline: true })));
  return section;
}

/**
 * Installed interface themes that wait for approval. They are shown apart from the concepts.
 * @param {Record<string, any>[]} pending
 * @param {(entry: Record<string, any>) => any} cardContext
 * @returns {HTMLElement}
 */
function buildPendingSection(pending, cardContext) {
  let section = document.createElement('section');
  section.className = 'tg-pending';
  let head = document.createElement('div');
  head.className = 'tg-ready-head';
  let title = document.createElement('h2');
  title.className = 'tg-gallery-title';
  title.textContent = label('pendingSection');
  let note = document.createElement('p');
  note.className = 'tg-sheet-text';
  note.textContent = label('pendingNote');
  head.append(title, note);
  let cards = document.createElement('div');
  cards.className = 'tg-cards';
  cards.append(...pending.map((entry) => buildCard(entry, { ...cardContext(entry), inline: true })));
  section.append(head, cards);
  return section;
}

/**
 * @param {number} count
 * @returns {HTMLElement}
 */
function buildBoardHead(count) {
  let head = document.createElement('div');
  head.className = 'tg-board-head';
  let title = document.createElement('h2');
  title.className = 'tg-gallery-title';
  title.textContent = tPortal('themeGallery.boardSection');
  let note = document.createElement('p');
  note.className = 'tg-sheet-text';
  note.textContent = count === 1 ? label('boardNoteOne') : label('boardNote', { count });
  head.append(title, note);
  return head;
}

/**
 * Overview of direction A: ready looks first, then one sheet per family that holds concepts only.
 * @param {{
 *   shown: Record<string, any>[],
 *   families: Record<string, any>[],
 *   allFamilies: Map<string, Record<string, any>>,
 *   cardContext: (entry: Record<string, any>) => any,
 *   context: any,
 *   selectedId: string|null,
 *   onOpenFamily: (id: string) => void,
 * }} data
 * @returns {HTMLElement}
 */
export function buildOverview(data) {
  let { shown, families, allFamilies, cardContext, context, selectedId, onOpenFamily } = data;
  let overview = document.createElement('div');
  overview.className = 'tg-overview';
  let ready = shown.filter(canApply);
  if (ready.length) overview.append(buildReadySection(ready, cardContext));
  let pending = shown.filter(isPendingInterface);
  if (pending.length) overview.append(buildPendingSection(pending, cardContext));
  let concepts = shown.filter(isConcept);
  if (!concepts.length) return overview;
  overview.append(buildBoardHead(concepts.length));
  let sheets = document.createElement('div');
  sheets.className = 'tg-sheets';
  for (let family of families) {
    let inFamily = (entry) => familyKey(entry, allFamilies) === family.id;
    let familyConcepts = concepts.filter(inFamily);
    if (!familyConcepts.length) continue;
    let readyCount = shown.filter(inFamily).filter(canApply).length;
    sheets.append(buildFamilySheet(family, familyConcepts, {
      ...context,
      ready: readyCount,
      selectedId,
      onOpen: onOpenFamily,
    }));
  }
  overview.append(sheets);
  return overview;
}

/**
 * @param {Record<string, any>[]} entries
 * @param {{
 *   families: Map<string, Record<string, any>>,
 *   inUse: (entry: Record<string, any>) => boolean,
 *   onApply: (entry: Record<string, any>) => void,
 *   onPick: (id: string) => void,
 *   onClose: () => void,
 * }} data
 * @returns {HTMLElement}
 */
export function buildCompareView(entries, data) {
  let { families, inUse, onApply, onPick, onClose } = data;
  let wrap = document.createElement('section');
  wrap.className = 'tg-compare-view';
  let head = document.createElement('div');
  head.className = 'tg-sheet-head';
  let title = document.createElement('h2');
  title.className = 'tg-gallery-title';
  title.textContent = label('compareN', { count: entries.length });
  let close = document.createElement('button');
  close.type = 'button';
  close.className = 'tg-button';
  close.dataset.focusKey = 'compare-close';
  close.textContent = label('compareBack');
  close.addEventListener('click', onClose);
  head.append(title, close);
  wrap.append(head, buildCompare(entries, { families, inUse, onApply, onPick }));
  return wrap;
}

/**
 * Matches of a search or of filters: one flat grid in catalog order.
 * @param {{
 *   shown: Record<string, any>[],
 *   total: number,
 *   cardFor: (entry: Record<string, any>) => any,
 *   onShowFamilies: () => void,
 * }} data
 * @returns {HTMLElement}
 */
export function buildResults(data) {
  let { shown, total, cardFor, onShowFamilies } = data;
  let wrap = document.createElement('section');
  wrap.className = 'tg-results';
  let head = document.createElement('div');
  head.className = 'tg-results-head';
  let status = document.createElement('div');
  status.setAttribute('role', 'status');
  let title = document.createElement('h2');
  title.className = 'tg-gallery-title';
  title.textContent = label('results', { shown: shown.length, total, ready: shown.filter(canApply).length });
  status.append(title);
  let show = document.createElement('button');
  show.type = 'button';
  show.className = 'tg-button';
  show.dataset.focusKey = 'show-families';
  show.textContent = label('showFamilies');
  show.addEventListener('click', onShowFamilies);
  head.append(status, show);
  let grid = document.createElement('div');
  grid.className = 'tg-result-grid';
  grid.append(...shown.map((entry) => buildCard(entry, cardFor(entry))));
  wrap.append(head, grid);
  return wrap;
}

/**
 * @param {() => void} onClear
 * @returns {HTMLElement}
 */
export function buildEmptyResult(onClear) {
  let wrap = document.createElement('div');
  wrap.className = 'tg-empty-result';
  let text = document.createElement('p');
  text.className = 'tg-empty';
  text.textContent = tPortal('themeGallery.empty');
  let clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'tg-button';
  clear.dataset.focusKey = 'empty-clear';
  clear.textContent = label('emptyClear');
  clear.addEventListener('click', onClear);
  wrap.append(text, clear);
  return wrap;
}
