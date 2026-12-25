import { familyKey, label, taskLabel } from './ThemeGalleryFacts.js';

/**
 * The family group: a heading, then one row per family in catalog order, families without entries are left out, a press opens the family view.
 * @param {{
 *   families: Record<string, any>[],
 *   entries: Record<string, any>[],
 *   familyMap: Map<string, Record<string, any>>,
 *   selected: string|null,
 *   onPick: (id: string) => void,
 * }} data
 * @returns {HTMLElement[]}
 */
export function buildFamilyList(data) {
  let { families, entries, familyMap, selected, onPick } = data;
  let heading = document.createElement('p');
  heading.className = 'tg-group-head';
  heading.textContent = label('filterFamily');
  /** @type {HTMLElement[]} */
  let rows = [heading];
  for (let family of families) {
    let count = entries.filter((entry) => familyKey(entry, familyMap) === family.id).length;
    if (count) rows.push(buildFamilyRow(family, count, selected === family.id, onPick));
  }
  return rows;
}

/**
 * @param {Record<string, any>} family
 * @param {number} count
 * @param {boolean} pressed
 * @param {(id: string) => void} onPick
 * @returns {HTMLButtonElement}
 */
function buildFamilyRow(family, count, pressed, onPick) {
  let button = document.createElement('button');
  button.type = 'button';
  button.className = 'tg-row';
  button.dataset.focusKey = `side-family:${family.id}`;
  button.setAttribute('aria-pressed', String(pressed));
  let text = document.createElement('span');
  text.className = 'tg-row-text';
  let task = taskLabel(family);
  if (task) {
    let number = document.createElement('b');
    number.className = 'tg-row-task';
    number.textContent = `${task} `;
    text.append(number);
  }
  text.append(family.name);
  let total = document.createElement('span');
  total.className = 'tg-count';
  total.textContent = String(count);
  button.append(text, total);
  button.addEventListener('click', () => onPick(family.id));
  return button;
}
