// The move of finished rows to the history tab, at the end of a poll and under its lock, one row per poll, and the
// way back. Both save the rows first and compare both tabs afterwards. When that comparison fails, nothing is moved
// on its own any more until the owner turns the setting off and on.
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { readStateJson } from '../../../packages/agent-pool-mcp/src/isolation/state-file.js';
import { writeJsonAtomic } from '../ops/file-lock.js';
import { createArchiveBackups, PRIVATE_FILE } from './archive-backups.js';
import { judgeMove, rowHash, rowName, rowPlaces, rowPosition, rowsNamed } from './archive-rules.js';
import { RowMoveError, rowProblem } from './google-sheets-archive.js';

/** @typedef {import('./archive-rules.js').SheetTabs} SheetTabs */

/**
 * @typedef {object} PendingMove
 * @property {string} name
 * @property {'task'|'history'|null} from null: written from a backup
 * @property {'task'|'history'} to
 * @property {number} row where the row was
 * @property {object[]} stored its cells there
 * @property {ReturnType<typeof rowPlaces>['places']} places
 * @property {string|null} backup
 * @property {boolean} answered
 */

/**
 * @typedef {object} ArchiveState
 * @property {Record<string, string>} seen the rows that could move at the last poll, by name with a hash of their texts
 * @property {Record<string, { hash: string, reason: string }>} kept rows that stay until their texts change
 * @property {PendingMove|null} pending a move that is not compared yet
 * @property {{ at: number, message: string }|null} stopped
 * @property {Record<string, { own: string[], written: string[] }>} strayed rows that moved by mistake: their notes, and
 *   those of the intended row that they got
 */

/** @typedef {{ held: { taskId: string, reason: string }[], stopped: string|null }} ArchiveStatus */

let notesOf = stored => stored.map(cell => cell.note ?? '');

/**
 * @param {object} context
 * @param {import('./task-sources.js').TrackerTaskSource} context.source
 * @param {string} context.installationId
 * @param {{ id: string, number: string }} context.identity
 * @param {import('./tracker-rows.js').TrackerFieldMap} context.fields
 * @param {ReturnType<typeof import('./archive-rules.js').createArchiveRules>} context.finishedRows
 * @param {string} context.stateFile
 * @param {ReturnType<typeof import('./tracker-alert.js').createTrackerAlert>} context.alert
 * @param {import('./tracker-continuity.js').RuntimeFence|null} context.fence
 * @param {() => boolean} context.held
 * @param {() => number} context.now
 */
