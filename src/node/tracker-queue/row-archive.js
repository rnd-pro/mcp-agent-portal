// The move of finished rows to the history tab, at the end of a poll and under its lock, one row per poll, and the
// way back. Both save the rows first and compare both tabs afterwards. When that comparison fails, nothing is moved
// on its own any more until the owner turns the setting off and on.
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { readStateJson } from '../../../packages/agent-pool-mcp/src/isolation/state-file.js';
import { writeJsonAtomic } from '../ops/file-lock.js';
import { createArchiveBackups, PRIVATE_FILE } from './archive-backups.js';
import { judgeMove, plainNumber, rowHash, rowName, rowPlaces, rowPosition, rowsNamed } from './archive-rules.js';
import { isFormula, RowMoveError, rowContent, rowProblem } from './google-sheets-archive.js';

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
 * @property {Record<string, string>} seen the rows that could move at the last poll, by name with a hash of their content
 * @property {Record<string, { hash: string, shown: string, reason: string }>} kept rows that stay until their content changes;
 *   `shown`: a hash of their texts, which saves the look at the formulas
 * @property {PendingMove|null} pending a move that is not compared yet
 * @property {{ at: number, message: string }|null} stopped
 * @property {Record<string, StrayedRow>} strayed rows that moved by mistake and still are where that move left them
 */

/**
 * @typedef {object} StrayedRow
 * @property {string[]} own its notes
 * @property {string[]} written the notes of the intended row, which it got
 * @property {'task'|'history'} to the tab it got to
 * @property {string[]} header the columns at that time
 * @property {Record<string, string>} content its texts and formulas by column
 */

/** @typedef {{ held: { taskId: string, reason: string }[], stopped: string|null }} ArchiveStatus */

// A restore reads the tabs again when somebody edits or shifts the row meanwhile.
const RESTORE_TRIES = 3;

let notesOf = stored => stored.map(cell => cell.note ?? '');
let textsOf = stored => stored.map(cell => cell.formattedValue ?? '');

// The cells of a row with the notes that a wrong move replaced.
function withOwnNotes(stored, header, notes) {
  if (!notes || !isDeepStrictEqual(header, notes.header)) return stored;
  return stored.map(({ note: _, ...cell }, index) => (notes.own[index] ? { ...cell, note: notes.own[index] } : cell));
}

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
 * @param {() => boolean} context.writeOpen whether a write to the sheet is not confirmed yet; it is looked for by its row
 * @param {string} [context.ownColumn] a column the queue keeps up to date itself, so that its text is no change
 * @param {() => number} context.now
 */
