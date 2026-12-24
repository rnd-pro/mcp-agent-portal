// The row check of each poll: a Task # or a Task ID that two rows hold, and a known task whose row is gone. It reads the
// listing the poll already took and never writes the sheet. The memory keeps each known task's row fields so that a row
// replaced by hand can be named; it stores no other column.
import fs from 'node:fs';

import { writeJsonAtomic } from '../ops/file-lock.js';
import { isMirrorTaskId } from './mirror-rows.js';
import { stateDisagreement, stateRulesOf } from './row-state.js';

const CONFIRM_MS = 30_000;
const DESCRIPTION_LIMIT = 4000;
const TITLE_LIMIT = 120;
const LABEL_LIMIT = 60;
const NAMED_ROWS = 5;
// The notification channel refuses a message of more than 4096 characters.
const ALERT_LIMIT = 3000;

/**
 * @typedef {object} RowCheckMemory
 * @property {Record<string, { number: string, rowKey?: string, title?: string, status?: string, description?: string, historyRow?: string }>} known
 *   every explicit Task ID seen; `rowKey` and the row fields only for a task last seen on the working tab, `historyRow`
 *   for one last seen on the history tab (a file of an older build has neither for an archived task)
 * @property {Record<string, { rowKey?: string, candidates: string[] }>} gone known IDs whose row is missing, with the row
 *   they held and the IDs that were new when the loss was first seen (a replacement is named from these)
 * @property {Record<string, { reason: string, members?: string[] }>} reported the findings already alerted, with the rows
 *   they named (see `membersOf`); a file of an older build has no `members`
 */

/**
 * @typedef {object} CheckRow
 * @property {string} id
 * @property {string} number
 * @property {string} rowKey
 * @property {'working' | 'history'} tab
 * @property {string} title
 * @property {string} status
 * @property {string} description
 * @property {string} stage the stage column of the row
 * @property {string} message the notification column of the row
 */

function trimmed(value) {
  return String(value ?? '').trim();
}

function clipped(value, limit) {
  let line = trimmed(value).replace(/\s+/g, ' ');
  return line.length > limit ? `${line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : line;
}

// A placeholder ("-") or a formula error ("#REF!", "#DIV/0!") is not a number.
function numberOf(value) {
  let number = trimmed(value).replace(/^#/, '');
  return /\d/.test(number) && !number.endsWith('!') ? number : '';
}

function readMemory(filePath) {
  try {
    let value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      known: value.known ?? {},
      gone: value.gone ?? {},
      reported: value.reported ?? {},
    };
  } catch (error) {
    if (error.code === 'ENOENT') return {
      known: {},
      gone: {},
      reported: {},
    };
    throw error;
  }
}

function rowOf(task, tab, id, identity, fields) {
  return {
    id,
    number: numberOf(task.fields[identity.number]),
    rowKey: task.rowKey,
    tab,
    title: clipped(task.fields[fields.title], TITLE_LIMIT),
    status: trimmed(task.fields[fields.status]),
    description: trimmed(task.fields[fields.description]).slice(0, DESCRIPTION_LIMIT),
    stage: trimmed(task.fields[fields.stage]),
    message: trimmed(task.fields[fields.notification]),
  };
}

// A row without a Task ID counts for the Task # check and as a possible replacement. Mirror rows are not tasks.
function taskRows(tasks, tab, identity, fields) {
  return tasks.flatMap(task => {
    let id = trimmed(task.fields[identity.id]);
    if (isMirrorTaskId(id)) return [];
    return [rowOf(task, tab, id, identity, fields)];
  });
}

function taskLabel({ id, number, title, status }) {
  return [
    id ? `Task ID ${clipped(id, LABEL_LIMIT)}` : 'no Task ID',
    number && `Task # ${clipped(number, LABEL_LIMIT)}`,
    title && `"${clipped(title, TITLE_LIMIT)}"`,
    status && `status "${clipped(status, LABEL_LIMIT)}"`,
  ].filter(Boolean).join(', ');
}

