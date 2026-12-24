// The rows of the improvement proposals in the owner's tracker: one standing row for the discussion card and one per
// approved item. The Portal is the source; a row starts nothing and no edit of it comes back.
//
// A row is reserved durably before it is written and looked up by its Task ID before every attempt, so a crash or a
// lost answer never makes a second one. Once a person changed a cell the Portal writes, the Portal leaves that row
// alone and shows the conflict, until the cell holds the Portal's value again.
import crypto from 'node:crypto';
import path from 'node:path';

import { tryFileLock } from '../ops/file-lock.js';
import { mirrorTaskId } from '../tracker-queue/mirror-rows.js';
import { reportDisplacedWrite } from '../tracker-queue/displaced-writes.js';
import { displacedReport, judgeWrite } from '../tracker-queue/row-check.js';
import { progressCell, timeCell } from '../tracker-queue/tracker-rows.js';
import { standingRow, taskRow } from './tracker-row-content.js';

/**
 * @typedef {{code: 'edited'|'duplicate_rows'|'row_missing', rows: string[], columns: string[]}} RowConflict
 * @typedef {object} RowRecord
 * @property {string} taskId
 * @property {number|null} attemptedAt the last attempt to add the row
 * @property {number|null} confirmedAt when the row was read back after the settle time
 * @property {Record<string, string>} shown the texts the row last held, by role
 * @property {Record<string, string>|null} sending the texts of a write whose outcome is not read back yet
 * @property {{write: import('../tracker-queue/row-check.js').WriteCheck, progress?: number, finished: boolean}} [unconfirmed] a
 *   write that got no answer, or whose check got none, with what the row shows once it is found there
 * @property {number} [progress]
 * @property {boolean} [finished]
 * @property {RowConflict|null} conflict
 *
 * @typedef {object} RowsState
 * @property {number} since when the synchronisation was switched on
 * @property {string} standingId
 * @property {Record<string, RowRecord>} rows by Task ID
 * @property {{updated: number, retries: number}} counters
 * @property {{code: string, message: string, at: number, failures: number, retryAt: number|null}|null} problem
 * @property {number|null} syncedAt the last pass that reached the tracker
 */

const ROOT = 'improvementProposalRows';
const LOCK_STALE_MS = 30 * 60_000;
const FIRST_RETRY_MS = 60_000;
const LAST_RETRY_MS = 60 * 60_000;
// With nothing to write, the sheet is still read now and then to notice a person's change.
const CHECK_MS = 10 * 60_000;
// Problems the owner solves in the settings; everything else is retried with a growing delay.
const SETUP_PROBLEMS = new Set([
  'tracker_missing',
  'source_unsupported',
  'workspace_missing',
  'write_permission_missing',
  'sign_in_required',
  'fields_unusable',
  'other_installation',
]);

const normal = value => String(value ?? '').replace(/\r\n/g, '\n').trim();

/**
 * What the owner sees on the card, from the stored state alone.
 * @param {{get: (path: string) => any}} stateGraph
 * @param {boolean} enabled
 */
export function trackerRowsStatus(stateGraph, enabled) {
  /** @type {RowsState|undefined} */
  let state = stateGraph.get(ROOT);
  let rows = Object.values(state?.rows ?? {});
  let conflicts = rows.filter(row => row.conflict).map(({ taskId, conflict }) => ({
    taskId,
    ...conflict,
  }));
  return {
    enabled,
    problem: enabled ? state?.problem ?? null : null,
    syncedAt: state?.syncedAt ?? null,
    conflicts,
    counters: {
      created: rows.filter(row => row.confirmedAt).length,
      updated: state?.counters.updated ?? 0,
      retries: state?.counters.retries ?? 0,
      conflicts: conflicts.length,
      // A mirror row taken as a task would leave a card that names its Task ID.
      tasksFromRows: Object.values(stateGraph.get('workflowCards') ?? {})
        .filter(card => rows.some(row => row.taskId === card.metadata?.tracker?.taskId)).length,
    },
  };
}