export function createRowArchive(context) {
  let { source, installationId, identity, fields, finishedRows, stateFile, alert, fence, held, writeOpen, ownColumn, now } = context;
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

  // By column as the source reads a row: the first one wins for a repeated name.
  function byColumn(header, values) {
    let result = {};
    header.forEach((name, index) => {
      if (name && name !== ownColumn && !Object.hasOwn(result, name)) result[name] = values[index];
    });
    return result;
  }

  // The mark of a row that a wrong move took ends once the row stands elsewhere, or no longer has the notes it got. On
  // the task tab it also ends once the row says something else, because it is in use there.
  function keepStrayed(state, unchanged) {
    let gone = Object.keys(state.strayed).filter(name => !state.strayed[name]?.header || !unchanged(name, state.strayed[name]));
    if (!gone.length) return;
    for (let name of gone) delete state.strayed[name];
    save(state);
  }

  // Under other headers the row may only seem to be missing.
  let findable = (name, columns) => !name.startsWith('row:') && [identity.id, identity.number].every(item => columns.includes(item));

  // A poll reads neither notes nor formulas.
  function checkStrayedTexts(state, { tasks, archive: history }) {
    let nameOf = ({ fields: texts }) => {
      let number = plainNumber(texts[identity.number]);
      return texts[identity.id]?.trim() || (number ? `#${number}` : null);
    };
    if (history) keepStrayed(state, (name, { to, header, content }) => {
      let rows = to === 'task' ? tasks : history.tasks;
      let columns = Object.keys(rows[0]?.fields ?? {});
      if (rows.length && !findable(name, columns)) return true;
      let found = rows.filter(task => nameOf(task) === name);
      if (found.length !== 1) return false;
      return to === 'history' || !isDeepStrictEqual(new Set(columns), new Set(header.filter(Boolean)))
        || Object.entries(content).every(([column, text]) => text.startsWith('=') || found[0].fields[column] === text);
    });
  }

  function checkStrayedRows(state, tabs) {
    keepStrayed(state, (name, { to, header, content, written }) => {
      let sameHeader = isDeepStrictEqual(tabs[to].header, header);
      if (!sameHeader && !findable(name, tabs[to].header)) return true;
      let found = rowsNamed(tabs[to], name, identity);
      if (found.length !== 1) return false;
      return !sameHeader || (isDeepStrictEqual(notesOf(found[0].stored), written)
        && (to === 'history' || isDeepStrictEqual(byColumn(header, rowContent(found[0])), content)));
    });
  }

  let contentHash = (header, row) => rowHash(byColumn(header, rowContent(row)));
  let shownHash = fieldTexts => rowHash(byColumn(Object.keys(fieldTexts), Object.values(fieldTexts)));

  // The rules saw the texts of the poll. A formula may show something else by now.
  function agrees(task, header, { cells, stored }) {
    let texts = Object.entries(byColumn(header, cells));
    let formulas = byColumn(header, stored);
    return texts.every(([name, text]) => isFormula(formulas[name]) || task.fields[name] === text);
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
    for (let tab of /** @type {const} */ (['task', 'history'])) {
      if (tabs[tab].filling) return `the formula in cell ${tabs[tab].filling} of the ${tab} tab fills other cells.`;
    }
    // A shift could move that row, and the copy ends with the header.
    let beside = from && tabs[from].rows.find(row => row.beside);
    return beside ? `row ${beside.row} of the ${from} tab has text or a note beside the header columns.` : null;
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
        to: pending.to,
        header: saved.header,
        content: byColumn(saved.header, rowContent({
          ...saved,
          cells: textsOf(saved.stored),
        })),
      };
    }
    if (problem) {
      state.stopped = {
        at: now(),
        message: `Archiving stopped after the move of ${pending.name}: ${problem}. Nothing more is moved until the setting was off for one poll. POST /api/tracker-queue/restore takes a row that moved by mistake back by the name given here, from the task tab only while it is unchanged. If it answers row_present, move the row by hand; header_changed means that the columns differ from those at that time: change them back or move the row by hand. The rows as they were, with their notes, are saved in ${backups.dir}.`,
      };
    } else if (moved) {
      let { header } = tabs[pending.to];
      let [row] = rowsNamed(tabs[pending.to], pending.name, identity);
      state.kept[pending.name] = {
        hash: contentHash(header, row),
        shown: shownHash(byColumn(header, row.cells)),
        reason: 'it was brought back and has not changed since',
      };
      delete state.strayed[pending.name];
    }
    if (!problem && pending.backup) backups.keepOnly(pending.backup, pending.name);
    save(state);
    if (problem) alert('archive_stopped', state.stopped.message);
    else if (moved) console.error(`[tracker-queue] moved the row of ${pending.name} to the ${pending.to} tab`);
  }

  /**
   * The one way a row moves, in both directions.
   * @param {ArchiveState} state
   * @param {SheetTabs} tabs
   * @param {{ name: string, from: 'task'|'history'|null, to: 'task'|'history', row: number, stored: object[], read?: object[] }} move
   *   `read`: the cells as read, when others shall be written
   */
  async function transfer(state, tabs, { name, from, to, row, stored, read = stored }) {
    let cells = textsOf(stored);
    let problem = from && rowProblem({ row, cells, stored }, archive.headerRow);
    if (problem) throw new RowMoveError(problem, { row: true });
    let { header, rows, sheetId, columns } = tabs[from ?? to];
    let backup = from && backups.save(header, rows.map(item => ({
      name: rowName(header, item, identity),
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
        read,
        savedRow: row,
        source: from && {
          tab: from,
          sheetId,
          columns,
          row,
        },
        target: {
          sheetId: tabs[to].sheetId,
          columns: tabs[to].columns,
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

  async function archiveRow(state, tabs, { name, row, hash, shown }) {
    try {
      await transfer(state, tabs, {
        name,
        from: 'task',
        to: 'history',
        row: row.row,
        stored: withOwnNotes(row.stored, tabs.task.header, state.strayed[name]),
        read: row.stored,
      });
      alert.forget('archive_blocked');
    } catch (error) {
      if (error.code !== 'row_move_blocked') throw error;
      // The next poll looks again.
      if (error.changed) return;
      if (error.row) {
        state.kept[name] = {
          hash,
          shown,
          reason: error.message,
        };
        save(state);
      }
      blocked(`${error.message} (task ${name})`);
    }
  }

  // The rows whose content, with the formulas, is the same as at the last poll. A row that stays is held again.
  function stableRows(state, { header, rows }, tasks) {
    let before = state.seen;
    let known = structuredClone(state.kept);
    state.seen = {};
    let stable = [];
    for (let task of tasks) {
      let name = task.taskId;
      let [row] = rowsNamed({ header, rows }, name, identity);
      if (!row || !agrees(task, header, row)) continue;
      let hash = contentHash(header, row);
      let shown = shownHash(task.fields);
      let kept = state.kept[name];
      if (kept?.hash === hash) {
        kept.shown = shown;
        status.held.push({
          taskId: name,
          reason: kept.reason,
        });
        continue;
      }
      state.seen[name] = hash;
      if (before[name] === hash) stable.push({
        name,
        row,
        hash,
        shown,
      });
    }
    if (!isDeepStrictEqual([before, known], [state.seen, state.kept])) save(state);
    return stable;
  }

  async function pass(state, { tasks, archive: history }) {
    let finished = finishedRows(tasks).map(({ task, reason }) => {
      let kept = state.kept[task.taskId];
      return {
        task,
        reason: reason ?? (kept && kept.shown === shownHash(task.fields) ? kept.reason : null),
      };
    });
    status.held = finished.filter(({ reason }) => reason).map(({ task, reason }) => ({
      taskId: task.taskId,
      reason,
    }));
    if (state.stopped || held() || writeOpen()) return;
    if (!history) {
      blocked('the history tab is missing or cannot be read.');
      return;
    }
    let movable = finished.filter(({ reason }) => !reason).map(({ task }) => task);
    if (!movable.length) {
      if (Object.keys(state.seen).length) {
        state.seen = {};
        save(state);
      }
      return;
    }
    let tabs = await archive.readTabs();
    checkStrayedRows(state, tabs);
    let problem = tabsProblem(tabs, 'task');
    if (problem) {
      blocked(problem);
      return;
    }
    let [next] = stableRows(state, tabs.task, movable);
    if (next) await archiveRow(state, tabs, next);
  }

  async function runOnce(listing) {
    let on = archive?.by === installationId;
    if (!on) status.held = [];
    if (!on && !fs.existsSync(stateFile)) return;
    let state = load();
    checkStrayedTexts(state, listing);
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

  async function restoreOnce(state, name) {
    let tabs = await archive.readTabs();
    checkStrayedRows(state, tabs);
    let notes = state.strayed[name];
    // A restore that took this row instead of another one is undone the same way.
    let present = rowsNamed(tabs.task, name, identity);
    let back = present.length > 0 && notes?.to === 'task';
    if (present.length && !back) return { ok: false, reason: 'row_present' };
    let found = back ? present : rowsNamed(tabs.history, name, identity);
    let from = back ? /** @type {const} */ ('task') : found.length ? /** @type {const} */ ('history') : null;
    let problem = tabsProblem(tabs, from) ?? (found.length > 1 ? `${name} is there more than once.` : null);
    if (problem) return { ok: false, reason: 'blocked', message: problem };
    if (notes && !isDeepStrictEqual(tabs[notes.to].header, notes.header)) return { ok: false, reason: 'header_changed' };
    let row = found[0] ?? backups.find(name);
    if (!row) return { ok: false, reason: 'no_backup' };
    if (!from && !isDeepStrictEqual(row.header, tabs.task.header)) return { ok: false, reason: 'header_changed' };
    let { stopped } = state;
    await transfer(state, tabs, {
      name,
      from,
      to: back ? 'history' : 'task',
      row: row.row,
      stored: from ? withOwnNotes(row.stored, notes?.header, notes) : row.stored,
      read: row.stored,
    });
    if (state.stopped !== stopped) return { ok: false, reason: 'restored_row_differs', message: state.stopped.message };
    return { ok: true };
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
     * Moves a row from the history tab back to the task tab as it is now, wherever it stands there; a row that an
     * earlier restore took by mistake goes back to the history tab while it is unchanged. Only a row that is on neither tab is written from
     * its last backup.
     * @param {string} name a task ID, or the name an alert gave a row without one
     * @returns {Promise<{ ok: boolean, reason?: string, message?: string }>}
     */
    async restore(name) {
      if (!archive?.readTabs) return { ok: false, reason: 'archive_unsupported' };
      let state = load();
      // The next poll compares that move, or finds that write, first.
      if (state.pending) return { ok: false, reason: 'move_unsettled' };
      if (writeOpen()) return { ok: false, reason: 'write_unsettled' };
      for (let tries = 1; ; tries += 1) {
        try {
          return await restoreOnce(state, name);
        } catch (error) {
          if (error.code !== 'row_move_blocked') throw error;
          if (error.changed && tries < RESTORE_TRIES) continue;
          return { ok: false, reason: 'blocked', message: error.message };
        }
      }
    },
  };
}
