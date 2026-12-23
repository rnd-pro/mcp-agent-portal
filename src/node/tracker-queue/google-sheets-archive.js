// Moves one task row between the task tab and the history tab of a spreadsheet, in one request that Google applies
// whole or not at all. The caller decides which row moves and compares both tabs afterwards.
import { columnLetter, isRefused, quoteSheet } from './google-sheets-transports.js';
import { spills } from './google-sheets-values.js';

// What a row needs to be written again. `formattedValue` is only compared.
const WRITTEN_CELL_FIELDS = 'userEnteredValue,userEnteredFormat,dataValidation,note,textFormatRuns';
const SHEET_FIELDS = `sheets(properties(sheetId,title,gridProperties(columnCount)),data(startRow,rowData(values(formattedValue,${WRITTEN_CELL_FIELDS}))))`;

/** @typedef {{ row: number, cells: string[] }} ShownRow a row as displayed, padded to the header's width */
/** @typedef {{ header: string[], rows: ShownRow[], outside: Set<number> }} ShownTab `outside`: rows with texts beside the header */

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

function filled(cells) {
  return cells.some(cell => String(cell ?? '').trim());
}

/**
 * @param {{ range?: string, values?: string[][] }} data
 * @param {number} headerRow
 * @param {(range: string|undefined) => { row: number, column: number }} rangeStart
 * @returns {ShownTab}
 */
function shownTab(data, headerRow, rangeStart) {
  let start = rangeStart(data.range);
  let lines = (data.values ?? []).map((cells, index) => ({
    row: start.row + index,
    cells: [
      ...Array(start.column - 1).fill(''),
      ...cells.map(cell => String(cell ?? '')),
    ],
  }));
  let header = (lines.find(line => line.row === headerRow)?.cells ?? []).map(name => name.trim());
  while (header.length && !header.at(-1)) header.pop();
  let rows = lines.filter(line => line.row > headerRow && filled(line.cells));
  return {
    header,
    rows: rows.map(({ row, cells }) => ({
      row,
      cells: header.map((_, index) => cells[index] ?? ''),
    })),
    outside: new Set(rows.filter(line => filled(line.cells.slice(header.length))).map(line => line.row)),
  };
}

// A formula that names its own row, written into another row.
function formulaInRow(formula, from, to) {
  let own = new RegExp(`("[^"]*")|(\\$?\\b[A-Z]{1,3})${from}(?![\\d(])`, 'g');
  return formula.replace(own, (match, text, column) => (text ? match : `${column}${to}`));
}

/**
 * @param {object} context
 * @param {import('./google-sheets-transports.js').SheetsTransport} context.transport
 * @param {string} context.sheet
 * @param {string} context.historySheet
 * @param {number} context.headerRow
 * @param {(range: string|undefined) => { row: number, column: number }} context.rangeStart
 */