/**
 * @param {object} deps
 * @param {{get: Function, commit: Function}} deps.stateGraph
 * @param {Record<string, any>} deps.service the board service
 * @param {() => boolean} deps.enabled
 * @param {() => ReturnType<typeof import('./tracker-row-target.js').rowTarget>} deps.target throws when rows cannot be written
 * @param {() => boolean} [deps.held] a runtime handover holds all tracker writes
 * @param {() => import('./tracker-row-proposals.js').ListedProposal[]} deps.items the items with the outcome of their tasks
 * @param {string} deps.lockDir the tracker queue's state folder
 * @param {(alert: import('../tracker-queue/tracker-queue.js').TrackerAlert) => void} [deps.onAlert]
 * @param {() => number} [deps.now]
 * @param {(ms: number) => Promise<void>} [deps.sleep]
 */
export function createTrackerRows(deps) {
  let { stateGraph, service, enabled, target, held = () => false, items, lockDir, onAlert = () => {} } = deps;
  let { now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = deps;
  /** @type {Promise<void>|null} */
  let running = null;
  let readAt = 0;
  let readFor = '';

  /** @returns {RowsState|null} */
  let read = () => structuredClone(stateGraph.get(ROOT) ?? null);
  let save = (state) => {
    stateGraph.commit([
      {
        op: 'set',
        path: ROOT,
        value: state,
      },
    ], 'improvement-proposals', { durable: true });
  };

  function wantedRows(state, statuses) {
    let list = items();
    if (!list.length) return new Map();
    let wanted = new Map([[state.standingId, standingRow(list, statuses)]]);
    for (let item of list) {
      for (let task of item.tasks) {
        let taskId = mirrorTaskId(task.cardId);
        // A task that was over before the switch was turned on gets no row.
        let due = state.rows[taskId] || task.status === 'created' || task.approvedAt >= state.since;
        if (task.status !== 'reserved' && due) wanted.set(taskId, taskRow(service, item, task, statuses));
      }
    }
    return wanted;
  }

  function patchOf(content, columns, tools, record = null) {
    let { source, dateFormat } = tools;
    let entries = Object.entries(content.texts)
      .filter(([role, value]) => role !== 'commitId' && (!record || normal(value) !== normal(record.shown[role])))
      .map(([role, value]) => [columns[role], value]);
    if (content.progress !== undefined && content.progress !== record?.progress) {
      entries.push([columns.progress, progressCell(source, content.progress)]);
    }
    if (!record) {
      entries.push([columns.title, content.fixed.title], [columns.description, content.fixed.description]);
      if (content.startedAt) entries.push([columns.startedAt, timeCell(source, content.startedAt, dateFormat)]);
    }
    if (content.finishedAt && !record?.finished) {
      entries.push([columns.finishedAt, timeCell(source, content.finishedAt, dateFormat)]);
    }
    let patch = Object.fromEntries(entries.filter(([name]) => name));
    if (Object.keys(patch).length && columns.lastUpdate) patch[columns.lastUpdate] = timeCell(source, now(), dateFormat);
    return patch;
  }

  // The compared roles that have a column, by column name.
  function comparedTexts(texts, columns) {
    return Object.entries(texts).filter(([role]) => columns[role]);
  }

  function editedColumns(record, content, row, columns) {
    let edited = comparedTexts(record.shown, columns).filter(([role, shown]) => {
      let cell = normal(row.fields[columns[role]]);
      return ![shown, record.sending?.[role], content.texts[role]].some(value => value !== undefined && normal(value) === cell);
    }).map(([role]) => columns[role]);
    if (columns.assignee && normal(row.fields[columns.assignee])) edited.push(columns.assignee);
    return edited;
  }

  function conflictOf(record, content, found, columns) {
    if (found.length > 1) {
      return {
        code: 'duplicate_rows',
        rows: found.map(row => row.rowKey),
        columns: [],
      };
    }
    if (!found.length) {
      return record.confirmedAt ? {
        code: 'row_missing',
        rows: [],
        columns: [],
      } : null;
    }
    let edited = editedColumns(record, content, found[0], columns);
    return edited.length ? {
      code: 'edited',
      rows: [found[0].rowKey],
      columns: edited,
    } : null;
  }

  async function readRows(tools) {
    let { source, columns } = tools;
    let rows = await source.listRows();
    let names = Object.entries(columns).filter(([role, name]) => name && role !== 'commitId').map(([, name]) => name);
    let missing = rows.length ? names.filter(name => !Object.hasOwn(rows[0].fields, name)) : [];
    if (missing.length) {
      throw Object.assign(new Error(`The tracker sheet has no ${missing.join(', ')} column.`), { code: 'missing_fields' });
    }
    return {
      rows,
      find: taskId => rows.filter(row => normal(row.fields[columns.id]) === taskId),
    };
  }

  function reportDisplaced(taskId, report) {
    reportDisplacedWrite({
      stateDir: lockDir,
      taskId,
      report,
      onAlert,
      now,
    });
  }

  /** Looks for a write that was not confirmed; one that hit another row is reported and written anew. */
  function settleWrite(record, rows) {
    let { write, progress, finished } = record.unconfirmed;
    let verdict = judgeWrite(write, rows);
    let report = displacedReport(verdict, write);
    if (report) reportDisplaced(record.taskId, report);
    if (verdict.landed) {
      record.shown = { ...record.shown, ...record.sending };
      record.progress = progress;
      record.finished = finished;
    }
    if (verdict.landed || report) record.sending = null;
    record.unconfirmed = undefined;
  }

  async function addRow(state, record, content, tools) {
    let { source, columns } = tools;
    // An attempt a restart cut short; a failed pass counts its own retry.
    if (record.attemptedAt && !state.problem) state.counters.retries += 1;
    record.attemptedAt = now();
    record.shown = {
      ...content.texts,
      commitId: '',
    };
    record.progress = content.progress;
    record.finished = Boolean(content.finishedAt);
    save(state);
    await source.appendRow({
      [columns.id]: record.taskId,
      ...patchOf(content, columns, tools),
    }, columns.id, tools.identity?.number);
  }

  async function updateRow(state, record, content, row, tools) {
    let { source, columns, identity } = tools;
    let patch = patchOf(content, columns, tools, record);
    let texts = { ...content.texts };
    if (!columns.commitId || !Object.hasOwn(row.fields, columns.commitId)) delete texts.commitId;
    if (texts.commitId !== undefined && normal(texts.commitId) !== normal(record.shown.commitId)) patch[columns.commitId] = texts.commitId;
    if (columns.finishedAt && normal(row.fields[columns.finishedAt])) delete patch[columns.finishedAt];
    if (!Object.keys(patch).length) return;
    record.sending = texts;
    save(state);
    let guarded = [columns.id, columns.assignee, ...comparedTexts(record.shown, columns).map(([role]) => columns[role])];
    await source.updateRow(row.rowKey, patch, Object.fromEntries(guarded.filter(Boolean).map(name => [name, row.fields[name] ?? ''])), identity);
    record.shown = { ...record.shown, ...texts };
    record.sending = null;
    record.progress = content.progress ?? record.progress;
    record.finished ||= Boolean(content.finishedAt);
    state.counters.updated += 1;
    save(state);
  }

  /** Reads the row back; a write whose answer was lost is taken over when the row holds it. */
  function observe(record, content, found, columns) {
    record.conflict = conflictOf(record, content, found, columns);
    if (record.conflict || !found.length) return;
    record.confirmedAt ??= now();
    if (!record.sending) return;
    let landed = comparedTexts(record.sending, columns)
      .every(([role, value]) => normal(found[0].fields[columns[role]]) === normal(value));
    if (landed) record.shown = { ...record.shown, ...record.sending };
    record.sending = null;
  }

  async function syncRows(state, wanted, tools) {
    let { columns, settleMs } = tools;
    let { rows, find } = await readRows(tools);
    for (let record of Object.values(state.rows)) if (record.unconfirmed) settleWrite(record, rows);
    save(state);
    let added = false;
    let retryMs = Math.max(FIRST_RETRY_MS, settleMs * 2);
    for (let [taskId, content] of wanted) {
      let record = state.rows[taskId] ??= {
        taskId,
        attemptedAt: null,
        confirmedAt: null,
        shown: {},
        sending: null,
        conflict: null,
      };
      let found = find(taskId);
      if (found.length || record.confirmedAt) {
        observe(record, content, found, columns);
        if (record.conflict) continue;
        try {
          await updateRow(state, record, content, found[0], tools);
        } catch (error) {
          if (error.code === 'write_unconfirmed') {
            state.rows[taskId].unconfirmed = {
              write: error.check,
              progress: content.progress ?? record.progress,
              finished: record.finished || Boolean(content.finishedAt),
            };
          }
          // A person or another writer was faster; the next pass looks at the row again.
          if (error.code !== 'row_changed') throw error;
          if (error.displaced) reportDisplaced(taskId, error.report);
          readFor = '';
        }
      } else if (!record.attemptedAt || now() - record.attemptedAt >= retryMs) {
        await addRow(state, record, content, tools);
        added = true;
      }
    }
    if (!added) return;
    await sleep(settleMs);
    ({ find } = await readRows(tools));
    for (let [taskId, content] of wanted) {
      if (!state.rows[taskId].confirmedAt) observe(state.rows[taskId], content, find(taskId), columns);
    }
  }

  function noteProblem(state, error) {
    let code = error.code ?? 'failed';
    let setup = SETUP_PROBLEMS.has(code);
    let failures = setup ? 0 : (state.problem?.failures ?? 0) + 1;
    if (setup && state.problem?.code === code) return;
    state.problem = {
      code,
      message: error.message,
      at: now(),
      failures,
      retryAt: setup ? null : now() + Math.min(LAST_RETRY_MS, FIRST_RETRY_MS * 2 ** (failures - 1)),
    };
    save(state);
  }

  async function pass() {
    let state = read();
    if (!enabled()) {
      if (state?.since) save({ ...state, since: 0, problem: null });
      return;
    }
    if (held() || (state?.problem?.retryAt ?? 0) > now()) return;
    state ??= {
      since: 0,
      standingId: mirrorTaskId(`card-${crypto.randomBytes(4).toString('hex')}`),
      rows: {},
      counters: {
        updated: 0,
        retries: 0,
      },
      problem: null,
      syncedAt: null,
    };
    if (!state.since) {
      state.since = now();
      // Turning the switch on again asks for the removed rows anew.
      for (let { taskId, conflict } of Object.values(state.rows)) {
        if (conflict?.code === 'row_missing') delete state.rows[taskId];
      }
    }
    let release = null;
    try {
      let tools = target();
      let wanted = wantedRows(state, tools.statuses);
      let settled = [...wanted.keys()].every(taskId => state.rows[taskId]?.confirmedAt);
      let signature = JSON.stringify([...wanted]);
      if (!state.problem && settled && signature === readFor && now() - readAt < CHECK_MS) return;
      release = tryFileLock(path.join(lockDir, 'improvement-proposal-rows.lock'), { staleMs: LOCK_STALE_MS });
      if (!release) return;
      if (state.problem?.failures) state.counters.retries += 1;
      readFor = signature;
      if (wanted.size) await syncRows(state, wanted, tools);
      readAt = now();
      state.problem = null;
      state.syncedAt = readAt;
      save(state);
    } catch (error) {
      if (error.code === 'generation_fenced') return;
      noteProblem(state, error);
    } finally {
      release?.();
    }
  }

  return {
    /** One pass; a call during a pass joins it. It never rejects, so no caller waits for or fails with the tracker. */
    sync() {
      running ??= pass().catch((error) => {
        console.error('[improvement-proposals] tracker rows:', error.message);
      }).finally(() => {
        running = null;
      });
      return running;
    },
  };
}
