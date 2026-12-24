// The requests of the fake spreadsheet that move whole rows between its two tabs: a read of what cells hold, and
// a batchUpdate of row inserts, copies, writes and deletes that is applied whole or not at all.

const COLUMN_COUNT = 26;

/**
 * @param {object} options
 * @param {{ grid: any[][], history: any[][]|null, pasteDropsChips?: boolean,
 *   columnCounts?: { grid?: number, history?: number } }} options.state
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

  let isWrapped = cell => cell !== null && typeof cell === 'object' && Object.hasOwn(cell, 'value');
  let partsOf = cell => (isWrapped(cell) ? { ...cell } : { value: cell ?? '' });

  // A cell without parts of its own is its plain value.
  function cellOf({ value, ...rules }) {
    let kept = Object.fromEntries(Object.entries(rules).filter(([, rule]) => rule !== undefined));
    return Object.keys(kept).length ? {
      value,
      ...kept,
    } : value;
  }

  function cellData(cell, index) {
    let { value, format, validation, note, chipRuns, textFormatRuns } = partsOf(cell);
    let shown = displayed(value, index);
    if (value?.formula) shownBy.set(withoutRows(value.formula), value.shown);
    let own = value?.formula ? { formulaValue: value.formula }
      : value?.shown !== undefined || value === '' ? undefined
        : { [{ number: 'numberValue', boolean: 'boolValue' }[typeof value] ?? 'stringValue']: value };
    return {
      ...(own ? { userEnteredValue: own } : {}),
      ...(shown === '' ? {} : { formattedValue: String(shown) }),
      ...(format ? { userEnteredFormat: format } : {}),
      ...(validation ? { dataValidation: validation } : {}),
      ...(note ? { note } : {}),
      ...(chipRuns ? { chipRuns } : {}),
      ...(textFormatRuns ? { textFormatRuns } : {}),
    };
  }

  function enteredValue(own) {
    return own?.formulaValue ? {
      formula: own.formulaValue,
      shown: shownBy.get(withoutRows(own.formulaValue)),
    } : own?.stringValue ?? own?.numberValue ?? own?.boolValue ?? '';
  }

  let PARTS = {
    userEnteredValue: data => ({ value: enteredValue(data.userEnteredValue) }),
    userEnteredFormat: data => ({ format: data.userEnteredFormat }),
    dataValidation: data => ({ validation: data.dataValidation }),
    note: data => ({ note: data.note }),
    chipRuns: data => ({ chipRuns: data.chipRuns }),
    textFormatRuns: data => ({ textFormatRuns: data.textFormatRuns }),
  };

  // Google clears the link of a whole cell when a write names the text runs and has none for the cell.
  function withoutLink(cell) {
    if (!cell.format?.textFormat?.link) return cell;
    let format = structuredClone(cell.format);
    delete format.textFormat.link;
    return {
      ...cell,
      format,
    };
  }

  let columnCount = tab => state.columnCounts?.[tab] ?? COLUMN_COUNT;

  // Relative references move with the cell, as in a paste.
  function shifted(value, delta) {
    return value?.formula ? {
      ...value,
      formula: value.formula.replace(/"[^"]*"|(?<=[A-Z])\d+\b/g, part => (part.startsWith('"') ? part : String(Number(part) + delta))),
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
    // PASTE_NORMAL leaves out the validation and the notes, as the API reference lists its parts.
    copyPaste(tabs, { source, destination, pasteType }) {
      for (let { sheetId: id, endColumnIndex } of [source, destination]) {
        if (endColumnIndex > columnCount(id === sheetId ? 'grid' : 'history')) throw new Error('The range exceeds the grid limits.');
      }
      let from = tabs[source.sheetId][source.startRowIndex] ?? [];
      let into = tabs[destination.sheetId][destination.startRowIndex];
      let width = Math.min(source.endColumnIndex, Math.max(from.length, into.length));
      for (let index = 0; index < width; index += 1) {
        let { value, format, validation, chipRuns, textFormatRuns } = partsOf(from[index]);
        into[index] = cellOf({
          ...partsOf(into[index]),
          ...(pasteType === 'PASTE_NORMAL' ? {
            value: shifted(value, destination.startRowIndex - source.startRowIndex),
            format,
            textFormatRuns,
            chipRuns: state.pasteDropsChips ? undefined : chipRuns,
          } : { validation }),
        });
      }
    },
    updateCells(tabs, { start, rows: [{ values }], fields }) {
      let into = tabs[start.sheetId][start.rowIndex];
      values.forEach((data, index) => {
        let names = fields.split(',');
        let cell = Object.assign(partsOf(into[index]), ...names.map(name => PARTS[name]?.(data) ?? {}));
        into[index] = cellOf(names.includes('textFormatRuns') && !data.textFormatRuns ? withoutLink(cell) : cell);
      });
    },
  };

  return {
    handlesRead: params => (params.get('fields') ?? '').includes('formattedValue'),
    handlesWrite: list => list.some(request => request.deleteDimension || request.updateCells?.fields.includes('note')),
    read(ranges) {
      let blocks = {};
      for (let range of ranges) {
        let [, title, row] = /^'(.*)'(?:!(\d+):\2)?$/.exec(range);
        if (!state[titles[title]]) throw new Error(`Unable to parse range: ${range}`);
        let rows = row ? [state[titles[title]][Number(row) - 1]] : state[titles[title]];
        (blocks[title] ??= []).push({
          ...(Number(row ?? 1) === 1 ? {} : { startRow: Number(row) - 1 }),
          rowData: rows.map(cells => ({
            values: (cells ?? []).map(cellData),
          })),
        });
      }
      return {
        sheets: Object.entries(blocks).map(([title, data]) => ({
          properties: {
            sheetId: sheetId + (title === sheet ? 0 : 1),
            title,
            gridProperties: {
              columnCount: columnCount(titles[title]),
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