function rowLabels(rows) {
  let labels = rows.slice(0, NAMED_ROWS).map(row => `${taskLabel(row)}, ${row.tab} tab row ${row.rowKey}`);
  return `${labels.join('; ')}${rows.length > NAMED_ROWS ? `; and ${rows.length - NAMED_ROWS} more` : ''}`;
}

function groupBy(rows, keyOf) {
  let groups = new Map();
  for (let row of rows) {
    let key = keyOf(row);
    if (key) groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return groups;
}

// The rows of a duplicate, each by its other identity column, so that sorting and moving rows does not change them.
function membersOf(rows, column) {
  return rows.map(row => row[column]).sort();
}

function duplicateFindings(rows) {
  let numbers = [...groupBy(rows, row => row.number)]
    .filter(([, group]) => new Set(group.map(row => row.id || `${row.tab} row ${row.rowKey}`)).size > 1)
    .map(([number, group]) => ({
      key: `number:${number}`,
      reason: 'row_number_twice',
      members: membersOf(group, 'id'),
      message: `Task # ${clipped(number, LABEL_LIMIT)} is on ${group.length} rows: ${rowLabels(group)}. Nothing was changed.`,
      rows: group,
    }));
  let ids = [...groupBy(rows, row => row.id)]
    .filter(([, group]) => group.length > 1)
    .map(([id, group]) => ({
      key: `id:${id}`,
      reason: 'row_id_twice',
      taskId: id,
      members: membersOf(group, 'number'),
      message: `Task ID ${clipped(id, LABEL_LIMIT)} is on ${group.length} rows: ${rowLabels(group)}. Nothing was changed.`,
      rows: group,
    }));
  return [...numbers, ...ids];
}

// A working-tab row whose status, stage and message disagree. Reported by Task ID; nothing is written to the row.
function stateFindings(rows, stateRules) {
  if (!stateRules) return [];
  return rows.filter(row => row.tab === 'working' && row.id).flatMap(row => {
    let classes = stateDisagreement(row, stateRules);
    if (!classes) return [];
    return [{
      key: `state:${row.id}`,
      reason: 'row_state_disagrees',
      taskId: row.id,
      members: classes,
      message: `Task ${clipped(row.id, LABEL_LIMIT)} on working tab row ${row.rowKey} has status "${clipped(row.status, LABEL_LIMIT)}", stage "${clipped(row.stage, LABEL_LIMIT)}" and message "${clipped(row.message, LABEL_LIMIT)}", which disagree. Nothing was changed.`,
      rows: [row],
    }];
  });
}

function lastTab(entry) {
  return entry.rowKey === undefined ? 'history' : 'working';
}

function replacementOf(entry, gone, rows) {
  let number = numberOf(entry.number);
  let sameNumber = rows.filter(row => number && row.number === number);
  if (sameNumber.length) return {
    text: `Possible replacement, with its Task #: ${rowLabels(sameNumber)}.`,
    rows: sameNumber,
  };
  let atRow = rows.filter(row => row.tab === lastTab(entry) && row.rowKey === gone.rowKey);
  if (atRow.length) return {
    text: atRow.some(row => gone.candidates.includes(row.id))
      ? `Possible replacement, new on its row: ${rowLabels(atRow)}.`
      : `Possible replacement, unless it only moved to that row: ${rowLabels(atRow)}.`,
    rows: atRow,
  };
  return {
    text: 'No replacement has been seen so far.',
    rows: [],
  };
}

function lostFindings(memory, rows) {
  return Object.entries(memory.gone).map(([id, gone]) => {
    let entry = memory.known[id];
    let replacement = replacementOf(entry, gone, rows);
    let archived = lastTab(entry) === 'history';
    let place = archived ? `history tab row ${gone.rowKey} (no title is stored for archived tasks)` : `row ${gone.rowKey}`;
    let was = {
      id,
      ...entry,
      title: clipped(entry.title, TITLE_LIMIT),
    };
    return {
      key: `lost:${id}`,
      reason: 'row_task_lost',
      members: [],
      archived,
      message: `${taskLabel(was)}, last on ${place}, is on no row that was read. ${replacement.text}`,
      was,
      now: replacement.rows,
    };
  });
}

// The archive is comparable while the history tab still holds a task seen there before. Otherwise it was switched off,
// exchanged or emptied, and its missing tasks are forgotten, so that tasks archived later do not make them look lost.
// An archived task stored without its row comes from an older build, which did not notice when such a task left.
function forgetArchive(memory, rows, present) {
  let comparable = rows.some(row => row.tab === 'history' && memory.known[row.id]?.historyRow !== undefined);
  for (let [id, entry] of Object.entries(memory.known)) {
    if (present.has(id) || lastTab(entry) === 'working' || (comparable && entry.historyRow !== undefined)) continue;
    delete memory.known[id];
    delete memory.gone[id];
  }
}

// A known ID that no row holds is recorded. Until the loss is reported, every ID first seen on the same tab since then is
// a candidate replacement, because a person may clear the row and type the new task in a later poll.
function noteGone(memory, rows) {
  let present = new Set(rows.map(row => row.id));
  forgetArchive(memory, rows, present);
  for (let id of Object.keys(memory.gone)) if (present.has(id)) delete memory.gone[id];
  for (let [id, entry] of Object.entries(memory.known)) {
    if (present.has(id) || memory.gone[id]) continue;
    memory.gone[id] = {
      rowKey: entry.rowKey ?? entry.historyRow,
      candidates: [],
    };
  }
  let fresh = rows.filter(row => row.id && !Object.hasOwn(memory.known, row.id));
  for (let [id, gone] of Object.entries(memory.gone)) {
    if (memory.reported[`lost:${id}`]) continue;
    let tab = lastTab(memory.known[id]);
    gone.candidates = [...new Set([...gone.candidates, ...fresh.filter(row => row.tab === tab).map(row => row.id)])];
  }
}

function findingsOf(memory, { rows, judgeLost }, stateRules) {
  let findings = [...duplicateFindings(rows), ...stateFindings(rows, stateRules)];
  if (judgeLost) {
    noteGone(memory, rows);
    findings.push(...lostFindings(memory, rows));
  }
  return findings;
}

// While History cannot be read, a Task ID that is not known yet is not recorded: it could be a replacement. A task on
// both tabs keeps its working row, which comes first in `rows`.
function rememberRows(memory, { rows, judgeLost }) {
  let working = new Set(rows.filter(row => row.tab === 'working').map(row => row.id));
  for (let row of rows) {
    if (!row.id || (!judgeLost && !Object.hasOwn(memory.known, row.id))) continue;
    memory.known[row.id] = row.tab === 'history'
      ? {
        ...(working.has(row.id) ? memory.known[row.id] : { number: row.number }),
        historyRow: row.rowKey,
      }
      : {
        number: row.number,
        rowKey: row.rowKey,
        title: row.title,
        status: row.status,
        description: row.description,
      };
  }
}

function forgetEnded(memory, findings) {
  let seen = new Set(findings.map(finding => finding.key));
  for (let key of Object.keys(memory.reported)) if (!seen.has(key)) delete memory.reported[key];
}

function versionOf({ key, members }) {
  return JSON.stringify([key, members]);
}

// A reported finding is raised again when other rows hold the number or ID. Rows on an unreadable history tab are not a
// change, so that is judged only with both tabs.
function isReported(memory, finding, judgeLost) {
  let reported = memory.reported[finding.key];
  if (!reported || !judgeLost) return Boolean(reported);
  reported.members ??= finding.members;
  return JSON.stringify(reported.members) === JSON.stringify(finding.members);
}

// A finding is raised once it has been seen with the same rows in two polls at least CONFIRM_MS apart.
function confirmedFindings(memory, findings, pending, now, judgeLost) {
  let raisable = [];
  for (let finding of findings) {
    if (isReported(memory, finding, judgeLost)) continue;
    let version = versionOf(finding);
    if (!pending.has(version)) pending.set(version, now());
    if (now() - pending.get(version) < CONFIRM_MS) continue;
    raisable.push(finding);
    memory.reported[finding.key] = {
      reason: finding.reason,
      members: finding.members,
    };
  }
  return raisable;
}

function readListing({ tasks, archive }, identity, fields) {
  let working = taskRows(tasks, 'working', identity, fields);
  return {
    rows: [...working, ...taskRows(archive?.tasks ?? [], 'history', identity, fields)],
    judgeLost: Boolean(archive) && working.some(row => row.id),
  };
}

function lostMessage(findings) {
  let named = [];
  let length = 0;
  let working = findings.filter(finding => !finding.archived);
  let archived = findings.filter(finding => finding.archived).slice(0, NAMED_ROWS);
  for (let { message } of [...working, ...archived]) {
    length += message.length + 1;
    if (named.length && length > ALERT_LIMIT) break;
    named.push(message);
  }
  let others = findings.length - named.length;
  return [
    ...named,
    ...(others ? [`... and ${others} more lost tasks.`] : []),
    'The app log has the last stored fields of each lost task and the rows named with it.',
  ].join('\n');
}

function raise(findings, alert) {
  for (let finding of findings) {
    let detail = finding.was ? { was: finding.was, now: finding.now } : { rows: finding.rows };
    console.error(`[tracker-queue] ${finding.reason}: ${finding.message}\n${JSON.stringify(detail)}`);
  }
  // The memory decides what is raised again, so an earlier alert with the same text must not hold it back.
  for (let finding of findings.filter(item => item.reason !== 'row_task_lost')) {
    alert.forget(finding.reason, finding.taskId);
    alert(finding.reason, finding.message, finding.taskId);
  }
  let lost = findings.filter(finding => finding.reason === 'row_task_lost');
  if (!lost.length) return;
  alert.forget('row_task_lost');
  alert('row_task_lost', lostMessage(lost));
}

/**
 * @param {object} options
 * @param {string} options.filePath the private memory file of this source in the queue state directory
 * @param {{ id: string, number: string }} options.identity the Task ID and Task # columns
 * @param {{ title: string, status: string, description: string }} options.fields mapped field names of the task source
 * @param {ReturnType<typeof import('./tracker-alert.js').createTrackerAlert>} options.alert
 * @param {() => number} options.now
 * @param {(reason: string) => void} [options.assertCurrent] throws when the queue's runtime fence has moved on
 */
export function createRowCheck({ filePath, identity, fields, rowStates, alert, now, assertCurrent }) {
  let stateRules = rowStates ? stateRulesOf({ fields, ...rowStates }) : null;
  let memory = null;
  let saved = '';
  let pending = new Map();

  function load() {
    if (!memory) {
      memory = readMemory(filePath);
      saved = JSON.stringify(memory);
    }
    return memory;
  }

  function save() {
    let text = JSON.stringify(memory);
    if (text === saved) return;
    assertCurrent?.('save the task row memory');
    writeJsonAtomic(filePath, memory, { mode: 0o600 });
    saved = text;
  }

  return {
    /**
     * @param {{ tasks: Array<{ rowKey: string, fields: Record<string, string> }>, archive: { tasks: Array<object> } | null }} listing
     *   the poll's listing; `archive` is null when the history tab is not readable
     */
    check(listing) {
      let state = load();
      let read = readListing(listing, identity, fields);
      let findings = findingsOf(state, read, stateRules);
      if (read.judgeLost) {
        let versions = new Set(findings.map(versionOf));
        for (let version of [...pending.keys()]) if (!versions.has(version)) pending.delete(version);
        forgetEnded(state, findings);
      }
      raise(confirmedFindings(state, findings, pending, now, read.judgeLost), alert);
      rememberRows(state, read);
      save();
    },
  };
}
