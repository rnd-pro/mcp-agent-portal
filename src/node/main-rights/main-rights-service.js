import { randomUUID } from 'node:crypto';

import { recordCallerAction } from '../server/caller-audit.js';
import { MAIN_RIGHT, RightRefusal, rightSpecOf, storedRecord } from './rights.js';
import { prepareForOwner } from './prepare.js';
import { MAIN_RIGHTS_STATE_PATH, saveRecord } from './right-record.js';
import { restartRight } from './restart-right.js';
import { rolesSkillsRight } from './roles-skills-right.js';
import { settingsRight } from './settings-right.js';
import { updateRight } from './update-right.js';
import { workflowRight } from './workflow-right.js';

/**
 * @typedef {import('../server/principal.js').classifyCaller} ClassifyCaller
 *
 * @typedef {object} RightDeps
 * @property {any} sg state graph
 * @property {ReturnType<ClassifyCaller>} caller the verified MAIN caller
 * @property {() => void} assertMain throws when the caller is no longer the verified MAIN run
 * @property {any} context verified tool context of the call
 * @property {any} runtime server functions the rights use (proxy/main-rights-tools.js)
 *
 * @typedef {object} RightChange
 * @property {string} target journal name of the changed thing, never a value
 * @property {any} change what is changed, from checked arguments only
 * @property {any} [before]
 * @property {any} [after]
 * @property {Record<string, any>} [notes] facts shown in the preview
 *
 * @typedef {object} RightHandler
 * @property {(deps: RightDeps, args: any) => RightChange|Promise<RightChange>} preview changes nothing
 * @property {(deps: RightDeps, change: RightChange, steps: {announce: () => string, fail: () => void}) => unknown} apply `announce` writes the
 *   history entry and the journal row and returns the id of the entry; every handler calls it after its checks and before it changes anything. `fail`
 *   records an error that comes after the answer.
 * @property {(deps: RightDeps, record: RightChange) => boolean} [holds] true while the changed thing has the new value;
 *   present with `undo`
 * @property {(deps: RightDeps, record: {id: string}) => {ended: boolean, ok: boolean}|null} [outcome] of a change whose
 *   result comes after the answer: its entry stays pending until then, and null means that it never began
 * @property {(deps: RightDeps, record: RightChange, steps: {announce: () => void}) => unknown} [undo] absent when the
 *   right has no undo; `announce` writes the history entries, after the checks and before the change
 */

export { MAIN_RIGHTS_STATE_PATH } from './right-record.js';
export const PREVIEW_TTL_MS = 5 * 60 * 1000;

const HISTORY_VIEW_LIMIT = 50;

/** @type {Readonly<Record<string, RightHandler>>} */
const HANDLERS = Object.freeze({
  [MAIN_RIGHT.RESTART]: restartRight,
  [MAIN_RIGHT.UPDATE]: updateRight,
  [MAIN_RIGHT.SETTINGS]: settingsRight,
  [MAIN_RIGHT.ROLES_SKILLS]: rolesSkillsRight,
  [MAIN_RIGHT.WORKFLOW]: workflowRight,
});

const previews = new Map();

/**
 * Drop every pending preview (tests). No previewId survives a process.
 * @returns {void}
 */
export function resetPendingPreviews() {
  previews.clear();
}

/**
 * Journal one step of a right: names and a reason code, never a value or a request text.
 * @param {any} sg state graph
 * @param {ReturnType<ClassifyCaller>} caller
 * @param {{action: string, target: string, result: 'accepted'|'refused'|'failed', reason?: string|null}} row
 * @returns {void}
 */
export function journalRight(sg, caller, { action, target, result, reason = null }) {
  recordCallerAction(sg, { caller, action: `main_right.${action}`, target, result, reason });
}

/**
 * Run one step and turn a refusal or an error into an answer with one journal row.
 * @param {RightDeps} deps
 * @param {{action: string, target: string}} step
 * @param {() => Promise<object>} work
 * @returns {Promise<object>}
 */
async function answered({ sg, caller }, step, work) {
  try {
    return await work();
  } catch (error) {
    let refused = error instanceof RightRefusal;
    journalRight(sg, caller, {
      ...step,
      result: refused ? 'refused' : 'failed',
      reason: refused ? error.code : 'error',
    });
    return { ok: false, error: error.message };
  }
}

function dropExpired(now) {
  for (let [id, entry] of previews) {
    if (now > entry.expiresAt) previews.delete(id);
  }
}

