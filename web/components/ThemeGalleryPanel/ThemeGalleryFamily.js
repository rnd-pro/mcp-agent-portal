import { buildCard } from './ThemeGalleryView.js';
import { label, taskLabel, textOf } from './ThemeGalleryFacts.js';

/**
 * @param {Record<string, any>[]} entries
 * @returns {boolean}
 */
function hasInternal(entries) {
  return entries.some((entry) => entry.internal === true);
}

/**
 * @param {Record<string, any>} family
 * @returns {HTMLSpanElement}
 */
function familyNumber(family) {
  let task = taskLabel(family);
  let number = document.createElement('span');
  number.className = 'tg-sheet-task';
  number.textContent = task ?? '';
  return number;
}

/**
 * @param {Record<string, any>[]} concepts
 * @param {number} ready
 * @returns {string|null}
 */
function sheetNote(concepts, ready) {
  if (ready) {
    let key = concepts.length === 1 ? 'familyMixedOne' : 'familyMixed';
    return label(key, { concepts: concepts.length, ready });
  }
  return hasInternal(concepts) ? label('internal') : null;
}

/**
 * Concept sheet: lists every concept of one family that cannot be applied; ready looks are shown above.
 * @param {Record<string, any>} family
 * @param {Record<string, any>[]} concepts
 * @param {{ ready: number, selectedId: string|null, inUse: (entry: Record<string, any>) => boolean, pickedIds: string[], onSelect: (id: string) => void, onOpen: (id: string) => void }} context
 * @returns {HTMLElement}
 */
export function buildFamilySheet(family, concepts, context) {
  let sheet = document.createElement('section');
  sheet.className = 'tg-sheet';
  sheet.dataset.family = family.id;
  let head = document.createElement('div');
  head.className = 'tg-sheet-head';
  let title = document.createElement('h3');
  title.className = 'tg-section-head';
  title.textContent = family.name;
  head.append(familyNumber(family), title);
  let note = sheetNote(concepts, context.ready);
  if (note) {
    let dim = document.createElement('span');
    dim.className = 'tg-sheet-note';
    dim.textContent = note;
    head.append(dim);
  }
  let open = document.createElement('button');
  open.type = 'button';
  open.className = 'tg-button';
  open.dataset.focusKey = `family:${family.id}`;
  open.textContent = label('familyOpen');
  open.addEventListener('click', () => context.onOpen(family.id));
  head.append(open);
  let cards = document.createElement('div');
  cards.className = 'tg-cards';
  cards.toggleAttribute('data-pair', concepts.length < 3);
  cards.append(...concepts.map((entry) => buildCard(entry, { ...cardContext(entry, context, context.selectedId), sheet: true })));
  sheet.append(head, cards);
  return sheet;
}

/**
 * @param {Record<string, any>} entry
 * @param {{ inUse: (entry: Record<string, any>) => boolean, pickedIds: string[], onSelect: (id: string) => void }} context
 * @param {string|null} [selectedId]
 * @returns {{ inUse: boolean, selected: boolean, picked: boolean, onSelect: (id: string) => void }}
 */
export function cardContext(entry, context, selectedId = null) {
  return {
    inUse: context.inUse(entry),
    selected: entry.id === selectedId,
    picked: context.pickedIds.includes(entry.id),
    onSelect: context.onSelect,
  };
}

/**
 * The family view lists all shown entries of one family; its back control returns to the overview.
 * @param {Record<string, any>} family
 * @param {Record<string, any>[]} entries
 * @param {{ inUse: (entry: Record<string, any>) => boolean, pickedIds: string[], selectedId: string|null, onSelect: (id: string) => void, onBack: () => void }} context
 * @returns {HTMLElement}
 */
export function buildFamilyView(family, entries, context) {
  let view = document.createElement('section');
  view.className = 'tg-family-view';
  let head = document.createElement('div');
  head.className = 'tg-family-head';
  let block = document.createElement('div');
  block.className = 'tg-family-title';
  let title = document.createElement('h2');
  title.className = 'tg-family-name';
  title.textContent = family.name;
  let text = document.createElement('p');
  text.className = 'tg-sheet-text';
  text.textContent = textOf(family);
  block.append(title, text);
  if (hasInternal(entries)) {
    let internal = document.createElement('span');
    internal.className = 'tg-sheet-note';
    internal.textContent = label('internal');
    block.append(internal);
  }
  let back = document.createElement('button');
  back.type = 'button';
  back.className = 'tg-button';
  back.dataset.focusKey = 'family-back';
  back.textContent = label('familyBack');
  back.addEventListener('click', context.onBack);
  head.append(familyNumber(family), block, back);
  view.append(head);
  if (!entries.length) {
    let empty = document.createElement('p');
    empty.className = 'tg-empty';
    empty.textContent = label('familyEmpty');
    view.append(empty);
    return view;
  }
  let cards = document.createElement('div');
  cards.className = 'tg-cards';
  cards.append(...entries.map((entry) => buildCard(entry, { ...cardContext(entry, context, context.selectedId), text: true })));
  view.append(cards);
  return view;
}

/**
 * Related ideas are never themes: no use control, no comparison.
 * @param {Record<string, any>[]} ideas
 * @returns {HTMLElement|null}
 */
export function buildIdeas(ideas) {
  if (!ideas.length) return null;
  let section = document.createElement('section');
  section.className = 'tg-idea-block';
  for (let idea of ideas) {
    let head = document.createElement('h3');
    head.className = 'tg-idea-head';
    let task = taskLabel(idea);
    if (task) {
      let number = document.createElement('b');
      number.textContent = `${task} `;
      head.append(number);
    }
    head.append(`${idea.name}, ${label('ideaKind')}`);
    let text = document.createElement('p');
    text.className = 'tg-sheet-text';
    text.textContent = textOf(idea);
    section.append(head, text);
  }
  return section;
}
