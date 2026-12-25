// Which rows of the task tab may go to the history tab, and whether both tabs are still whole after a move. Only
// texts and local records decide; no model is asked.
import crypto from 'node:crypto';

import { rowContent, rowDifference } from './google-sheets-archive.js';
import { outcomeOf } from './acceptance-patch.js';
import { REVIEW_WAIT_STAGE } from './owner-stage.js';
import { isMirrorTaskId } from './mirror-rows.js';
import { lateInputHintRemoval } from './review-stage.js';

/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */
/** @typedef {import('./google-sheets-archive.js').SheetTab} SheetTab */
/** @typedef {import('./google-sheets-archive.js').SheetRow} SheetRow */
/** @typedef {{ task: SheetTab, history: SheetTab }} SheetTabs */
/** @typedef {{ id: string, number: string }} NameColumns */

const DONE = 'done';
const REJECTED = 'rejected';
const FULL_PROGRESS = /^100(?:[.,]0+)?\s*%?$/;
// As formatClaim() writes it. A sentence with a number and a day is none.
const CLAIM_TEXT = /\S+@\S+ #[0-9a-f]+ until \d{4}-\d\d-\d\dT\d\d:\d\d/;
const HOLDING_STATES = new Set([
  'claiming',
  'claimed',
  'running',
]);

