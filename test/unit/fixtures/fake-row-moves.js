// The requests of the fake spreadsheet that move whole rows between its two tabs: a read of what cells hold, and
// a batchUpdate of row inserts, copies, writes and deletes that is applied whole or not at all.

const COLUMN_COUNT = 26;

/**
 * @param {object} options
 * @param {{ grid: any[][], history: any[][]|null }} options.state
 * @param {string} options.sheet
 * @param {number} options.sheetId of the task tab; the history tab has the next one
 * @param {(value: any, index: number) => string} options.displayed
 */
export function createFakeRowMoves({ state, sheet, sheetId, displayed }) {
  // What a formula shows, by its text without row numbers: the fake does not compute.
  let shownBy = new Map();
  let withoutRows = text => text.replace(/\d+/g, '#');
  let titles = {
    [sheet]: 'grid',
    History: 'history',
  };

  function cellData(cell, index) {
    let { value, format, validation } = cell?.validation || cell?.format ? cell : { value: cell };
    let shown = displayed(value, index);
    if (value?.formula) shownBy.set(withoutRows(value.formula), value.shown);
    let own = value?.formula ? { formulaValue: value.formula }
      : value?.shown !== undefined || value === undefined || value === '' ? undefined
        : { [{ number: 'numberValue', boolean: 'boolValue' }[typeof value] ?? 'stringValue']: value };
    return {
      ...(own ? { userEnteredValue: own } : {}),
      ...(shown === '' ? {} : { formattedValue: String(shown) }),
      ...(format ? { userEnteredFormat: format } : {}),
      ...(validation ? { dataValidation: validation } : {}),
    };
  }

  function gridCell({ userEnteredValue: own, userEnteredFormat: format, dataValidation: validation }) {
    let value = own?.formulaValue ? {
      formula: own.formulaValue,
      shown: shownBy.get(withoutRows(own.formulaValue)),
    } : own?.stringValue ?? own?.numberValue ?? own?.boolValue ?? '';
    return format || validation ? {
      value,
      format,
      validation,
    } : value;
  }

  function copied(cell, from, to) {
    let { value, format } = cell?.validation || cell?.format ? cell : { value: cell };
    if (value?.formula) {
      value = {
        ...value,
        formula: value.formula.replaceAll(new RegExp(`(?<=[A-Z])${from}\\b`, 'g'), String(to)),
      };
    }
    return format ? {
      value,
      format,
    } : value;
  }

  let requests = {
    insertDimension(tabs, { range }) {
      let rows = tabs[range.sheetId];
      while (rows.length < range.startIndex) rows.push([]);
      rows.splice(range.startIndex, 0, []);
    },
    deleteDimension(tabs, { range }) {
      tabs[range.sheetId].splice(range.startIndex, 1);
    },
    copyPaste(tabs, { source, destination, pasteType }) {
      let from = tabs[source.sheetId][source.startRowIndex];
      let into = tabs[destination.sheetId][destination.startRowIndex];
      for (let index = 0; index < source.endColumnIndex; index += 1) {
        let cell = from[index] ?? '';
        if (pasteType === 'PASTE_NORMAL') into[index] = copied(cell, source.startRowIndex + 1, destination.startRowIndex + 1);
        else if (cell?.validation) {
          into[index] = {
            ...(into[index]?.format ? into[index] : { value: into[index] }),
            validation: cell.validation,
          };
        }
      }
    },
    updateCells(tabs, { start, rows: [{ values }] }) {
      tabs[start.sheetId][start.rowIndex] = values.map(gridCell);
    },
  };

  return {
    handlesRead: params => (params.get('fields') ?? '').includes('formattedValue'),
    handlesWrite: list => list.some(request => request.deleteDimension || request.updateCells?.fields.includes('note')),
    read(ranges) {
      let blocks = {};
      for (let range of ranges) {
        let [, title, row] = /^'(.*)'!(\d+):\2$/.exec(range);
        (blocks[title] ??= []).push({
          ...(row === '1' ? {} : { startRow: Number(row) - 1 }),
          rowData: [
            {
              values: (state[titles[title]][Number(row) - 1] ?? []).map(cellData),
            },
          ],
        });
      }
      return {
        sheets: Object.entries(blocks).map(([title, data]) => ({
          properties: {
            sheetId: sheetId + (title === sheet ? 0 : 1),
            title,
            gridProperties: {
              columnCount: COLUMN_COUNT,
            },
          },
          data,
        })),
      };
    },
    write(list) {
      let tabs = {
        [sheetId]: state.grid.map(row => [...row]),
        [sheetId + 1]: state.history.map(row => [...row]),
      };
      for (let request of list) {
        let [[kind, body]] = Object.entries(request);
        requests[kind](tabs, body);
      }
      state.grid = tabs[sheetId];
      state.history = tabs[sheetId + 1];
    },
  };
}