export function createRowArchive(context) {
  let { source, installationId, identity, fields, finishedRows, stateFile, alert, fence, held, now } = context;
  let { archive } = source;
  let backups = createArchiveBackups(stateFile.replace(/\.json$/, '-backup'), now);
  /** @type {ArchiveStatus} */
  let status = {
    held: [],
    stopped: null,
  };

  /** @returns {ArchiveState} */
  function load() {
    return {
      seen: {},
      kept: {},
      pending: null,
      stopped: null,
      strayed: {},
      ...readStateJson(stateFile, {
        empty: () => ({}),
        label: 'tracker archive state',
      }),
    };
  }

  function save(state) {
    fence?.assertCurrent('update the tracker archive state');
    writeJsonAtomic(stateFile, state, PRIVATE_FILE);
  }

  function blocked(message) {
    alert('archive_blocked', `No row is archived: ${message}`);
  }

  // As the source reads a row: the first column wins for a repeated name.
  function hashOf(header, cells) {
    let texts = {};
    header.forEach((name, index) => {
      if (name && !Object.hasOwn(texts, name)) texts[name] = cells[index];
    });
    return rowHash(texts);
  }

  function headerProblem({ task, history }) {
    if (!isDeepStrictEqual(task.header, history.header)) return 'the header rows of the task tab and the history tab differ.';
    let missing = [identity.id, identity.number, fields.status, fields.progress, fields.finishedAt]
      .filter(name => !task.header.includes(name));
    return missing.length ? `the tabs have no ${missing.map(name => name || 'mapped progress or finish date').join(', ')} column.` : null;
  }

  function tabsProblem(tabs, from) {
    let problem = headerProblem(tabs);
    if (problem) return problem;
    let { repeated } = rowPlaces(tabs, identity);
    if (repeated.length) return `${repeated.join(', ')} is there more than once on the task and history tabs.`;
    let filling = tabs.task.filling ?? tabs.history.filling;
    if (filling) return `the formula in cell ${filling} fills other cells.`;
    // A shift could move that row, and the copy ends with the header.
    let beside = from && tabs[from].beside;
    return beside ? `row ${beside} has text beside the header columns.` : null;
  }

  /**
   * @param {ArchiveState} state
   * @param {SheetTabs} tabs
   */
  function settle(state, tabs) {
    let { pending } = state;
    let problem = headerProblem(tabs);
    let { moved, strayed, ...verdict } = problem ? { moved: false, strayed: [] } : judgeMove(pending, tabs, identity);
    problem ??= verdict.problem ?? (pending.answered && !moved ? 'the row did not change its tab' : null);
    state.pending = null;
    for (let name of strayed) {
      let saved = pending.backup && backups.find(name, pending.backup);
      if (saved) state.strayed[name] = {
        own: notesOf(saved.stored),
        written: notesOf(pending.stored),
      };
    }
    if (problem) {
      state.stopped = {
        at: now(),
        message: `Archiving stopped after the move of ${pending.name}: ${problem}. Nothing more is moved until the setting was off for one poll. POST /api/tracker-queue/restore brings a row back by the name given here; the rows as they were are saved in ${backups.dir}.`,
      };
    } else if (moved) {
      let { header } = tabs[pending.to];
      let [{ cells }] = rowsNamed(tabs[pending.to], pending.name, identity);
      state.kept[pending.name] = {
        hash: hashOf(header, cells),
        reason: 'it was brought back and has not changed since',
      };
      delete state.strayed[pending.name];
    }
    save(state);
    if (problem) alert('archive_stopped', state.stopped.message);
    else if (moved) console.error(`[tracker-queue] moved the row of ${pending.name} to the ${pending.to} tab`);
  }

  /**
   * The one way a row moves, in both directions.
   * @param {ArchiveState} state
   * @param {SheetTabs} tabs
   * @param {{ name: string, from: 'task'|'history'|null, to: 'task'|'history', row: number, stored: object[] }} move
   */
  async function transfer(state, tabs, { name, from, to, row, stored }) {
    let cells = stored.map(cell => cell.formattedValue ?? '');
    let problem = from && rowProblem({ row, cells, stored });
    if (problem) throw new RowMoveError(problem, { row: true });
    let { header, rows, sheetId } = tabs[from ?? to];
    let backup = from && backups.save(header, rows.map(item => ({
      name: rowName(header, item.cells, identity),
      row: item.row,
      stored: item.stored,
    })));
    state.pending = {
      name,
      from,
      to,
      row,
      stored,
      places: rowPlaces(tabs, identity).places,
      backup,
      answered: false,
    };
    save(state);
    try {
      await archive.moveRow({
        stored,
        savedRow: row,
        source: from && {
          sheetId,
          row,
        },
        target: {
          sheetId: tabs[to].sheetId,
          row: rowPosition(cells, tabs[to], identity, archive.headerRow),
        },
      });
    } catch (error) {
      if (error.code === 'row_move_blocked') {
        if (backup) backups.drop(backup);
        state.pending = null;
        save(state);
      }
      throw error;
    }
    state.pending.answered = true;
    save(state);
    settle(state, await archive.readTabs());
  }

  async function archiveRow(state, { taskId: name }) {
    let tabs = await archive.readTabs();
    let problem = tabsProblem(tabs, 'task');
    if (problem) {
      blocked(problem);
      return;
    }
    let [shown] = rowsNamed(tabs.task, name, identity);
    if (!shown) return;
    try {
      if (hashOf(tabs.task.header, shown.cells) !== state.seen[name]) throw new RowMoveError('The row changed while it was read.', { row: true });
      await transfer(state, tabs, {
        name,
        from: 'task',
        to: 'history',
        row: shown.row,
        stored: shown.stored,
      });
      alert.forget('archive_blocked');
    } catch (error) {
      if (error.code !== 'row_move_blocked') throw error;
      if (error.row) {
        state.kept[name] = {
          hash: state.seen[name],
          reason: error.message,
        };
        save(state);
      }
      blocked(`${error.message} (task ${name})`);
    }
  }

  async function pass(state, { tasks, archive: history }) {
    let hashes = new Map(tasks.map(task => [task.taskId, rowHash(task.fields)]));
    let finished = finishedRows(tasks).map(({ task, reason }) => {
      let kept = state.kept[task.taskId];
      return {
        task,
        reason: reason ?? (kept?.hash === hashes.get(task.taskId) ? kept.reason : null),
      };
    });
    status.held = finished.filter(({ reason }) => reason).map(({ task, reason }) => ({
      taskId: task.taskId,
      reason,
    }));
    if (state.stopped || held()) return;
    if (!history) {
      blocked('the history tab is missing or cannot be read.');
      return;
    }
    let before = state.seen;
    let movable = finished.filter(({ reason }) => !reason).map(({ task }) => task);
    state.seen = Object.fromEntries(movable.map(task => [task.taskId, hashes.get(task.taskId)]));
    if (!isDeepStrictEqual(before, state.seen)) save(state);
    let stable = movable.find(task => before[task.taskId] === hashes.get(task.taskId));
    if (stable) await archiveRow(state, stable);
  }

  async function runOnce(listing) {
    let on = archive?.by === installationId;
    if (!on) status.held = [];
    if (!on && !fs.existsSync(stateFile)) return;
    let state = load();
    if (state.pending && archive?.readTabs) settle(state, await archive.readTabs());
    else if (on && archive.readTabs) await pass(state, listing);
    else if (on) blocked('the setting needs "access": "rest" and a history tab.');
    else if (state.stopped) {
      // A stop ends with the setting.
      state.stopped = null;
      state.seen = {};
      save(state);
    }
    status.stopped = state.stopped?.message ?? null;
    if (state.stopped) alert('archive_stopped', state.stopped.message);
    backups.prune();
  }

  return {
    /** @returns {ArchiveStatus} the finished rows that stay on the task tab, as of the last poll */
    status: () => status,
    /**
     * @param {{ tasks: import('./tracker-rows.js').TrackerTask[], archive: object|null }} listing what this poll read
     */
    async run(listing) {
      try {
        await runOnce(listing);
      } catch (error) {
        if (error.code === 'generation_fenced') throw error;
        if (error.code === 'row_move_blocked') {
          blocked(error.message);
          return;
        }
        // An open move is judged by the next poll.
        console.error('[tracker-queue] archiving failed:', error.message);
        alert('archive_failed', `Archiving finished rows failed: ${error.message}`);
      }
    },
    /**
     * Moves a row from the history tab back to the task tab as it is now. Only a row that is on neither tab is written
     * from its last backup.
     * @param {string} name a task ID, or the name an alert gave a row without one
     * @returns {Promise<{ ok: boolean, reason?: string, message?: string }>}
     */
    async restore(name) {
      if (!archive?.readTabs) return { ok: false, reason: 'archive_unsupported' };
      let state = load();
      // The next poll compares that move first.
      if (state.pending) return { ok: false, reason: 'move_unsettled' };
      let tabs = await archive.readTabs();
      if (rowsNamed(tabs.task, name, identity).length) return { ok: false, reason: 'row_present' };
      let found = rowsNamed(tabs.history, name, identity);
      let from = found.length ? /** @type {const} */ ('history') : null;
      let problem = tabsProblem(tabs, from) ?? (found.length > 1 ? `${name} is there more than once.` : null);
      if (problem) return { ok: false, reason: 'blocked', message: problem };
      let row = found[0] ?? backups.find(name);
      if (!row) return { ok: false, reason: 'no_backup' };
      if (!from && !isDeepStrictEqual(row.header, tabs.task.header)) return { ok: false, reason: 'header_changed' };
      let notes = state.strayed[name];
      let stored = notes && from && isDeepStrictEqual(notesOf(row.stored), notes.written)
        ? row.stored.map(({ note: _, ...cell }, index) => (notes.own[index] ? { ...cell, note: notes.own[index] } : cell))
        : row.stored;
      let { stopped } = state;
      try {
        await transfer(state, tabs, {
          name,
          from,
          to: 'task',
          row: row.row,
          stored,
        });
      } catch (error) {
        if (error.code !== 'row_move_blocked') throw error;
        return { ok: false, reason: 'blocked', message: error.message };
      }
      if (state.stopped !== stopped) return { ok: false, reason: 'restored_row_differs', message: state.stopped.message };
      return { ok: true };
    },
  };
}