const textOf = (fields, name) => String(fields[name] ?? '').trim();
export const plainNumber = value => String(value ?? '').trim().replace(/^#/, '');

/**
 * @param {Record<string, string>|string[]} texts
 * @returns {string}
 */
export function rowHash(texts) {
  return crypto.createHash('sha256').update(JSON.stringify(texts)).digest('hex');
}

/**
 * @param {object} context
 * @param {import('./tracker-rows.js').TrackerFieldMap} context.fields
 * @param {string} context.numberField
 * @param {string[]} context.questionFields columns in which the owner asks
 * @param {Record<string, string>} context.notifications
 * @param {import('./tracker-queue.js').TrackerDispatcher} context.dispatcher
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} context.journal
 * @param {(task: TrackerTask) => string} context.inputFingerprint
 * @param {{ done: string[], cancel: string[] }} context.statusEvents
 * @param {(task: TrackerTask) => boolean} context.assignedHere
 */
export function createArchiveRules(context) {
  let {
    fields, numberField, questionFields, notifications, dispatcher, journal, inputFingerprint, statusEvents, assignedHere,
  } = context;
  let waitingTexts = [notifications.waiting, notifications.decision]
    .map(template => template.split('{')[0].trim())
    .filter(Boolean);

  function rowHolds(task) {
    if (!task.hasExplicitId) return 'it has no task ID';
    if (!/^\d+$/.test(plainNumber(task.fields[numberField]))) return 'it has no task number';
    if (task.status.toLowerCase() === DONE) {
      if (!textOf(task.fields, fields.finishedAt)) return 'it has no finish date';
      if (!FULL_PROGRESS.test(textOf(task.fields, fields.progress))) return 'its progress is not 100 %';
    }
    // Any column: another machine may keep its claims elsewhere, and its board cannot be asked.
    let claimed = task.claim ? fields.claim : Object.keys(task.fields).find(name => CLAIM_TEXT.test(task.fields[name]));
    if (claimed) return `"${claimed}" holds a claim`;
    let notification = textOf(task.fields, fields.notification);
    if (waitingTexts.some(text => notification.startsWith(text))) return 'its notification waits for the owner';
    // A question the owner adds to a finished row without a new status shows nowhere else. One that the last run of
    // this queue has read is answered by its result.
    let asked = questionFields.find(name => textOf(task.fields, name).endsWith('?'));
    if (asked && journal.get(task.taskId)?.fingerprint !== inputFingerprint(task)) return `"${asked}" ends with a question`;
    return null;
  }

  // The owner's acceptance is shown on the row before the row moves. An acceptance this queue can show waits here
  // until the next poll shows it; the row's status must be one the queue reads as an acceptance, else nothing waits.
  function acceptanceHolds(task, entry) {
    if (!['done', 'cancelled'].includes(entry?.state) || entry.shown?.stage !== REVIEW_WAIT_STAGE) return null;
    if (!outcomeOf(task.status, statusEvents) || !assignedHere(task)) return null;
    return 'the owner\'s acceptance is not shown on the row yet';
  }

  // The hint about new input leaves the row before the row moves (late-input.js).
  function hintHolds(task, entry) {
    if (!entry || !assignedHere(task) || !Object.keys(lateInputHintRemoval(task.fields, fields.notification)).length) return null;
    return 'the hint about new input is still on the row';
  }

  function workHolds(task) {
    let entry = journal.get(task.taskId);
    if (HOLDING_STATES.has(entry?.state)) return 'this queue still works on it';
    if (entry?.delivery || journal.openWrite(task.taskId)) return 'a write to the row is not confirmed';
    let pending = acceptanceHolds(task, entry) ?? hintHolds(task, entry);
    if (pending) return pending;
    let { card = null, problem = null } = dispatcher.locate?.(task, entry?.sessionId) ?? {};
    if (problem) return problem;
    if (card && !(dispatcher.rests?.(card.sessionId) ?? card.closed)) return 'its card is open or still works';
    return null;
  }

  /**
   * The finished rows of the task tab, in task number order; `reason` says what holds a row there.
   * @param {TrackerTask[]} tasks
   * @returns {{ task: TrackerTask, reason: string|null }[]}
   */
  return function finishedRows(tasks) {
    let numberOf = task => Number(plainNumber(task.fields[numberField])) || 0;
    return tasks.filter(task => [DONE, REJECTED].includes(task.status.toLowerCase()) && !isMirrorTaskId(task.taskId))
      .sort((a, b) => numberOf(a) - numberOf(b))
      .map(task => ({
        task,
        reason: rowHolds(task) ?? workHolds(task),
      }));
  };
}

/**
 * How alerts and the restore call a row: its task ID, else its number, else a hash of its content.
 * @param {string[]} header
 * @param {SheetRow} row
 * @param {NameColumns} columns
 */
export function rowName(header, row, { id, number }) {
  let taskNumber = plainNumber(row.cells[header.indexOf(number)]);
  return row.cells[header.indexOf(id)]?.trim()
    || (taskNumber ? `#${taskNumber}` : `row:${rowHash(rowContent(row)).slice(0, 12)}`);
}

/**
 * The rows of a tab with a name.
 * @param {SheetTab} tab
 * @param {string} name
 * @param {NameColumns} columns
 */
export function rowsNamed({ header, rows }, name, columns) {
  return rows.filter(row => rowName(header, row, columns) === name);
}

/**
 * Before the first row with a higher number, else below the last one.
 * @param {string[]} cells
 * @param {SheetTab} tab
 * @param {NameColumns} columns
 * @param {number} headerRow
 */
export function rowPosition(cells, { header, rows }, { number }, headerRow) {
  let numberOf = texts => Number.parseInt(plainNumber(texts[header.indexOf(number)]), 10);
  let next = rows.find(row => numberOf(row.cells) > numberOf(cells));
  return next?.row ?? (rows.at(-1)?.row ?? headerRow) + 1;
}

/**
 * The names and task numbers on both tabs, each with its tab.
 * @param {SheetTabs} tabs
 * @param {NameColumns} columns
 * @returns {{ places: Record<string, { tab: 'task'|'history', name: string }>, repeated: string[] }}
 */
export function rowPlaces(tabs, columns) {
  let places = {};
  let repeated = [];
  for (let tab of /** @type {const} */ (['task', 'history'])) {
    let { header, rows } = tabs[tab];
    for (let row of rows) {
      let name = rowName(header, row, columns);
      let number = plainNumber(row.cells[header.indexOf(columns.number)]);
      for (let key of new Set([name, ...(number ? [`#${number}`] : [])])) {
        if (Object.hasOwn(places, key) && !key.startsWith('row:')) repeated.push(key);
        places[key] = {
          tab,
          name,
        };
      }
    }
  }
  return {
    places,
    repeated,
  };
}

/**
 * Compares both tabs with their state before a move: every name and number once, the moved row whole, the others on
 * the tab they were on.
 * @param {{ name: string, to: 'task'|'history', row: number, stored: object[], answered: boolean,
 *   places: ReturnType<typeof rowPlaces>['places'] }} move
 * @param {SheetTabs} tabs
 * @param {NameColumns} columns
 * @returns {{ moved: boolean, strayed: string[], problem: string|null }} `strayed`: rows that moved instead
 */
export function judgeMove(move, tabs, columns) {
  let { places, repeated } = rowPlaces(tabs, columns);
  let others = Object.entries(move.places).filter(([, place]) => place.name !== move.name);
  let strayed = [...new Set(others.filter(([key, { tab }]) => places[key] && places[key].tab !== tab).map(([, { name }]) => name))];
  let moved = places[move.name]?.tab === move.to;
  // One request cannot take a row away, only a person can, who had time for it while an answer was missing.
  let gone = move.answered
    ? others.filter(([key]) => !places[key] && !key.startsWith('row:')).map(([key]) => key) : [];
  // The archive got another row than the intended one, and that row cannot be recognised as an earlier one.
  let unknown = moved || move.to === 'task' ? []
    : [...new Set(Object.entries(places).filter(([key, { tab }]) => tab === move.to && !move.places[key]).map(([, { name }]) => name))];
  let [row] = rowsNamed(tabs[move.to], move.name, columns);
  let difference = moved ? rowDifference(tabs[move.to].header, move, row) : null;
  let problem = null;
  if (strayed.length) problem = `${strayed.join(', ')} changed the tab as well or instead`;
  else if (repeated.length) problem = `${repeated.join(', ')} is there more than once`;
  else if (unknown.length) problem = `${unknown.join(', ')} is new on the ${move.to} tab`;
  else if (gone.length) problem = `${gone.join(', ')} is gone`;
  else if (move.places[move.name] && !places[move.name]) problem = 'its row is on neither tab';
  else if (difference) problem = `the ${difference} differs from before`;
  else if (moved && row.beside) problem = `text was written beside its header columns and moved with it to the ${move.to} tab, where it has to be cleared before the row can move again`;
  return {
    moved,
    strayed,
    problem,
  };
}
