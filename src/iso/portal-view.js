/**
 * The Portal wire format for named views. No client-supplied StateGraph paths.
 * A change to a card face is independent of column membership and order.
 */
let countFields = ['running', 'decision', 'error', 'unseen'];

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
export function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
export function validKey(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
    && !['__proto__', 'prototype', 'constructor'].includes(value);
}

function counts(value) {
  return isRecord(value) && Object.keys(value).length === countFields.length
    && countFields.every(key => Number.isSafeInteger(value[key]) && value[key] >= 0);
}

function uniqueIds(items) {
  return Array.isArray(items) && items.every(item => validKey(item?.id))
    && new Set(items.map(item => item.id)).size === items.length;
}

/**
 * @param {string} view
 * @param {Record<string, any>} snapshot
 * @returns {boolean}
 */
export function validView(view, snapshot) {
  if (!isRecord(snapshot)) return false;
  if (view === 'host' || view === 'process') return Object.keys(snapshot).every(validKey);
  if (view !== 'workspace' || !isRecord(snapshot.counts)) return false;
  if (!Object.entries(snapshot.counts).every(([id, value]) => validKey(id) && counts(value))) return false;
  let board = snapshot.board;
  if (board == null) return true;
  return uniqueIds(board.columns) && board.columns.every(column => Array.isArray(column.cards))
    && uniqueIds(board.columns.flatMap(column => column.cards));
}

function fields(before, after, omit, equal) {
  let set = {};
  let drop = [];
  for (let key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (key === omit || !validKey(key)) continue;
    if (!Object.hasOwn(after, key)) drop.push(key);
    else if (!equal(before[key], after[key])) set[key] = after[key];
  }
  return drop.length || Object.keys(set).length ? { set, drop } : null;
}

/**
 * Both inputs are JSON projections at successive revisions of the same view.
 * @param {string} view
 * @param {Record<string, any>} before
 * @param {Record<string, any>} after
 * @param {(a: unknown, b: unknown) => boolean} equal
 * @returns {Record<string, any>[]}
 */
export function viewOperations(view, before, after, equal) {
  if (view === 'host' || view === 'process') {
    let patch = fields(before, after, '', equal);
    return patch ? [{ type: view, ...patch }] : [];
  }
  let ops = [];
  for (let projectId of new Set([...Object.keys(before.counts), ...Object.keys(after.counts)])) {
    let value = after.counts[projectId] ?? null;
    if (!equal(before.counts[projectId], value)) ops.push({ type: 'counts', projectId, value });
  }
  let previous = before.board;
  let board = after.board;
  if (!previous || !board) {
    if (!equal(previous, board)) ops.push({ type: 'board', value: board ?? null });
    return ops;
  }
  let patch = fields(previous, board, 'columns', equal);
  if (patch) ops.push({ type: 'header', ...patch });
  let oldColumns = new Map(previous.columns.map(column => [column.id, column]));
  let oldCards = new Map(previous.columns.flatMap(column => column.cards.map(card => [card.id, card])));
  let order = board.columns.map(column => column.id);
  if (!equal(order, [...oldColumns.keys()])) ops.push({ type: 'order', ids: order });
  for (let column of board.columns) {
    let old = oldColumns.get(column.id);
    if (equal(old, column)) continue;
    let { cards, ...metadata } = column;
    let ids = cards.map(card => card.id);
    if (!old || !equal(old.cards.map(card => card.id), ids) || fields(old, metadata, 'cards', equal)) {
      ops.push({ type: 'column', metadata, ids });
    }
    for (let card of cards) {
      if (!equal(card, oldCards.get(card.id))) ops.push({ type: 'card', value: card });
    }
  }
  return ops;
}

function patched(source, op) {
  if (!isRecord(op.set) || !Array.isArray(op.drop) || ![...Object.keys(op.set), ...op.drop].every(validKey)) {
    throw new Error('Invalid view field');
  }
  let value = { ...source, ...op.set };
  for (let key of op.drop) delete value[key];
  return value;
}

/**
 * Build privately. A malformed item cannot mutate the prior view or advance its cursor.
 * @param {string} view
 * @param {Record<string, any>} previous
 * @param {Record<string, any>[]} ops
 * @returns {Record<string, any>}
 */
export function applyViewOperations(view, previous, ops) {
  if (!previous || !Array.isArray(ops) || !ops.length) throw new Error('Missing view baseline');
  if (view === 'host' || view === 'process') {
    if (ops.length !== 1 || ops[0].type !== view) throw new Error('Invalid resource delta');
    return patched(previous, ops[0]);
  }
  let next = { ...previous };
  let columns = new Map();
  let cards = new Map();
  let order;
  let changed = new Map();
  let modifiedCards = new Set();
  for (let op of ops) {
    if (op.type === 'counts') {
      if (!validKey(op.projectId) || !(op.value === null || counts(op.value))) throw new Error('Invalid project counts');
      if (next.counts === previous.counts) next.counts = { ...previous.counts };
      if (op.value === null) delete next.counts[op.projectId];
      else next.counts[op.projectId] = op.value;
    } else if (op.type === 'board') {
      if (!Object.hasOwn(op, 'value')) throw new Error('Missing board');
      next.board = op.value;
    } else if (op.type === 'header') {
      if (Object.hasOwn(op.set, 'columns') || op.drop.includes('columns')) throw new Error('Invalid header');
      next.board = patched(next.board, op);
    } else {
      if (!order) {
        for (let column of next.board.columns) {
          columns.set(column.id, column);
          for (let card of column.cards) cards.set(card.id, card);
        }
        order = [...columns.keys()];
      }
      if (op.type === 'order' && Array.isArray(op.ids) && op.ids.every(validKey)) {
        order = op.ids;
      } else if (op.type === 'column' && validKey(op.metadata?.id) && Array.isArray(op.ids) && op.ids.every(validKey)) {
        changed.set(op.metadata.id, op);
      } else if (op.type === 'card' && validKey(op.value?.id)) {
        cards.set(op.value.id, op.value);
        modifiedCards.add(op.value.id);
      } else {
        throw new Error('Unknown board operation');
      }
    }
  }
  if (order) {
    let updated = order.map(id => {
      let column = columns.get(id);
      let change = changed.get(id);
      if (!change && !column.cards.some(card => modifiedCards.has(card.id))) return column;
      let ids = change?.ids ?? column.cards.map(card => card.id);
      changed.delete(id);
      for (let key of ids) modifiedCards.delete(key);
      return { ...(change?.metadata ?? column), cards: ids.map(key => cards.get(key)) };
    });
    if (changed.size || modifiedCards.size) throw new Error('Orphan board operation');
    next.board = { ...next.board, columns: updated };
  }
  if (!validView(view, next)) throw new Error('Incomplete view delta');
  return next;
}
