// Moves one task row between the task tab and the history tab of a spreadsheet, in one request that Google applies
// whole or not at all. Sheets addresses rows by number, so the caller saves the rows a shift could hit before it and
// compares both tabs after it.
import { isDeepStrictEqual } from 'node:util';

import { columnLetter, isRefused, quoteSheet } from './google-sheets-transports.js';
import { spills } from './google-sheets-values.js';

const WRITTEN_PARTS = [
  'userEnteredValue',
  'userEnteredFormat',
  'dataValidation',
  'note',
  'textFormatRuns',
  'chipRuns',
];
const COMPARED_PARTS = [
  'formattedValue',
  ...WRITTEN_PARTS,
];
const SHEET_FIELDS = `sheets(properties(sheetId,title,gridProperties(columnCount)),data(startRow,rowData(values(${COMPARED_PARTS.join(',')}))))`;
// What a formula may hold beside references to its own row: texts, and fixed cells or whole columns of another tab.
const HARMLESS = /"[^"]*"|(?:'[^']*'|[\w.]+)!(?:\$?[A-Z]{1,3}\$\d+(?::\$?[A-Z]{1,3}\$\d+)?|\$?[A-Z]{1,3}:\$?[A-Z]{1,3})(?![\w$(:])/g;
const WHOLE_ROWS = /(?<![\w$.])\$?\d+:\$?\d+/;
const OPEN_COLUMNS = /(?<![\w$.])\$?[A-Z]{1,3}\$?\d*:\$?[A-Z]{1,3}(?![\w$(])/;
const CELL_ROW = /(?<![\w.$])\$?[A-Z]{1,3}(\$?)(\d+)(?![\w(])/g;

/** @typedef {{ row: number, cells: string[], stored: object[], beside?: boolean }} SheetRow `cells` as displayed,
 *   `stored` as Sheets describes them, `beside`: it has a text or a note beside the header columns */
/** @typedef {{ sheetId: number, columns?: number, header: string[], rows: SheetRow[], filling: string|null }} SheetTab
 *   `filling`: a cell whose formula fills others */

/** The row or the tabs do not allow the move. Nothing was written. */
export class RowMoveError extends Error {
  /**
   * @param {string} message
   * @param {{ row?: boolean, changed?: boolean }} [scope] `row`: only this row is affected; `changed`: somebody edited
   *   or shifted it since it was read, so a new read may help
   */
  constructor(message, { row = false, changed = false } = {}) {
    super(message);
    this.code = 'row_move_blocked';
    this.row = row;
    this.changed = changed;
  }
}

let formulaOf = cell => cell?.userEnteredValue?.formulaValue;
let isFilled = cell => Boolean(cell?.formattedValue && !cell.userEnteredValue);
let hasBeside = (values, width) => values.slice(width).some(cell => cell.formattedValue?.trim() || cell.note);

// A formula that names its own row, in another row.
function formulaInRow(formula, from, to) {
  let own = new RegExp(`("[^"]*"|'[^']*'!)|(?<![\\w.$])(\\$?[A-Z]{1,3})${from}(?![\\w(])`, 'g');
  return formula.replace(own, (match, text, column) => (text ? match : `${column}${to}`));
}

// The formulas of a cell are its own and those of its validation rule.
function cellInRow(cell, from, to) {
  return JSON.parse(JSON.stringify(cell), (key, value) => (typeof value === 'string' && value.startsWith('=')
    && ['formulaValue', 'userEnteredValue'].includes(key) ? formulaInRow(value, from, to) : value));
}

/**
 * What a row says, wherever it stands: its texts, and for a computed cell the formula, whose shown value may change by
 * itself.
 * @param {SheetRow} row
 * @returns {string[]}
 */
export function rowContent({ row, cells, stored }) {
  return cells.map((text, index) => (formulaOf(stored[index]) ? formulaInRow(formulaOf(stored[index]), row, 0) : text));
}

/** @param {object} cell as Sheets describes it */
export function isFormula(cell) {
  return Boolean(formulaOf(cell));
}

function readsElsewhere(formula, row, headerRow) {
  let own = formula.replace(HARMLESS, '');
  return own.includes('!') || WHOLE_ROWS.test(own) || OPEN_COLUMNS.test(own)
    || [...own.matchAll(CELL_ROW)].some(([, fixed, at]) => Number(at) !== (fixed ? headerRow : row));
}

/**
 * Why a row cannot be copied to another place.
 * @param {SheetRow} row
 * @param {number} headerRow
 * @returns {string|null}
 */
export function rowProblem({ row, stored }, headerRow) {
  for (let [index, cell] of stored.entries()) {
    let name = `${columnLetter(index + 1)}${row}`;
    if (isFilled(cell)) return `Cell ${name} is filled by a formula of another cell.`;
    // On the other tab or another row the same formula would read other cells.
    if (isFormula(cell) && readsElsewhere(formulaOf(cell), row, headerRow)) return `The formula in cell ${name} reads other rows.`;
  }
  return null;
}

/**
 * The first cell that is not what it was, or null. The shown value of a formula may change by itself.
 * @param {string[]} header
 * @param {{ row: number, stored: object[] }} before
 * @param {SheetRow} after
 * @returns {string|null}
 */
export function rowDifference(header, before, after) {
  for (let [index, name] of header.entries()) {
    let expected = cellInRow(before.stored[index], before.row, after.row);
    let parts = isFormula(expected) ? WRITTEN_PARTS : COMPARED_PARTS;
    let part = parts.find(item => !isDeepStrictEqual(expected[item], after.stored[index][item]));
    if (part) return `${part} of "${name}"`;
  }
  return null;
}

// The cell whose array runs down a column, or null: such a column breaks when a row with content of its own comes in. A
// formula that only computes with an array, or fills cells beside it, touches its own row alone.
function columnFilling(grid, headerRow) {
  for (let [row, values] of grid.entries()) {
    for (let [index, cell] of values.entries()) {
      if (row === headerRow - 1 && spills({ formula: formulaOf(cell) })) return `${columnLetter(index + 1)}${row + 1}`;
      let left = index;
      while (isFilled(values[left])) left -= 1;
      if (left === index) continue;
      let top = row;
      while (isFilled(grid[top]?.[index])) top -= 1;
      // An array may show nothing in some of its cells. A formula to the left explains the cell only when none stands
      // above it.
      let source = top;
      while (source > 0 && !grid[source]?.[index]?.userEnteredValue) source -= 1;
      if (isFormula(grid[source]?.[index])) return `${columnLetter(index + 1)}${source + 1}`;
      if (top < row - 1 && !isFormula(values[left])) return `${columnLetter(index + 1)}${top + 1}`;
    }
  }
  return null;
}

/** @returns {SheetTab} */
function sheetTab({ properties, data: [{ rowData = [] }] }, headerRow) {
  let lines = rowData.map(({ values = [] }, index) => ({
    row: index + 1,
    stored: values,
    cells: values.map(cell => cell.formattedValue ?? ''),
  })).filter(line => line.row >= headerRow && line.cells.some(text => text.trim()));
  let header = lines[0]?.row === headerRow ? lines.shift().cells.map(name => name.trim()) : [];
  while (header.length && !header.at(-1)) header.pop();
  return {
    sheetId: properties.sheetId ?? 0,
    columns: properties.gridProperties?.columnCount,
    header,
    rows: lines.map(({ row, cells, stored }) => ({
      row,
      cells: header.map((_, index) => cells[index] ?? ''),
      stored: header.map((_, index) => stored[index] ?? {}),
      beside: hasBeside(stored, header.length),
    })),
    filling: columnFilling(rowData.map(({ values = [] }) => values), headerRow),
  };
}

function rowRange(sheetId, row) {
  return {
    sheetId,
    dimension: 'ROWS',
    startIndex: row - 1,
    endIndex: row,
  };
}

function cellsWrite(sheetId, row, values, parts) {
  return {
    updateCells: {
      start: {
        sheetId,
        rowIndex: row - 1,
        columnIndex: 0,
      },
      rows: [
        {
          values: values.map(cell => Object.fromEntries(parts.filter(part => cell[part]).map(part => [part, cell[part]]))),
        },
      ],
      fields: parts.join(','),
    },
  };
}

/**
 * @param {object} context
 * @param {import('./google-sheets-transports.js').SheetsTransport} context.transport
 * @param {string} context.sheet
 * @param {string} context.historySheet
 * @param {number} context.headerRow
 */
export function createSheetArchive({ transport, sheet, historySheet, headerRow }) {
  // A last look at the row alone: the notes are written from this read, and the row is deleted by its number.
  async function assertUnchanged({ tab, row }, read) {
    let range = `${quoteSheet(tab === 'task' ? sheet : historySheet)}!${row}:${row}`;
    let [{ data: [{ rowData = [] }] }] = await transport.readSheets([range], SHEET_FIELDS);
    let values = rowData[0]?.values ?? [];
    let now = {
      row,
      cells: [],
      stored: read.map((_, index) => values[index] ?? {}),
    };
    let difference = hasBeside(values, read.length) ? 'text or a note beside the header columns'
      : rowDifference(read.map((_, index) => columnLetter(index + 1)), { row, stored: read }, now);
    if (difference) throw new RowMoveError(`Row ${row} changed while it was read (${difference}).`, { changed: true });
  }

  return {
    /** @returns {Promise<{ task: SheetTab, history: SheetTab }>} everything both tabs hold, from one request */
    async readTabs() {
      try {
        let sheets = await transport.readSheets([sheet, historySheet].map(quoteSheet), SHEET_FIELDS);
        let [task, history] = [sheet, historySheet].map(name => sheetTab(
          sheets.find(({ properties }) => properties.title.toLowerCase() === name.toLowerCase()), headerRow));
        return {
          task,
          history,
        };
      } catch (error) {
        if (error.status === 400) throw new RowMoveError(`The tab "${sheet}" or "${historySheet}" cannot be read: ${error.message}`);
        throw error;
      }
    },

    /**
     * Inserts the row into one tab and, with `source`, copies it from there and deletes it there. Without `source`
     * its cells are written as they were saved.
     * @param {{ stored: object[], read: object[], source: { tab: 'task'|'history', sheetId: number, columns?: number, row: number }|null,
     *   savedRow: number, target: { sheetId: number, columns?: number, row: number } }} move `read`: the cells as last read, `stored`: as
     *   they shall be
     */
    async moveRow({ stored, read, source, savedRow, target }) {
      if (source) await assertUnchanged(source, read);
      let written = stored.map(cell => cellInRow(cell, savedRow, target.row));
      // As wide as both tabs are: a text that somebody writes beside the header right now comes along and is seen.
      let width = Math.max(stored.length, Math.min(source?.columns ?? 0, target.columns ?? 0));
      let area = ({ sheetId, row }) => ({
        sheetId,
        startRowIndex: row - 1,
        endRowIndex: row,
        startColumnIndex: 0,
        endColumnIndex: width,
      });
      let copy = pasteType => ({
        copyPaste: {
          source: area(source),
          destination: area(target),
          pasteType,
        },
      });
      try {
        await transport.batchUpdate([
          {
            insertDimension: {
              range: rowRange(target.sheetId, target.row),
              inheritFromBefore: true,
            },
          },
          // A paste leaves out the notes.
          ...(source ? [
            copy('PASTE_NORMAL'),
            copy('PASTE_DATA_VALIDATION'),
            cellsWrite(target.sheetId, target.row, stored, ['note']),
            {
              deleteDimension: {
                range: rowRange(source.sheetId, source.row),
              },
            },
          ] : [
            // Without text runs the first write clears the link of a whole cell, so the format comes after it.
            cellsWrite(target.sheetId, target.row, written, WRITTEN_PARTS.filter(part => part !== 'userEnteredFormat')),
            cellsWrite(target.sheetId, target.row, written, ['userEnteredFormat']),
          ]),
        ]);
      } catch (error) {
        if (isRefused(error)) throw new RowMoveError(`Google refused to move the row: ${error.message}`);
        throw error;
      }
    },
  };
}
