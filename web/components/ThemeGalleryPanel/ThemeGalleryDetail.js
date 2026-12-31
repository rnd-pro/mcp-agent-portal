import { canApply } from '../../common/theme-gallery-apply.js';
import { buildPicture } from './ThemeGalleryPicture.js';
import {
  changesWord,
  isInstalledInterface,
  label,
  hasPicture,
  pictureUrl,
  textOf,
  undecidedModesWord,
} from './ThemeGalleryFacts.js';
import { buildState } from './ThemeGalleryView.js';
import { barButton } from './ThemeGalleryBars.js';
import { buildInterfaceActions } from './ThemeGalleryInterface.js';

/**
 * @param {string} title
 * @param {Node|string} value
 * @returns {HTMLDivElement}
 */
function factRow(title, value) {
  let row = document.createElement('div');
  row.className = 'tg-fact';
  let term = document.createElement('dt');
  term.textContent = title;
  let text = document.createElement('dd');
  if (typeof value === 'string') text.textContent = value;
  else text.append(value);
  row.append(term, text);
  return row;
}

/**
 * @param {Record<string, any>} entry
 * @param {{ close: () => void, inUse: boolean }} context
 * @returns {HTMLDivElement}
 */
function buildHead(entry, context) {
  let head = document.createElement('div');
  head.className = 'tg-detail-head';
  let close = barButton('×', 'detail-close', context.close, 'tg-button tg-icon-button');
  close.setAttribute('aria-label', label('closeDetails'));
  head.append(buildState(entry, context.inUse), close);
  return head;
}

/**
 * Colour modes for a usable look. On the look in use a click switches at once; on another look it only chooses.
 * @param {Record<string, any>} entry
 * @param {{ mode: string|null, modeLabels: Record<string, string>, onMode: (mode: string) => void }} context
 * @returns {HTMLDivElement}
 */
function buildModes(entry, context) {
  let row = document.createElement('div');
  row.className = 'tg-mode-row';
  let title = document.createElement('span');
  title.className = 'tg-mode-label';
  title.textContent = label('colourMode');
  let group = document.createElement('div');
  group.className = 'tg-segment';
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', label('colourMode'));
  for (let mode of entry.colourModes) {
    let button = document.createElement('button');
    button.type = 'button';
    button.className = 'tg-segment-button';
    button.dataset.focusKey = `mode:${mode}`;
    button.setAttribute('aria-pressed', String(mode === context.mode));
    button.textContent = context.modeLabels[mode];
    button.addEventListener('click', () => context.onMode(mode));
    group.append(button);
  }
  row.append(title, group);
  return row;
}

/**
 * @param {Record<string, any>} entry
 * @returns {HTMLDivElement}
 */
function buildOptions(entry) {
  let list = document.createElement('div');
  list.className = 'tg-options';
  for (let option of entry.options ?? []) {
    let row = document.createElement('div');
    row.className = 'tg-option-row';
    let name = document.createElement('span');
    name.className = 'tg-option-label';
    name.textContent = option.label;
    let values = document.createElement('span');
    values.className = 'tg-option-values';
    values.textContent = option.values.join(` ${label('or')} `);
    row.append(name, values);
    list.append(row);
  }
  return list;
}

/**
 * @param {Record<string, any>} entry
 * @param {{ inUse: boolean, picked: boolean, mode: string|null, onPick: (id: string) => void, onApply: (mode: string|null) => void, onAdjust: () => void }} context
 * @returns {HTMLDivElement}
 */
function buildActions(entry, context) {
  let actions = document.createElement('div');
  actions.className = 'tg-actions';
  if (canApply(entry) && !context.inUse) {
    actions.append(barButton(label('useName', { name: entry.name }), `apply:${entry.id}`, () => context.onApply(context.mode), 'tg-button tg-button-primary'));
  }
  if (canApply(entry) && context.inUse) {
    actions.append(barButton(label('adjustColours'), 'adjust', context.onAdjust));
  }
  actions.append(barButton(label(context.picked ? 'unpick' : 'pick'), `pick:${entry.id}`, () => context.onPick(entry.id)));
  if (entry.preview) {
    let link = document.createElement('a');
    link.className = 'tg-button';
    link.href = entry.preview;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = label('preview');
    actions.append(link);
  }
  return actions;
}