export function createSheetArchive({ transport, sheet, historySheet, headerRow, rangeStart }) {
  let taskRow = row => `${quoteSheet(sheet)}!${row}:${row}`;
  let historyHeader = `${quoteSheet(historySheet)}!${headerRow}:${headerRow}`;

  /** The properties of both tabs and the named rows of the task tab. */
  async function inspect(rows) {
    let sheets = await transport.readSheets([...rows.map(taskRow), historyHeader], SHEET_FIELDS);
    let tabNamed = name => sheets.find(({ properties }) => properties.title.toLowerCase() === name.toLowerCase());
    let task = tabNamed(sheet);
    let history = tabNamed(historySheet);
    let cellsOf = (tab, row) => tab.data.find(block => (block.startRow ?? 0) === row - 1)?.rowData?.[0]?.values ?? [];
    for (let tab of [task, history]) {
      if (cellsOf(tab, headerRow).some(cell => spills({ formula: cell.userEnteredValue?.formulaValue }))) {
        throw new RowMoveError(`The header row of the tab "${tab.properties.title}" holds a formula that fills the column below it.`);
      }
    }
    return {
      taskSheetId: task.properties.sheetId ?? 0,
      historySheetId: history.properties.sheetId ?? 0,
      historyColumns: history.properties.gridProperties.columnCount,
      cellsOf: row => cellsOf(task, row),
    };
  }

  function rowInsert(sheetId, row) {
    return {
      insertDimension: {
        range: {
          sheetId,
          dimension: 'ROWS',
          startIndex: row - 1,
          endIndex: row,
        },
        inheritFromBefore: true,
      },
    };
  }

  function rowDelete(sheetId, row) {
    return {
      deleteDimension: {
        range: {
          sheetId,
          dimension: 'ROWS',
          startIndex: row - 1,
          endIndex: row,
        },
      },
    };
  }

  async function send(requests) {
    try {
      await transport.batchUpdate(requests);
    } catch (error) {
      if (isRefused(error)) throw new RowMoveError(`Google refused to move the row: ${error.message}`);
      throw error;
    }
  }

  return {
    /** @returns {Promise<{ task: ShownTab, history: ShownTab }>} both tabs from one request */
    async readTabs() {
      try {
        let [task, history] = await transport.readRanges([sheet, historySheet].map(quoteSheet));
        return {
          task: shownTab(task, headerRow, rangeStart),
          history: shownTab(history, headerRow, rangeStart),
        };
      } catch (error) {
        if (error.status === 400) throw new RowMoveError(`The tab "${sheet}" or "${historySheet}" cannot be read: ${error.message}`);
        throw error;
      }
    },

    /**
     * Reads everything the row holds and prepares its move to `historyRow`.
     * @param {ShownRow} shown the row as last read
     * @param {number} historyRow
     * @returns {Promise<{ stored: object[], commit: () => Promise<void> }>} `stored`: the cells for `restore`
     */
    async prepare({ row, cells }, historyRow) {
      let { taskSheetId, historySheetId, historyColumns, cellsOf } = await inspect([headerRow, row]);
      let stored = cellsOf(row);
      let shownText = index => stored[index]?.formattedValue ?? '';
      if (cells.some((text, index) => text !== shownText(index))) {
        throw new RowMoveError(`Row ${row} changed while it was read.`, { row: true });
      }
      let computed = stored.findIndex(cell => (cell.formattedValue && !cell.userEnteredValue)
        || spills({ formula: cell.userEnteredValue?.formulaValue }));
      if (computed !== -1) {
        throw new RowMoveError(`Cell ${columnLetter(computed + 1)}${row} is filled by a formula of another cell, or fills others.`, { row: true });
      }
      if (historyColumns < cells.length) throw new RowMoveError(`The tab "${historySheet}" has fewer columns.`);
      let area = (sheetId, at) => ({
        sheetId,
        startRowIndex: at - 1,
        endRowIndex: at,
        startColumnIndex: 0,
        endColumnIndex: cells.length,
      });
      let copy = pasteType => ({
        copyPaste: {
          source: area(taskSheetId, row),
          destination: area(historySheetId, historyRow),
          pasteType,
        },
      });
      return {
        stored,
        commit: () => send([
          rowInsert(historySheetId, historyRow),
          copy('PASTE_NORMAL'),
          copy('PASTE_DATA_VALIDATION'),
          rowDelete(taskSheetId, row),
        ]),
      };
    },

    /**
     * Writes a stored row back into the task tab and removes its row from the history tab, if it is there.
     * @param {{ stored: object[], storedRow: number, row: number, historyRow: number|null }} target
     */
    async restore({ stored, storedRow, row, historyRow }) {
      let { taskSheetId, historySheetId } = await inspect([headerRow]);
      let values = stored.map(({ formattedValue: _, ...cell }) => (cell.userEnteredValue?.formulaValue ? {
        ...cell,
        userEnteredValue: {
          formulaValue: formulaInRow(cell.userEnteredValue.formulaValue, storedRow, row),
        },
      } : cell));
      await send([
        rowInsert(taskSheetId, row),
        {
          updateCells: {
            start: {
              sheetId: taskSheetId,
              rowIndex: row - 1,
              columnIndex: 0,
            },
            rows: [
              {
                values,
              },
            ],
            fields: WRITTEN_CELL_FIELDS,
          },
        },
        ...(historyRow ? [rowDelete(historySheetId, historyRow)] : []),
      ]);
    },
  };
}
