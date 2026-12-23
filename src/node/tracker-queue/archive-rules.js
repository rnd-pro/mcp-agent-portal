// Which rows of the task tab may go to the history tab, and whether both tabs are still whole after a move. Only
// texts and local records decide; no model is asked.
import crypto from 'node:crypto';

import { isMirrorTaskId } from './mirror-rows.js';

/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */

const DONE = 'done';
const REJECTED = 'rejected';
const FULL_PROGRESS = /^100(?:[.,]0+)?\s*%?$/;
// A claim of any queue in any column; another machine may keep its claims elsewhere.
const CLAIM_TEXT = /\S+@\S+ #[0-9a-f]+ until \d{4}-\d\d-\d\dT/;
const HOLDING_STATES = new Set([
  'claiming',
  'claimed',
  'running',
]);

const textOf = (fields, name) => String(fields[name] ?? '').trim();

/**
 * @param {string} value a task number as people write it
 * @returns {string}
 */
export function plainNumber(value) {
  return String(value ?? '').trim().replace(/^#/, '');
}

/**
 * @param {Record<string, string>} fields
 * @returns {string}
 */
export function rowHash(fields) {
  return crypto.createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

function endsWithQuestion(text) {
  return /\?\s*$/.test(text);
}

/**
 * @param {object} context
 * @param {import('./tracker-rows.js').TrackerFieldMap} context.fields
 * @param {string} context.numberField
 * @param {string} [context.relatedField]
 * @param {string[]} context.questionFields columns in which the owner asks
 * @param {Record<string, string>} context.notifications
 * @param {import('./tracker-queue.js').TrackerDispatcher} context.dispatcher
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} context.journal
 * @param {(task: TrackerTask) => string} context.inputFingerprint
 */
export function createArchiveRules(context) {
  let { fields, numberField, relatedField, questionFields, notifications, dispatcher, journal, inputFingerprint } = context;
  let waitingTexts = [notifications.waiting, notifications.decision]
    .map(template => template.split('{')[0].trim())
    .filter(Boolean);

  // Ids and numbers that rows still in work refer to.
  function neededBy(tasks) {
    let open = tasks.filter(task => ![DONE, REJECTED].includes(task.status.toLowerCase()));
    let references = open.flatMap(task => textOf(task.fields, relatedField ?? '').split(/[\s,;]+/));
    return new Set(references.filter(Boolean).map(plainNumber));
  }

  function rowIsFinished(task) {
    let status = task.status.toLowerCase();
    if (status === REJECTED) return true;
    return status === DONE && Boolean(textOf(task.fields, fields.finishedAt))
      && FULL_PROGRESS.test(textOf(task.fields, fields.progress));
  }

  function rowWaits(task) {
    if (task.claim || Object.values(task.fields).some(text => CLAIM_TEXT.test(text))) return true;
    let notification = textOf(task.fields, fields.notification);
    if (waitingTexts.some(text => notification.startsWith(text))) return true;
    let asked = questionFields.some(name => endsWithQuestion(textOf(task.fields, name)));
    // The last run of this queue knew that text, so its result answers it.
    return asked && journal.get(task.taskId)?.fingerprint !== inputFingerprint(task);
  }

  function workIsOver(task) {
    let entry = journal.get(task.taskId);
    if (entry && (HOLDING_STATES.has(entry.state) || entry.delivery)) return false;
    if (journal.openWrite(task.taskId)) return false;
    if (!dispatcher.locate) return true;
    let { card, problem } = dispatcher.locate(task, entry?.sessionId);
    if (problem) return false;
    return !card || (dispatcher.rests ? dispatcher.rests(card.sessionId) : Boolean(card.closed));
  }

  /**
   * @param {TrackerTask[]} tasks the task tab
   * @returns {TrackerTask[]} in task number order
   */
  function eligible(tasks) {
    let needed = neededBy(tasks);
    let numberOf = task => plainNumber(task.fields[numberField]);
    return tasks.filter(task => task.hasExplicitId && !isMirrorTaskId(task.taskId) && /^\d+$/.test(numberOf(task))
      && rowIsFinished(task) && !rowWaits(task)
      && !needed.has(task.taskId) && !needed.has(numberOf(task)) && workIsOver(task))
      .sort((a, b) => Number(numberOf(a)) - Number(numberOf(b)));
  }

  return eligible;
}

/**
 * The ids and task numbers on both tabs, each with its tab.
 * @param {{ task: import('./google-sheets-archive.js').ShownTab, history: import('./google-sheets-archive.js').ShownTab }} tabs
 * @param {{ id: string, number: string }} columns
 * @returns {{ places: Record<string, 'task'|'history'>, repeated: string[] }}
 */
export function rowPlaces(tabs, { id, number }) {
  let places = {};
  let repeated = [];
  for (let name of ['task', 'history']) {
    let { header, rows } = tabs[name];
    for (let { cells } of rows) {
      let taskId = String(cells[header.indexOf(id)] ?? '').trim();
      let taskNumber = plainNumber(cells[header.indexOf(number)]);
      for (let key of [taskId && `${id} ${taskId}`, taskNumber && `${number} ${taskNumber}`].filter(Boolean)) {
        if (Object.hasOwn(places, key)) repeated.push(key);
        places[key] = name;
      }
    }
  }
  return {
    places,
    repeated,
  };
}

/**
 * Compares both tabs with their state before a move: every id and number once, the moved row whole, the others on
 * the tab they were on.
 * @param {{ taskId: string, cells: string[], places: Record<string, string> }} move
 * @param {Parameters<typeof rowPlaces>[0]} tabs
 * @param {{ id: string, number: string }} columns
 * @returns {{ moved: boolean, problem: string|null }}
 */
export function judgeMove(move, tabs, columns) {
  let { places, repeated } = rowPlaces(tabs, columns);
  let ownKey = `${columns.id} ${move.taskId}`;
  let tab = places[ownKey];
  let row = tab && tabs[tab].rows.find(({ cells }) => cells[tabs[tab].header.indexOf(columns.id)].trim() === move.taskId);
  let problem = null;
  if (repeated.length) problem = `${repeated.join(', ')} is there more than once`;
  else if (!row) problem = `${ownKey} is on neither tab`;
  else if (JSON.stringify(row.cells) !== JSON.stringify(move.cells)) problem = `the row of ${ownKey} differs from the one before the move`;
  else {
    let ownNumber = `${columns.number} ${plainNumber(row.cells[tabs[tab].header.indexOf(columns.number)])}`;
    let strayed = Object.keys(move.places).filter(key => key !== ownKey && key !== ownNumber && places[key] !== move.places[key]);
    if (strayed.length) problem = `${strayed.slice(0, 5).join(', ')} changed its tab or is gone`;
  }
  return {
    moved: tab === 'history',
    problem,
  };
}
