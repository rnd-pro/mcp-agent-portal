import { DEFAULT_WORKFLOW_BOARD_ID } from '../../iso/workflow-board.js';
import { CAP } from '../server/principal.js';
import { RightRefusal, storedRecord } from './rights.js';

const TEXT_FIELDS = Object.freeze(['title', 'description']);
const LIMITS = Object.freeze({
  title: { min: 1, max: 80 },
  description: { min: 0, max: 500 },
});
const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * MAIN's right to define a column, for the one call below and for these two texts only. Agents lack `board:define`, so
 * no other path of MAIN reaches the board configuration.
 */
function columnTextPrincipal(caller) {
  return {
    kind: 'agent',
    id: caller.name,
    label: 'MAIN',
    capabilities: [CAP.READ, CAP.DEFINE],
    transport: { channel: 'mcp', taskId: caller.taskId },
  };
}

function storedColumn(sg, { boardId, columnId }) {
  let board = storedRecord(sg, 'workflowBoards', boardId);
  let column = board?.columns?.find(entry => entry.id === columnId);
  if (!column) throw new RightRefusal('unknown_column', 'No column with this id on the board');
  return { board, column };
}

function textsOf(column, fields) {
  return Object.fromEntries(fields.map(field => [field, column[field] ?? '']));
}

function same(left, right) {
  return TEXT_FIELDS.every(field => left[field] === right[field]);
}

function checkedText(field, value) {
  let { min, max } = LIMITS[field];
  let text = typeof value === 'string' ? value.trim() : null;
  if (text === null || text.length < min || text.length > max || CONTROL_CHARACTER.test(text)) {
    throw new RightRefusal('invalid_value', `${field} is one line of ${min} to ${max} characters`);
  }
  return text;
}

async function write({ caller, runtime }, { boardId, columnId }, texts, expectedVersion) {
  let service = await runtime.boardService();
  let result = await service.updateWorkflowColumn({
    boardId,
    columnId,
    expectedVersion,
    patch: texts,
  }, { principal: columnTextPrincipal(caller) });
  if (result?.ok !== true) {
    throw new RightRefusal('board_refused', result?.failures?.[0]?.reason ?? 'The board refused the change');
  }
}

/** @type {import('./main-rights-service.js').RightHandler} */
export const workflowRight = {
  preview({ sg }, args) {
    let { boardId = DEFAULT_WORKFLOW_BOARD_ID, columnId } = args;
    let fields = TEXT_FIELDS.filter(field => Object.hasOwn(args, field));
    if (!fields.length) throw new RightRefusal('invalid_shape', 'Send columnId with title, description or both');
    let after = Object.fromEntries(fields.map(field => [field, checkedText(field, args[field])]));
    let { board, column } = storedColumn(sg, { boardId, columnId });
    let before = textsOf(column, fields);
    if (same(before, after)) throw new RightRefusal('no_change', 'The column already has these texts; nothing to change');
    return {
      target: `column:${columnId}`,
      change: { boardId, columnId, version: board.version },
      before,
      after,
    };
  },

  async apply(deps, { change, after }, { announce }) {
    let { board } = storedColumn(deps.sg, change);
    if (board.version !== change.version) throw new RightRefusal('changed_since', 'The board changed after the preview; preview again');
    announce();
    await write(deps, change, after, change.version);
  },

  holds({ sg }, { change, after }) {
    let { column } = storedColumn(sg, change);
    return same(textsOf(column, Object.keys(after)), after);
  },

  async undo(deps, record, { announce }) {
    let { change, before, after } = record;
    if (Object.keys({ ...before, ...after }).some(field => !TEXT_FIELDS.includes(field))) {
      throw new RightRefusal('field_not_open', 'Only the title and the description of a column are open to MAIN');
    }
    let { board } = storedColumn(deps.sg, change);
    if (!workflowRight.holds(deps, record)) {
      throw new RightRefusal('changed_since', 'The texts changed after this change; undo is refused');
    }
    announce();
    await write(deps, change, before, board.version);
  },
};
