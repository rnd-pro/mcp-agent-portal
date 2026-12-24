// The row a Google Sheets tracker gets from the app: where it goes, its number, and what it takes from the free row and
// the task rows above.
import { spills } from './google-sheets-values.js';
import { columnLetter, quoteSheet } from './google-sheets-transports.js';
import { placedWarnings, planRowTemplate, withValues } from './row-template.js';
import { RowChangedError } from './task-sources.js';

// Someone put a value in the cell. An unticked checkbox reads as false on rows nobody has filled.
const isFilled = cell => cell?.value !== undefined && cell.value !== false && String(cell.value).trim() !== '';

/** A row could not be added: the sheet's columns do not allow it. Nothing was written. */
export class RowAppendError extends Error {
  /**
   * @param {'missing_fields'|'formula_column'} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// A Task # as the sheet shows it, also with the thousands separators of its number format.
const TASK_NUMBER = /^#?(\d+|\d{1,3}([.,'’\s]\d{3})+)$/;

/**
 * The row after the last one a person or a queue filled. Formula cells do not fill a row, so a column with formulas
 * prepared far below the tasks does not move it.
 * @param {import('./google-sheets-transports.js').SheetBlock} block the whole tab
 * @param {number} headerRow
 */
function freeRow(block, headerRow) {
  let last = block.rows.findLastIndex(cells => cells.some(isFilled));
  return Math.max(headerRow, block.row + last) + 1;
}

// The number column is optional: a sheet without it gets no number. A Task # the sheet computes by formula, or one copied
// from a task row, is the sheet's own numbering, so the app writes none.
function numberedRow({ columns, numberField, patch, computed, formulas }) {
  let column = columns.get(numberField);
  return Boolean(numberField) && column !== undefined && !Object.hasOwn(patch, numberField)
    && !computed.has(column) && !formulas.some(item => item.column === column);
}

function assertWritable(values, { columns, computed }) {
  let formulas = Object.keys(values).filter(name => computed.has(columns.get(name)));
  if (formulas.length) {
    throw new RowAppendError('formula_column', `The tracker sheet computes ${formulas.join(', ')} by formula, so no row can be added.`);
  }
}

/**
 * The cells of the free row an append starts from: its own values, formulas, formats and choice lists.
 * @param {{ rows: Array<Array<object>> }|null} prepared the free row, read with its formats
 * @returns {Array<object>}
 */
function preparedCells(prepared) {
  return [...(prepared?.rows[0] ?? [])].map(({ value, formula, format, validation }) => ({
    // An unticked checkbox is the only value a free row holds.
    value,
    formula,
    format,
    validation,
  }));
}

/**
 * The formulas that may fill cells down to `row`, one per column at most: an array stops at the first cell with
 * content of its own. An array that such a cell broke (#REF!) keeps its column.
 * @param {import('./google-sheets-transports.js').SheetBlock} block the whole tab
 * @param {number} headerRow
 * @param {number} row
 * @returns {{ row: number, column: number }[]}
 */
function openArrays(block, headerRow, row) {
  let found = new Map();
  for (let at = headerRow; at < row; at += 1) {
    (block.rows[at - block.row] ?? []).forEach((cell, index) => {
      let column = block.column + index;
      if (spills(cell)) {
        found.set(column, {
          row: at,
          column,
          broken: cell.error === 'REF',
        });
      } else if ((cell.formula || isFilled(cell)) && !found.get(column)?.broken) {
        found.delete(column);
      }
    });
  }
  return [...found.values()];
}

/**
 * @param {object} deps
 * @param {import('./google-sheets-transports.js').SheetsTransport} deps.transport one that reads cells and inserts rows
 * @param {string} deps.sheet the tracker tab
 * @param {string} deps.historySheet '' for none
 * @param {number} deps.headerRow
 * @param {() => Promise<Map<string, number>>} deps.readColumns the columns of the tracker tab by header name
 * @param {(range?: string) => Promise<{ rows: import('./task-sources.js').TrackerRow[] }>} deps.readTable
 * @param {() => Promise<boolean>} deps.lacksHistoryTab
 * @param {(patch: object) => Promise<string|null>} deps.timeZoneFor
 * @returns {import('./task-sources.js').TrackerTaskSource['appendRow']}
 */
export function createRowAppend({ transport, sheet, historySheet, headerRow, readColumns, readTable, lacksHistoryTab, timeZoneFor }) {
  let tab = quoteSheet(sheet);

  // The columns whose cell in the free row a formula computes: its own formula, a value filled in from elsewhere, or
  // an array above that may still grow, with the columns beside it that it fills. `prepared` is the free row itself.
  async function freeRowCells(arrays, row, rowCount) {
    let rows = [...new Set(arrays.map(array => array.row).concat(row <= rowCount ? row : []))];
    if (!rows.length) return { computed: new Set(), prepared: null };
    let { blocks } = await transport.readCells(rows.map(number => `${tab}!${number}:${number}`), { computed: true });
    let cellsOf = number => blocks.find(block => block.row === number);
    let target = cellsOf(row);
    let changed = target?.rows[0]?.findIndex(isFilled) ?? -1;
    if (changed !== -1) throw new RowChangedError(String(row), columnLetter(target.column + changed));
    let columns = new Set();
    target?.rows[0]?.forEach((cell, index) => {
      if (cell.formula || cell.computed) columns.add(target.column + index);
    });
    for (let array of arrays) {
      columns.add(array.column);
      let beside = cellsOf(array.row);
      let column = array.column + 1;
      while (beside?.rows[0]?.[column - beside.column]?.computed) {
        columns.add(column);
        column += 1;
      }
    }
    return {
      computed: columns,
      prepared: target ?? null,
    };
  }

  /**
   * The number after the highest Task # on either tab, read as a number with or without a leading `#` or
   * thousands separators. A history tab that exists but cannot be read stops the append: a number reused from a
   * partial read would collide.
   * @param {string} idField the Task ID column; only rows that hold one count
   * @param {string} numberField
   * @returns {Promise<number>}
   */
  async function nextTaskNumber(idField, numberField) {
    let tabs = [readTable()];
    if (historySheet && !await lacksHistoryTab()) tabs.push(readTable(quoteSheet(historySheet)));
    let numbers = (await Promise.all(tabs)).flatMap(({ rows }) => rows
      .filter(item => String(item.fields[idField] ?? '').trim())
      .map(item => String(item.fields[numberField] ?? '').trim()));
    return Math.max(0, ...numbers.filter(text => TASK_NUMBER.test(text)).map(text => Number(text.replace(/\D/g, '')))) + 1;
  }

  // The new row is read back by its number and checked; a mismatch is reported, never repaired.
  async function placedAfterInsert(check) {
    let { blocks: [placed] } = await transport.readCells([`${tab}!${check.row}:${check.row}`], { computed: true });
    return placedWarnings({ ...check, placed });
  }

  // The row is inserted, never written over a present one: rows that moved since the read are pushed down. What the
  // free row was prepared with (formulas, formats, validation) goes into the new row, and what it lacks comes from the
  // nearest task row above that has it. With `numberField` the new row takes the next numeric Task # unless the patch
  // names one or the sheet computes it by formula.
  return async function appendRow(patch, idField, numberField = '') {
    let zone = await timeZoneFor(patch);
    let columns = await readColumns();
    let missing = Object.keys(patch).filter(name => !columns.has(name));
    if (missing.length) {
      throw new RowAppendError('missing_fields', `The tracker sheet has no ${missing.join(', ')} column in header row ${headerRow}.`);
    }
    let { sheetId, rowCount, blocks: [block] } = await transport.readCells([tab], { computed: true });
    let idIndex = columns.get(idField) - block.column;
    let held = block.rows.findIndex((cells, index) => block.row + index > headerRow
      && String(cells[idIndex]?.value ?? '').trim() === String(patch[idField]).trim());
    if (held !== -1) {
      return {
        rowKey: String(block.row + held),
        created: false,
        warnings: [],
      };
    }
    let row = freeRow(block, headerRow);
    let { computed, prepared } = await freeRowCells(openArrays(block, headerRow, row), row, rowCount);
    let base = prepared?.column ?? 1;
    let template = planRowTemplate({
      block,
      headerRow,
      columns,
      idField,
      row,
      base,
      cells: preparedCells(prepared),
      computed,
      patchNames: Object.keys(patch),
    });
    let values = numberedRow({ columns, numberField, patch, computed, formulas: template.formulas })
      ? { ...patch, [numberField]: await nextTaskNumber(idField, numberField) }
      : patch;
    assertWritable(values, { columns, computed });
    await transport.insertRow({
      sheetId,
      row,
      column: base,
      cells: withValues(template.cells, values, { columns, base, zone }),
      prepared: Boolean(prepared),
      formulas: template.formulas,
    });
    let warnings = await placedAfterInsert({ row, idColumn: columns.get(idField), id: patch[idField], formulas: template.formulas, supplied: template.supplied });
    for (let warning of warnings) console.warn(`[tracker-queue] ${warning}`);
    return {
      rowKey: String(row),
      created: true,
      warnings,
    };
  };
}
