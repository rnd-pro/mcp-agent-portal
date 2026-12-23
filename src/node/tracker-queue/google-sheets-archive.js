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
const SHEET_FIELDS = `sheets(properties(sheetId,title),data(startRow,rowData(values(${COMPARED_PARTS.join(',')}))))`;
const TEXTS = /"[^"]*"|'[^']*'!/g;
const RELATIVE_ROW = /(?<![\w.$])\$?[A-Z]{1,3}(\d+)(?![\w(])/g;
const WHOLE_ROWS = /(?<![\w$])\d+:\d+/;

/** @typedef {{ row: number, cells: string[], stored: object[] }} SheetRow `cells` as displayed, `stored` as Sheets describes them */
/** @typedef {{ sheetId: number, header: string[], rows: SheetRow[], beside: number|null, filling: string|null }} SheetTab
 *   `beside`: a row with text beside the header; `filling`: a cell whose formula fills others */

/** The row or the tabs do not allow the move. Nothing was written. */
export class RowMoveError extends Error {
  /**
   * @param {string} message
   * @param {{ row?: boolean }} [scope] `row`: only this row is affected
   */
  constructor(message, { row = false } = {}) {
    super(message);
    this.code = 'row_move_blocked';
    this.row = row;
  }
}

let formulaOf = cell => cell.userEnteredValue?.formulaValue;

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
 * Why a row cannot be copied to another place.
 * @param {SheetRow} row
 * @returns {string|null}
 */
export function rowProblem({ row, stored }) {
  for (let [index, cell] of stored.entries()) {
    let name = `${columnLetter(index + 1)}${row}`;
    if (cell.formattedValue && !cell.userEnteredValue) return `Cell ${name} is filled by a formula of another cell.`;
    let formula = formulaOf(cell)?.replace(TEXTS, '') ?? '';
    if (WHOLE_ROWS.test(formula) || [...formula.matchAll(RELATIVE_ROW)].some(([, at]) => Number(at) !== row)) {
      return `The formula in cell ${name} reads other rows.`;
    }
  }
  return null;
}

/**
 * The first cell that is not what it was before the move, or null.
 * @param {string[]} header
 * @param {{ row: number, stored: object[] }} before
 * @param {SheetRow} after
 * @returns {string|null}
 */
export function rowDifference(header, before, after) {
  for (let [index, name] of header.entries()) {
    let expected = cellInRow(before.stored[index], before.row, after.row);
    let part = COMPARED_PARTS.find(item => !isDeepStrictEqual(expected[item], after.stored[index][item]));
    if (part) return `${part} of "${name}"`;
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
  let filling = rowData.flatMap(({ values = [] }, row) => values.map((cell, index) => (
    spills({ formula: formulaOf(cell) }) ? `${columnLetter(index + 1)}${row + 1}` : null))).find(Boolean);
  return {
    sheetId: properties.sheetId ?? 0,
    header,
    rows: lines.map(({ row, cells, stored }) => ({
      row,
      cells: header.map((_, index) => cells[index] ?? ''),
      stored: header.map((_, index) => stored[index] ?? {}),
    })),
    beside: lines.find(line => line.cells.slice(header.length).some(text => text.trim()))?.row ?? null,
    filling: filling ?? null,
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
     * @param {{ stored: object[], source: { sheetId: number, row: number }|null, savedRow: number,
     *   target: { sheetId: number, row: number } }} move
     */
    async moveRow({ stored, source, savedRow, target }) {
      let area = ({ sheetId, row }) => ({
        sheetId,
        startRowIndex: row - 1,
        endRowIndex: row,
        startColumnIndex: 0,
        endColumnIndex: stored.length,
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
            cellsWrite(target.sheetId, target.row, stored.map(cell => cellInRow(cell, savedRow, target.row)), WRITTEN_PARTS),
          ]),
        ]);
      } catch (error) {
        if (isRefused(error)) throw new RowMoveError(`Google refused to move the row: ${error.message}`);
        throw error;
      }
    },
  };
}