/**
 * A concept cannot be applied. Its box says so and names the task the picture comes from.
 * @param {Record<string, any>} entry
 * @param {string|null} task
 * @returns {HTMLDivElement}
 */
function buildConceptBox(entry, task) {
  let box = document.createElement('div');
  box.className = 'tg-concept';
  let lead = document.createElement('strong');
  lead.textContent = label('conceptLead');
  let what = label(hasPicture(entry) ? 'whatPicture' : 'whatDesign');
  let note = document.createElement('p');
  note.className = 'tg-sheet-text';
  note.textContent = task ? label('conceptNoteTask', { what, task }) : label('conceptNote', { what });
  box.append(lead, note);
  return box;
}

/**
 * @param {Record<string, any>} entry
 * @param {{ family: string, task: string|null }} context
 * @returns {HTMLDListElement}
 */
function buildFacts(entry, context) {
  let facts = document.createElement('dl');
  facts.className = 'tg-facts';
  facts.append(factRow(label('rowFamily'), context.family));
  if (context.task) {
    let number = document.createElement('b');
    number.textContent = context.task;
    facts.append(factRow(label('designTask'), number));
  }
  facts.append(factRow(label('whatChanges'), changesWord(entry)));
  if (!Array.isArray(entry.colourModes) || !entry.colourModes.length) {
    facts.append(factRow(label('colourModes'), undecidedModesWord(entry)));
  }
  if (entry.internal) facts.append(factRow(label('sourceLabel'), label('internal')));
  return facts;
}

/**
 * @param {Record<string, any>} entry
 * @returns {HTMLDivElement}
 */
function buildExtraPictures(entry) {
  let row = document.createElement('div');
  row.className = 'tg-extra-pictures';
  (entry.pictures ?? []).forEach((ref, index) => {
    if (!pictureUrl(entry, index + 1)) return;
    let figure = document.createElement('figure');
    figure.className = 'tg-extra';
    let caption = document.createElement('figcaption');
    caption.textContent = ref.label || entry.name;
    figure.append(buildPicture(entry, { index: index + 1, alt: ref.label || entry.name }), caption);
    row.append(figure);
  });
  return row;
}

/**
 * The detail column for one entry, in the order of the concept board.
 * @param {Record<string, any>} entry
 * @param {{ close: () => void, inUse: boolean, family: string, task: string|null, picked: boolean, mode: string|null, modeLabels: Record<string, string>, onMode: (mode: string) => void, onApply: (mode: string|null) => void, onPick: (id: string) => void, onAdjust: () => void, interface: import('./ThemeGalleryInterface.js').InterfaceContext }} context
 * @returns {DocumentFragment}
 */
export function buildDetailPane(entry, context) {
  let fragment = document.createDocumentFragment();
  let picture = buildPicture(entry, { alt: entry.thumbnail?.alt, mode: context.mode });
  picture.classList.add('tg-detail-picture');
  let title = document.createElement('h2');
  title.className = 'tg-detail-title';
  title.textContent = entry.name;
  let text = document.createElement('p');
  text.className = 'tg-detail-text';
  text.textContent = textOf(entry);
  fragment.append(buildHead(entry, context), picture, title, text);
  if (isInstalledInterface(entry)) {
    fragment.append(buildInterfaceActions(entry, context.interface), buildFacts(entry, context), buildExtraPictures(entry));
    return fragment;
  }
  if (canApply(entry)) fragment.append(buildModes(entry, context));
  if (entry.options?.length) fragment.append(buildOptions(entry));
  if (canApply(entry)) {
    fragment.append(buildActions(entry, context));
  } else {
    fragment.append(buildConceptBox(entry, context.task), buildActions(entry, context));
  }
  fragment.append(buildFacts(entry, context), buildExtraPictures(entry));
  return fragment;
}
