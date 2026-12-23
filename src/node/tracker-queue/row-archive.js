// The automatic move of finished rows to the history tab, at the end of a poll and under its lock: one row per poll,
// after its cells are saved on this machine. When the comparison after a move fails, nothing is moved any more until
// the owner turns the setting off and on.
import fs from 'node:fs';
import path from 'node:path';

import { readStateJson } from '../../../packages/agent-pool-mcp/src/isolation/state-file.js';
import { writeJsonAtomic } from '../ops/file-lock.js';
import { judgeMove, plainNumber, rowHash, rowPlaces } from './archive-rules.js';

const BACKUP_DAYS = 90;
const PRIVATE_FILE = {
  mode: 0o600,
  dirMode: 0o700,
};

/**
 * @typedef {object} ArchiveState
 * @property {Record<string, string>} seen the rows that could move at the last poll, by task id with a hash of their texts
 * @property {Record<string, string>} kept rows that stay until they change: they were moved once, or cannot be moved
 * @property {{ taskId: string, cells: string[], places: Record<string, string>, answered: boolean }|null} pending
 * @property {{ at: number, message: string }|null} stopped
 */

/**
 * @param {object} context
 * @param {import('./task-sources.js').TrackerTaskSource} context.source
 * @param {string} context.installationId
 * @param {{ id: string, number: string }} context.identity
 * @param {import('./tracker-rows.js').TrackerFieldMap} context.fields
 * @param {ReturnType<typeof import('./archive-rules.js').createArchiveRules>} context.eligible
 * @param {string} context.stateFile
 * @param {ReturnType<typeof import('./tracker-alert.js').createTrackerAlert>} context.alert
 * @param {import('./tracker-continuity.js').RuntimeFence|null} context.fence
 * @param {() => boolean} context.held
 * @param {() => number} context.now
 */
