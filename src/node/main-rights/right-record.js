import { storedRecord } from './rights.js';

export const MAIN_RIGHTS_STATE_PATH = 'mainRights';

const SOURCE = 'main-rights';

/**
 * @param {any} sg state graph
 * @param {...any} records history entries of the rights
 * @returns {void}
 */
export function saveRecord(sg, ...records) {
  sg.commit(records.map(record => ({
    op: 'set',
    path: `${MAIN_RIGHTS_STATE_PATH}/${record.id}`,
    value: record,
  })), SOURCE, { durable: true });
}

/**
 * Give a pending entry the result that came after its answer.
 * @param {any} sg state graph
 * @param {string} id
 * @param {boolean} ok
 * @returns {void}
 */
export function settleRight(sg, id, ok) {
  let record = storedRecord(sg, MAIN_RIGHTS_STATE_PATH, id);
  if (record?.pending) saveRecord(sg, { ...record, pending: false, failed: !ok });
}