/**
 * Preview one change. Nothing is changed; the answer holds the one-use id that `apply` needs.
 * @param {RightDeps} deps
 * @param {{right: string}} args arguments with the fields of the right only
 * @returns {Promise<object>}
 */
export function previewRight(deps, args) {
  let { sg, caller } = deps;
  let { right, ...input } = args;
  return answered(deps, { action: 'preview', target: `right.${right}` }, async () => {
    let { undo, undoNote } = rightSpecOf(right);
    let { target, change, before = null, after = null, notes = {} } = await HANDLERS[right].preview(deps, input);
    let now = Date.now();
    dropExpired(now);
    let previewId = randomUUID();
    let expiresAt = now + PREVIEW_TTL_MS;
    previews.set(previewId, {
      right,
      target,
      change,
      before,
      after,
      taskId: caller.taskId,
      expiresAt,
    });
    journalRight(sg, caller, { action: 'preview', target, result: 'accepted' });
    return {
      ok: true,
      right,
      target,
      change,
      before,
      after,
      ...notes,
      undo,
      undoNote,
      previewId,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  });
}

/**
 * Store a change MAIN may not apply for the owner. Nothing is applied, now or later.
 * @param {RightDeps} deps
 * @param {{subject?: unknown, change?: unknown, reason?: unknown}} args
 * @returns {Promise<object>}
 */
export function prepareChange(deps, args) {
  return answered(deps, { action: 'prepare', target: 'owner_change' }, async () => {
    let { target, answer } = await prepareForOwner(deps, args);
    journalRight(deps.sg, deps.caller, { action: 'prepare', target, result: 'accepted' });
    return { ok: true, applied: false, ...answer };
  });
}

/** Whether the thing a record is about has its new value; false when that cannot be read. */
function stillHolds(deps, record) {
  try {
    return HANDLERS[record.right].holds?.(deps, record) === true;
  } catch {
    return false;
  }
}

/** The result of an entry whose process is gone, or null while it is still to come. */
function settledState(deps, record) {
  let { outcome } = HANDLERS[record.right];
  if (!outcome) return { failed: !stillHolds(deps, record) };
  let result;
  try {
    result = outcome(deps, record);
  } catch {
    return null;
  }
  return result && !result.ended ? null : { failed: !result?.ok };
}

function recordOf(caller, action, { right, target, change, before, after }) {
  return {
    id: randomUUID(),
    right,
    action,
    target,
    change,
    before,
    after,
    taskId: caller.taskId,
    undoneBy: null,
    failed: false,
    pending: false,
    at: new Date().toISOString(),
  };
}

// Entries whose change is being made by this process. A pending entry outside this set was left by a process that ended.
const inProgress = new Set();

/**
 * Settle the entries a process left pending when it ended between the entry and the change: the real value decides.
 * @param {RightDeps} deps
 * @returns {void}
 */
function settlePending(deps) {
  let records = deps.sg.get(MAIN_RIGHTS_STATE_PATH) ?? {};
  let left = Object.values(records).filter(record => record.pending && !inProgress.has(record.id));
  // The latest first: whether an undo took place decides whether its change can still be undone.
  for (let record of left.sort((a, b) => String(b.at).localeCompare(String(a.at)))) {
    if (record.action === 'apply') {
      let settled = settledState(deps, record);
      if (settled) saveRecord(deps.sg, { ...record, pending: false, ...settled });
      continue;
    }
    let undone = storedRecord(deps.sg, MAIN_RIGHTS_STATE_PATH, record.undoes);
    if (undone && stillHolds(deps, undone)) {
      saveRecord(deps.sg, { ...undone, undoneBy: null }, { ...record, pending: false, failed: true });
    } else saveRecord(deps.sg, { ...record, pending: false });
  }
}

function takePreview(caller, previewId) {
  let entry = typeof previewId === 'string' ? previews.get(previewId) : undefined;
  if (!entry) return { refusal: new RightRefusal('unknown_preview', 'No pending preview with this id (unknown, used, or never issued)') };
  previews.delete(previewId);
  if (entry.taskId !== caller.taskId) return { entry, refusal: new RightRefusal('foreign_preview', 'The preview belongs to another run') };
  if (Date.now() > entry.expiresAt) return { entry, refusal: new RightRefusal('expired_preview', 'The preview has expired; preview again') };
  return { entry, refusal: null };
}

/**
 * Apply one pending preview. The preview is consumed on the first call, is bound to the MAIN task that made it and
 * expires; the handler applies only what the preview showed.
 * @param {RightDeps} deps
 * @param {{previewId?: unknown}} args
 * @returns {Promise<object>}
 */
export function applyPreview(deps, args) {
  let { sg, caller } = deps;
  settlePending(deps);
  let { entry, refusal } = takePreview(caller, args.previewId);
  return answered(deps, { action: 'apply', target: entry?.target ?? 'preview' }, async () => {
    if (refusal) throw refusal;
    let handler = HANDLERS[entry.right];
    let record = null;
    let announce = () => {
      record = recordOf(caller, 'apply', entry);
      inProgress.add(record.id);
      // Only a right whose result can be read back has a pending entry.
      saveRecord(sg, { ...record, pending: Boolean(handler.holds || handler.outcome) });
      journalRight(sg, caller, { action: 'apply', target: entry.target, result: 'accepted' });
      return record.id;
    };
    let fail = () => {
      saveRecord(sg, { ...record, failed: true });
      journalRight(sg, caller, { action: 'apply', target: entry.target, result: 'failed', reason: 'error' });
    };
    try {
      await handler.apply(deps, entry, { announce, fail });
    } catch (error) {
      if (!record) throw error;
      if (stillHolds(deps, entry)) {
        saveRecord(sg, record);
        journalRight(sg, caller, { action: 'apply', target: entry.target, result: 'failed', reason: 'error_after_change' });
        return { ok: false, applied: true, recordId: record.id, error: `${error.message} The change is in place; undo it with the recordId.` };
      }
      saveRecord(sg, { ...record, failed: true });
      throw error;
    } finally {
      inProgress.delete(record?.id);
    }
    if (handler.holds) saveRecord(sg, record);
    return {
      ok: true,
      recordId: record.id,
      right: entry.right,
      target: entry.target,
      after: entry.after,
      ...(handler.outcome ? { pending: true } : {}),
    };
  });
}

function appliedRecord(sg, recordId) {
  let record = storedRecord(sg, MAIN_RIGHTS_STATE_PATH, recordId);
  if (record?.action !== 'apply' || record.failed) return null;
  // A pending change of a right without undo is found, so that the refusal names the real reason.
  return record.pending && HANDLERS[record.right].undo ? null : record;
}

/**
 * Undo an applied change. Refused when the record is not an applied change, was already undone, its right has no undo,
 * or the current value is no longer the value the change set.
 * @param {RightDeps} deps
 * @param {{recordId?: unknown}} args
 * @returns {Promise<object>}
 */
export function undoRecord(deps, args) {
  let { sg, caller } = deps;
  settlePending(deps);
  let record = appliedRecord(sg, args.recordId);
  return answered(deps, { action: 'undo', target: record?.target ?? 'record' }, async () => {
    if (!record) throw new RightRefusal('unknown_record', 'No applied change with this id');
    if (record.undoneBy) throw new RightRefusal('already_undone', 'This change was already undone');
    let handler = HANDLERS[record.right];
    if (!handler.undo) throw new RightRefusal('no_undo', rightSpecOf(record.right).undoNote);
    let undone = { ...recordOf(caller, 'undo', { ...record, before: record.after, after: record.before }), undoes: record.id };
    let announced = false;
    let announce = () => {
      inProgress.add(undone.id);
      saveRecord(sg, { ...undone, pending: true }, { ...record, undoneBy: undone.id });
      announced = true;
    };
    try {
      await handler.undo(deps, record, { announce });
    } catch (error) {
      // An undo that did not take place leaves the change open to another undo.
      if (announced && stillHolds(deps, record)) saveRecord(sg, record, { ...undone, failed: true });
      else if (announced) saveRecord(sg, undone);
      throw error;
    } finally {
      inProgress.delete(undone.id);
    }
    saveRecord(sg, undone);
    journalRight(sg, caller, { action: 'undo', target: record.target, result: 'accepted' });
    return { ok: true, recordId: undone.id, right: record.right, target: record.target, after: record.before };
  });
}

/**
 * The latest applied and undone changes, newest last.
 * @param {RightDeps} deps
 * @returns {object[]}
 */
export function rightsHistory(deps) {
  settlePending(deps);
  return Object.values(deps.sg.get(MAIN_RIGHTS_STATE_PATH) ?? {})
    .sort((a, b) => String(a.at).localeCompare(String(b.at)))
    .slice(-HISTORY_VIEW_LIMIT);
}
