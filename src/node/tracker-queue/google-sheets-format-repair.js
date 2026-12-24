// The format-only repair of the Google Sheets tracker: it sets the number formats that the named tasks' cells lack.
// It never writes a value, and leaves out every cell that has a format when it reads them right before the write. Sheets
// has no conditional write, so a format set, or a row moved, while the write is under way is still hit. It lists, without
// changing them, the Task # stored as text and the computed cells that lack their formula.
import { quoteSheet } from './google-sheets-transports.js';
import { kindFormat } from './google-sheets-values.js';
import { RowChangedError } from './task-sources.js';

const TEXT_NUMBER = /^#?\d+$/;

/**
 * @typedef {object} RepairCell
 * @property {string} taskId
 * @property {string} rowKey
 * @property {string} field
 * @property {number} column
 * @property {{ type: string, pattern: string }} numberFormat
 */

/**
 * @typedef {object} NotRepairedCell
 * @property {string} taskId
 * @property {string} rowKey
 * @property {string} field
 * @property {number} column
 * @property {'number_stored_as_text'|'missing_formula'} reason
 */

/**
 * @param {import('./google-sheets-transports.js').SheetsTransport} transport
 * @param {string} sheet
 * @returns {Promise<{ sheetId: number, block: import('./google-sheets-transports.js').SheetBlock }>} the whole tab, with
 *   formats and formulas
 */
async function readSheet(transport, sheet) {
  let { sheetId, blocks: [block] } = await transport.readCells([quoteSheet(sheet)], { computed: true });
  return {
    sheetId,
    block,
  };
}

function holding(rows, idField, taskId) {
  return rows.filter(item => String(item.fields[idField] ?? '').trim() === taskId);
}

function cellOf(block, rowKey, column) {
  return block?.rows[Number(rowKey) - block.row]?.[column - block.column];
}

// A column the sheet computes is one that some task row holds a formula in: the sheet's own evidence for it.
function computedColumns(block, rows, columns) {
  let computed = new Set();
  for (let { rowKey } of rows) {
    for (let column of columns.values()) {
      if (cellOf(block, rowKey, column)?.formula) computed.add(column);
    }
  }
  return computed;
}

function formatPlanOf({ block, taskId, rowKey, names, columns, kinds }) {
  return names.filter(field => !cellOf(block, rowKey, columns.get(field))?.format?.numberFormat)
    .map(field => ({
      taskId,
      rowKey,
      field,
      column: columns.get(field),
      numberFormat: kindFormat(kinds[field]),
    }));
}

// Listed, never written: a Task # stored as text, and a computed cell that holds neither a formula nor a value
// filled by an array above. The cell's stored value type decides, not its displayed text.
function unrepairedOf({ block, taskId, rowKey, columns, computed, numberField }) {
  let items = [];
  let numberColumn = columns.get(numberField);
  let number = numberColumn === undefined ? undefined : cellOf(block, rowKey, numberColumn);
  if (number && !number.formula && typeof number.value === 'string' && TEXT_NUMBER.test(number.value.trim())) {
    items.push({
      taskId,
      rowKey,
      field: numberField,
      column: numberColumn,
      reason: 'number_stored_as_text',
    });
  }
  for (let [field, column] of columns) {
    if (!computed.has(column)) continue;
    let cell = cellOf(block, rowKey, column);
    if (!cell?.formula && !cell?.computed) {
      items.push({
        taskId,
        rowKey,
        field,
        column,
        reason: 'missing_formula',
      });
    }
  }
  return items;
}

function planRepairs({ block, columns, rows, idField, numberField, names, kinds, taskIds }) {
  let computed = computedColumns(block, rows, columns);
  let plan = [];
  let refused = [];
  let notRepaired = [];
  for (let taskId of taskIds) {
    let held = holding(rows, idField, taskId);
    if (held.length !== 1) {
      refused.push({
        taskId,
        reason: held.length ? 'duplicate_task_id' : 'no_row',
      });
      continue;
    }
    let { rowKey } = held[0];
    plan.push(...formatPlanOf({ block, taskId, rowKey, names, columns, kinds }));
    notRepaired.push(...unrepairedOf({ block, taskId, rowKey, columns, computed, numberField }));
  }
  return {
    plan,
    refused,
    notRepaired,
  };
}