export function createRowArchive(context) {
  let { source, installationId, identity, fields, eligible, stateFile, alert, fence, held, now } = context;
  let { archive } = source;
  let backupDir = `${stateFile.replace(/\.json$/, '')}-backup`;

  /** @returns {ArchiveState} */
  function load() {
    return {
      seen: {},
      kept: {},
      pending: null,
      stopped: null,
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

  function stop(state, message) {
    state.stopped = {
      at: now(),
      message,
    };
    save(state);
    console.error('[tracker-queue] archiving stopped:', message);
  }

  function backupFile(name) {
    return path.join(backupDir, `${encodeURIComponent(name)}~${now()}.json`);
  }

  function pruneBackups() {
    for (let name of fs.readdirSync(backupDir)) {
      let at = Number(name.match(/~(\d+)\.json$/)?.[1]);
      if (at < now() - BACKUP_DAYS * 24 * 60 * 60_000) fs.rmSync(path.join(backupDir, name));
    }
  }

  function headerProblem({ task, history }) {
    if (JSON.stringify(task.header) !== JSON.stringify(history.header)) return 'the header rows of the task tab and the history tab differ.';
    let needed = [identity.id, identity.number, fields.status, fields.progress, fields.finishedAt];
    let missing = needed.filter(name => !task.header.includes(name));
    return missing.length ? `the tabs have no ${missing.map(name => name || 'mapped progress or finish date').join(', ')} column.` : null;
  }

  // As the source reads a row: the first column wins for a repeated name.
  function fieldsOf(header, cells) {
    let result = {};
    header.forEach((name, index) => {
      if (name && !Object.hasOwn(result, name)) result[name] = cells[index];
    });
    return result;
  }

  // Before the first row with a higher number, else below the last one.
  function historyRowFor(number, { header, rows }, headerRow) {
    let column = header.indexOf(identity.number);
    let next = rows.find(({ cells }) => Number(plainNumber(cells[column])) > Number(number));
    return next?.row ?? (rows.at(-1)?.row ?? headerRow) + 1;
  }

  async function settle(state, tabs) {
    let { pending } = state;
    let problem = headerProblem(tabs);
    let verdict = problem ? { moved: false, problem } : judgeMove(pending, tabs, identity);
    if (verdict.problem || (pending.answered && !verdict.moved)) {
      stop(state, `Archiving stopped after the move of task ${pending.taskId}: ${verdict.problem ?? 'the row is still on the task tab'}. Nothing more is moved until the setting was off for one poll. The row's cells are saved in ${backupDir}.`);
      return;
    }
    state.pending = null;
    if (!verdict.moved) delete state.kept[pending.taskId];
    save(state);
    if (verdict.moved) console.error(`[tracker-queue] archived the row of task ${pending.taskId}`);
  }

  async function move(state, candidate) {
    let tabs = await archive.readTabs();
    let problem = headerProblem(tabs);
    let { places, repeated } = problem ? { places: {}, repeated: [] } : rowPlaces(tabs, identity);
    if (repeated.length) problem = `${repeated.join(', ')} is there more than once on the task and history tabs.`;
    if (problem) {
      blocked(problem);
      return;
    }
    let { header, rows, outside } = tabs.task;
    let shown = rows.find(({ cells }) => cells[header.indexOf(identity.id)].trim() === candidate.taskId);
    // Changed or moved away since this poll read it; the next poll looks again.
    if (!shown || rowHash(fieldsOf(header, shown.cells)) !== state.seen[candidate.taskId]) return;
    let number = plainNumber(shown.cells[header.indexOf(identity.number)]);
    let backup = backupFile(candidate.taskId);
    try {
      if (outside.has(shown.row)) {
        throw Object.assign(new Error(`Row ${shown.row} has texts beside the header columns.`), { code: 'row_move_blocked', row: true });
      }
      let { stored, commit } = await archive.prepare(shown, historyRowFor(number, tabs.history, archive.headerRow));
      writeJsonAtomic(backup, {
        taskId: candidate.taskId,
        row: shown.row,
        header,
        cells: shown.cells,
        stored,
      }, PRIVATE_FILE);
      state.pending = {
        taskId: candidate.taskId,
        cells: shown.cells,
        places,
        answered: false,
      };
      state.kept[candidate.taskId] = state.seen[candidate.taskId];
      save(state);
      await commit();
    } catch (error) {
      if (error.code !== 'row_move_blocked') throw error;
      fs.rmSync(backup, { force: true });
      state.pending = null;
      if (error.row) state.kept[candidate.taskId] = state.seen[candidate.taskId];
      else delete state.kept[candidate.taskId];
      save(state);
      blocked(`${error.message} (task ${candidate.taskId})`);
      return;
    }
    alert.forget('archive_blocked');
    state.pending.answered = true;
    save(state);
    await settle(state, await archive.readTabs());
    pruneBackups();
  }

  // Archiving is off here: a stop ends with the setting.
  function clearStop() {
    if (!fs.existsSync(stateFile)) return;
    let state = load();
    if (!state.stopped && !state.pending) return;
    save({
      ...state,
      seen: {},
      stopped: null,
      pending: null,
    });
  }

  async function pass({ tasks, archive: history }) {
    let state = load();
    if (state.stopped) {
      alert('archive_stopped', state.stopped.message);
      return;
    }
    if (state.pending) {
      await settle(state, await archive.readTabs());
      if (state.stopped) alert('archive_stopped', state.stopped.message);
      return;
    }
    if (held()) return;
    if (!history) {
      blocked('the history tab is missing or cannot be read.');
      return;
    }
    let before = state.seen;
    let hashes = new Map(tasks.map(task => [task.taskId, rowHash(task.fields)]));
    let candidates = eligible(tasks).filter(task => state.kept[task.taskId] !== hashes.get(task.taskId));
    state.seen = Object.fromEntries(candidates.map(task => [task.taskId, hashes.get(task.taskId)]));
    if (JSON.stringify(before) !== JSON.stringify(state.seen)) save(state);
    let stable = candidates.find(task => before[task.taskId] === hashes.get(task.taskId));
    if (stable) await move(state, stable);
    if (state.stopped) alert('archive_stopped', state.stopped.message);
  }

  /**
   * Brings an archived row back from its saved cells.
   * @param {string} taskId
   * @returns {Promise<{ ok: boolean, reason?: string }>}
   */
  async function restore(taskId) {
    if (!archive?.restore) return { ok: false, reason: 'archive_unsupported' };
    let names = fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : [];
    let [name] = names.filter(item => item.startsWith(`${encodeURIComponent(taskId)}~`)).sort().reverse();
    if (!name) return { ok: false, reason: 'no_backup' };
    let backup = JSON.parse(fs.readFileSync(path.join(backupDir, name), 'utf8'));
    let tabs = await archive.readTabs();
    let { header } = tabs.task;
    if (JSON.stringify(header) !== JSON.stringify(backup.header)) return { ok: false, reason: 'header_changed' };
    let rowsOf = ({ rows }) => rows.filter(({ cells }) => cells[header.indexOf(identity.id)]?.trim() === taskId);
    let sameHistory = JSON.stringify(tabs.history.header) === JSON.stringify(header);
    let archived = sameHistory ? rowsOf(tabs.history) : [];
    if (rowsOf(tabs.task).length) return { ok: false, reason: 'row_present' };
    if (!sameHistory || archived.length > 1) return { ok: false, reason: 'history_unclear' };
    let { places, repeated } = rowPlaces(tabs, identity);
    if (repeated.length) return { ok: false, reason: 'rows_repeated' };
    // The request deletes a history row by its number, so its texts must survive a row that moves at that moment.
    writeJsonAtomic(backupFile('before restore'), tabs, PRIVATE_FILE);
    let last = tabs.task.rows.at(-1)?.row ?? archive.headerRow;
    fence?.assertCurrent('restore an archived tracker row');
    await archive.restore({
      stored: backup.stored,
      storedRow: backup.row,
      row: Math.min(backup.row, last + 1),
      historyRow: archived[0]?.row ?? null,
    });
    let verdict = judgeMove({
      taskId,
      cells: backup.cells,
      places,
    }, await archive.readTabs(), identity);
    let state = load();
    if (verdict.problem || verdict.moved) {
      stop(state, `Archiving stopped after the row of task ${taskId} was brought back: ${verdict.problem ?? 'it is still on the history tab'}. Nothing is moved until the setting was off for one poll. Both tabs as they were are saved in ${backupDir}.`);
      return { ok: false, reason: 'restored_row_differs' };
    }
    // The row stays until somebody changes it.
    state.kept[taskId] = rowHash(fieldsOf(header, backup.cells));
    if (state.pending?.taskId === taskId) state.pending = null;
    save(state);
    return { ok: true };
  }

  return {
    /**
     * @param {{ tasks: import('./tracker-rows.js').TrackerTask[], archive: object|null }} listing what this poll read
     */
    async run(listing) {
      try {
        if (archive?.by !== installationId) clearStop();
        else if (archive.prepare) await pass(listing);
        else blocked('the setting needs "access": "rest" and a history tab.');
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
    restore,
  };
}
