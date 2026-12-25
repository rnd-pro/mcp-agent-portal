import { canApply } from '../../common/theme-gallery-apply.js';
import { buildPicture } from './ThemeGalleryPicture.js';
import {
  changesWord,
  label,
  modesCell,
  optionsWord,
  stateWord,
  taskLabel,
  textOf,
} from './ThemeGalleryFacts.js';

/**
 * @param {string} title
 * @param {(Node|string)[]} cells
 * @returns {HTMLTableRowElement}
 */
function row(title, cells) {
  let tr = document.createElement('tr');
  let head = document.createElement('th');
  head.scope = 'row';
  head.textContent = title;
  tr.append(head, ...cells.map((cell) => {
    let td = document.createElement('td');
    if (typeof cell === 'string') td.textContent = cell;
    else td.append(cell);
    return td;
  }));
  return tr;
}

/**
 * The family cell: the design task in bold before the family name.
 * @param {Record<string, any>} entry
 * @param {Map<string, Record<string, any>>} families
 * @returns {HTMLElement}
 */
function familyCell(entry, families) {
  let family = families.get(entry.family);
  let cell = document.createElement('span');
  let task = taskLabel(family);
  if (task) {
    let number = document.createElement('b');
    number.textContent = `${task} `;
    cell.append(number);
  }
  cell.append(family?.name ?? label('other'));
  return cell;
}

/**
 * The column header holds the picture and the name, the theme row of the comparison.
 * @param {Record<string, any>} entry
 * @returns {HTMLTableCellElement}
 */
function headCell(entry) {
  let th = document.createElement('th');
  th.scope = 'col';
  th.append(buildPicture(entry, { alt: entry.thumbnail?.alt }));
  let name = document.createElement('span');
  name.className = 'tg-compare-name';
  name.textContent = entry.name;
  th.append(name);
  return th;
}

/**
 * @param {Record<string, any>} entry
 * @param {{ inUse: (entry: Record<string, any>) => boolean, onApply: (entry: Record<string, any>) => void, onPick: (id: string) => void }} context
 * @returns {HTMLDivElement}
 */
function actionsCell(entry, context) {
  let cell = document.createElement('div');
  cell.className = 'tg-actions';
  if (canApply(entry) && !context.inUse(entry)) {
    let use = document.createElement('button');
    use.type = 'button';
    use.className = 'tg-button tg-button-primary';
    use.dataset.focusKey = `apply:${entry.id}`;
    use.textContent = label('useName', { name: entry.name });
    use.addEventListener('click', () => context.onApply(entry));
    cell.append(use);
  }
  if (entry.preview) {
    let link = document.createElement('a');
    link.className = 'tg-button';
    link.href = entry.preview;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = label('preview');
    cell.append(link);
  }
  let remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'tg-button';
  remove.dataset.focusKey = `pick:${entry.id}`;
  remove.textContent = label('remove');
  remove.addEventListener('click', () => context.onPick(entry.id));
  cell.append(remove);
  return cell;
}

/**
 * The comparison shows the picked entries side by side. Use appears only where the Portal can apply the entry.
 * @param {Record<string, any>[]} entries
 * @param {{ families: Map<string, Record<string, any>>, inUse: (entry: Record<string, any>) => boolean, onApply: (entry: Record<string, any>) => void, onPick: (id: string) => void }} context
 * @returns {HTMLTableElement}
 */
export function buildCompare(entries, context) {
  let table = document.createElement('table');
  table.className = 'tg-compare';
  let corner = document.createElement('th');
  corner.scope = 'col';
  let headRow = document.createElement('tr');
  headRow.append(corner, ...entries.map(headCell));
  let thead = document.createElement('thead');
  thead.append(headRow);
  let body = document.createElement('tbody');
  body.append(
    row(label('rowState'), entries.map((entry) => stateWord(entry, context.inUse(entry)))),
    row(label('rowFamily'), entries.map((entry) => familyCell(entry, context.families))),
    row(label('rowIdea'), entries.map(textOf)),
    row(label('rowChanges'), entries.map(changesWord)),
    row(label('rowModes'), entries.map(modesCell)),
    row(label('rowOptions'), entries.map(optionsWord)),
    row('', entries.map((entry) => actionsCell(entry, context))),
  );
  table.append(thead, body);
  return table;
}
