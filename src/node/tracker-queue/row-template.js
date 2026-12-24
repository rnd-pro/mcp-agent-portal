import { sheetCellValue, sheetNumberFormat, spills } from './google-sheets-values.js';

// The template of a row the app adds: what the free row lacks in formats, choice lists and formulas is taken from the
// nearest task row above that has that part. Pure: the caller reads the tab once and performs the write.
const QUOTED_TEXT = /"[^"]*"/g;
// A cell reference as written; an absolute row (A$5) is not matched as a relative one.
const REFERENCE = /(?<![\w$])(\$?)([A-Z]{1,3})(\$?)(\d+)(?![\w(])/g;

/**
 * Whether a formula refers to its own row through a relative row reference.
 * @param {string} formula
 * @param {number} row
 * @returns {boolean}
 */
export function refersToOwnRow(formula, row) {
  return [...formula.replace(QUOTED_TEXT, '').matchAll(REFERENCE)].some(match => !match[3] && Number(match[4]) === row);
}

function cellAt(block, row, column) {
  return block?.rows[row - block.row]?.[column - block.column];
}

function nearest(rows, pick) {
  for (let row of rows) {
    let found = pick(row);
    if (found) return { row, value: found };
  }
  return null;
}

function formatOf(cell) {
  return cell?.format && Object.keys(cell.format).length ? cell.format : null;
}

/**
 * @param {object} deps
 * @param {import('./google-sheets-transports.js').SheetBlock} deps.block the whole tab, with formats and formulas
 * @param {number} deps.headerRow
 * @param {Map<string, number>} deps.columns
 * @param {string} deps.idField
 * @param {number} deps.row the row being added
 * @param {number} deps.base the column the cells start at
 * @param {Array<object>} deps.cells the free row's cells, from `base`
 * @param {Set<number>} deps.computed columns the free row computes: its own formulas and array fills
 * @param {string[]} deps.patchNames the columns the append writes values into
 * @returns {{ cells: Array<object>, formulas: Array<{ column: number, sourceRow: number }>, supplied: boolean }}
 */
export function planRowTemplate({ block, headerRow, columns, idField, row, base, cells, computed, patchNames }) {
  let taskRows = taskRowsAbove(block, headerRow, row, columns.get(idField));
  let filled = [...cells];
  let formulas = [];
  let supplied = cells.some(cell => formatOf(cell) || cell?.validation || cell?.formula);
  let last = Math.max(base, ...columns.values());
  for (let column = base; column <= last; column += 1) {
    let index = column - base;
    let own = { ...filled[index] };
    let found = sourcesOf({ block, taskRows, column, own, copies: may(column, own, computed, patchNames, columns) });
    let format = formatFor(own, found);
    if (format) own.format = format;
    if (found.validation) own.validation = found.validation.value;
    filled[index] = own;
    if (found.formula) formulas.push({ column, sourceRow: found.formula.row });
    supplied = supplied || Boolean(found.base || found.number || found.validation || found.formula);
  }
  return {
    cells: filled,
    formulas,
    supplied,
  };
}

function taskRowsAbove(block, headerRow, row, idColumn) {
  let rows = [];
  for (let at = row - 1; at > headerRow; at -= 1) {
    if (String(cellAt(block, at, idColumn)?.value ?? '').trim()) rows.push(at);
  }
  return rows;
}

// The nearest task row above that has each part the new cell lacks. The base formatting and the number format are
// looked up apart: a cell with only wrap or a background still has no number format of its own.
function sourcesOf({ block, taskRows, column, own, copies }) {
  return {
    base: formatOf(own) ? null : nearest(taskRows, at => formatOf(cellAt(block, at, column))),
    number: own.format?.numberFormat ? null : nearest(taskRows, at => cellAt(block, at, column)?.format?.numberFormat),
    validation: own.validation ? null : nearest(taskRows, at => cellAt(block, at, column)?.validation),
    formula: copies ? nearest(taskRows, at => copyableFormula(cellAt(block, at, column), at)) : null,
  };
}

// The cell's own formatting, or the nearest task row's; its number format is the own one, or the nearest task row's.
// Only the number format is taken over from a row that is not the base. A new object: the block that was read stays.
function formatFor(own, found) {
  let base = formatOf(own) ?? found.base?.value ?? null;
  let numberFormat = own.format?.numberFormat ?? found.number?.value ?? null;
  if (!base && !numberFormat) return null;
  return {
    ...base,
    ...(numberFormat ? { numberFormat } : {}),
  };
}

function copyableFormula(cell, row) {
  return cell?.formula && !spills(cell) && refersToOwnRow(cell.formula, row) ? cell.formula : null;
}

// A formula is copied only where the free row has none, no array fills the cell, and the patch writes no value there.
function may(column, own, computed, patchNames, columns) {
  if (own?.formula || computed.has(column)) return false;
  return !patchNames.includes(columnNameOf(columns, column));
}

function columnNameOf(columns, column) {
  return [...columns].find(([, index]) => index === column)?.[0];
}

/** A progress or time value; its cell takes a number format when it has none. */
export const isTimed = value => typeof value === 'object' && value !== null;

/**
 * The cells of the new row with the values the patch writes into them.
 * @param {Array<object>} cells the template cells, from `base`
 * @param {Record<string, unknown>} values
 * @param {{ columns: Map<string, number>, base: number, zone: string }} context
 * @returns {Array<object>}
 */
export function withValues(cells, values, { columns, base, zone }) {
  let filled = [...cells];
  for (let [name, value] of Object.entries(values)) {
    let index = columns.get(name) - base;
    while (filled.length <= index) filled.push({});
    let format = filled[index].format;
    filled[index] = {
      ...filled[index],
      value: sheetCellValue(value, zone),
      // A progress or time cell the template left without a format shows its value as a plain number.
      ...(isTimed(value) && !format?.numberFormat ? { format: { ...format, numberFormat: sheetNumberFormat(value) } } : {}),
    };
  }
  return filled;
}

/**
 * What the row looks like after the insert: a warning when the row is not the one written, or a copied formula is
 * missing, or no template existed. Nothing is repaired.
 * @param {{ placed?: { column: number, rows: Array<Array<{ value?: unknown, formula?: string }>> }, row: number,
 *   idColumn: number, id: unknown, formulas: Array<{ column: number }>, supplied: boolean }} check
 * @returns {string[]}
 */
export function placedWarnings({ placed, row, idColumn, id, formulas, supplied }) {
  let warnings = [];
  if (!supplied) warnings.push(`row ${row} was added without formats, choice lists or formulas: no free row or task row above holds any`);
  let cellOf = column => placed?.rows[0]?.[column - placed.column];
  if (String(cellOf(idColumn)?.value ?? '').trim() !== String(id).trim()) {
    warnings.push(`row ${row} does not hold Task ID ${id} after the insert; it was moved by another writer and is not checked`);
    return warnings;
  }
  for (let { column } of formulas) {
    if (!cellOf(column)?.formula) warnings.push(`row ${row} has no formula in column ${column} after the insert`);
  }
  return warnings;
}
