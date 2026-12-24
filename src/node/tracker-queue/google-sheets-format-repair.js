// The format-only repair of the Google Sheets tracker: it sets the number formats that the named tasks' cells lack.
// It never writes a value, and never replaces a format that is already set. It lists, without changing them, the Task #
// stored as text and the computed cells that lack their formula.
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
 * @returns {Promise<object>} the whole tab, with formats and formulas
 */
async function readSheet(transport, sheet) {
  let { blocks: [block] } = await transport.readCells([quoteSheet(sheet)], { computed: true });
  return block;
}

/**
 * @param {import('./google-sheets-transports.js').SheetsTransport} transport
 * @param {string} sheet
 * @param {string} rowKey
 * @returns {Promise<(column: number) => object|undefined>} the number format of a cell of that row
 */
async function formatOf(transport, sheet, rowKey) {
  let { blocks: [block] } = await transport.readCells([`${quoteSheet(sheet)}!${rowKey}:${rowKey}`], { computed: true });
  return column => block?.rows[0]?.[column - block.column]?.format?.numberFormat;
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

async function confirmRows(readTable, plan, idField) {
  let confirmed = (await readTable()).rows;
  for (let { taskId, rowKey } of plan) {
    let held = holding(confirmed, idField, taskId);
    if (held.length !== 1 || held[0].rowKey !== rowKey) throw new RowChangedError(rowKey, taskId);
  }
}

async function writeFormats(transport, sheet, plan) {
  if (!plan.length) return;
  await transport.writeNumberFormats(sheet, plan.map(({ rowKey, column, numberFormat }) => ({
    row: Number(rowKey),
    column,
    numberFormat,
  })));
}

async function verifyFormats(transport, sheet, plan) {
  for (let { rowKey, column, numberFormat } of plan) {
    let formatted = await formatOf(transport, sheet, rowKey);
    if (formatted(column)?.pattern !== numberFormat.pattern) {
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
 *   Promise<{ applied: boolean, plan: RepairCell[], notRepaired: NotRepairedCell[], refused: Array<{ taskId: string, reason: string }> }>}
 */
export function createFormatRepair({ transport, sheet, readTable, headerRow }) {
  /**
   * Sets the missing formats of the named tasks' cells. A dry run (the default) only lists them. The apply refuses
   * while a named task has no row or more than one; it re-reads the tab before writing, and reads the formats back.
   * `notRepaired` lists, in both modes, what this repair never changes.
   */
  return async function repairFormats({ idField, numberField = 'Task #', kinds, taskIds, apply = false }) {
    let names = Object.keys(kinds);
    let { columns, rows } = await readTable();
    let missing = names.filter(name => !columns.has(name));
    if (missing.length) throw new Error(`The tracker sheet has no ${missing.join(', ')} column in header row ${headerRow}.`);
    let block = await readSheet(transport, sheet);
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
    if (!apply || refused.length) return {
      applied: false,
      plan,
      notRepaired,
      refused,
    };
    await confirmRows(readTable, plan, idField);
    await writeFormats(transport, sheet, plan);
    await verifyFormats(transport, sheet, plan);
    return {
      applied: plan.length > 0,
      plan,
      notRepaired,
      refused: [],
    };
  };
}