/**
 * The planned cells that still lack a format, read again right before the write. Their formats come from the last read,
 * which also shows a row that moved after its position was confirmed, unless its Task ID is a formula or a number.
 * @param {object} context
 * @param {import('./google-sheets-transports.js').SheetsTransport} context.transport
 * @param {string} context.sheet
 * @param {() => Promise<{ columns: Map<string, number>, rows: Array<{ rowKey: string, fields: Record<string, string> }> }>} context.readTable
 * @param {RepairCell[]} context.plan
 * @param {string} context.idField
 * @returns {Promise<{ sheetId: number, cells: RepairCell[] }>}
 */
async function confirmPlan({ transport, sheet, readTable, plan, idField }) {
  let { columns, rows } = await readTable();
  let { sheetId, block } = await readSheet(transport, sheet);
  for (let { taskId, rowKey } of plan) {
    let held = holding(rows, idField, taskId);
    let id = cellOf(block, rowKey, columns.get(idField));
    let shownOtherwise = id?.formula || id?.computed || typeof id?.value === 'number';
    let moved = !shownOtherwise && String(id?.value ?? '').trim() !== taskId;
    if (held.length !== 1 || held[0].rowKey !== rowKey || moved) throw new RowChangedError(rowKey, taskId);
  }
  return {
    sheetId,
    cells: plan.filter(({ rowKey, column }) => !cellOf(block, rowKey, column)?.format?.numberFormat),
  };
}

async function verifyFormats(transport, sheet, written) {
  let { block } = await readSheet(transport, sheet);
  for (let { rowKey, column, numberFormat } of written) {
    if (cellOf(block, rowKey, column)?.format?.numberFormat?.pattern !== numberFormat.pattern) {
      throw new Error(`The number format of row ${rowKey}, column ${column} is not confirmed after the write.`);
    }
  }
}

/**
 * @param {object} deps
 * @param {import('./google-sheets-transports.js').SheetsTransport} deps.transport
 * @param {string} deps.sheet the tracker tab
 * @param {() => Promise<{ columns: Map<string, number>, rows: Array<{ rowKey: string, fields: Record<string, string> }> }>} deps.readTable
 * @param {number} deps.headerRow
 * @returns {(options: { idField: string, numberField?: string, kinds: Record<string, string>, taskIds: string[], apply?: boolean }) =>
 *   Promise<{ applied: boolean, plan: RepairCell[], written: RepairCell[], notRepaired: NotRepairedCell[], refused: Array<{ taskId: string, reason: string }> }>}
 */
export function createFormatRepair({ transport, sheet, readTable, headerRow }) {
  /**
   * Sets the missing formats of the named tasks' cells. A dry run (the default) only lists them. The apply refuses
   * while a named task has no row or more than one; it reads the rows and the formats again before writing, and
   * reads the written formats back. `plan` lists the cells without a format at the start, `written` those that were
   * set: a cell that got a format in between is left out. `notRepaired` lists, in both modes, what this repair never
   * changes.
   */
  return async function repairFormats({ idField, numberField = 'Task #', kinds, taskIds, apply = false }) {
    let names = Object.keys(kinds);
    let { columns, rows } = await readTable();
    let missing = names.filter(name => !columns.has(name));
    if (missing.length) throw new Error(`The tracker sheet has no ${missing.join(', ')} column in header row ${headerRow}.`);
    let { block } = await readSheet(transport, sheet);
    let { plan, refused, notRepaired } = planRepairs({
      block,
      columns,
      rows,
      idField,
      numberField,
      names,
      kinds,
      taskIds,
    });
    if (!apply || refused.length || !plan.length) return {
      applied: false,
      plan,
      written: [],
      notRepaired,
      refused,
    };
    let { sheetId, cells } = await confirmPlan({
      transport,
      sheet,
      readTable,
      plan,
      idField,
    });
    if (cells.length) {
      await transport.writeNumberFormats(sheetId, cells.map(({ rowKey, column, numberFormat }) => ({
        row: Number(rowKey),
        column,
        numberFormat,
      })));
      await verifyFormats(transport, sheet, cells);
    }
    return {
      applied: cells.length > 0,
      plan,
      written: cells,
      notRepaired,
      refused: [],
    };
  };
}
