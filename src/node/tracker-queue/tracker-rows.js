import crypto from 'node:crypto';

/**
 * Field names of the task source this queue reads and writes. Each maps a role to the source's column name.
 * @typedef {object} TrackerFieldMap
 * @property {string} id stable task id (written back when the row has none)
 * @property {string} assignee worker id the task is assigned to
 * @property {string} status
 * @property {string} title
 * @property {string} description
 * @property {string} claim claim record (owner, token, expiry); may share a column with notification: a
 *   waiting note follows the claim on the next line, and the result message replaces the claim when the run ends
 * @property {string} session session id of the run (written back; '' leaves it unmapped); may share a column
 *   with output
 * @property {string} startedAt time the claim was won (written back; '' leaves it unmapped)
 * @property {string} finishedAt time the run finished (written back; '' leaves it unmapped)
 * @property {string} notification short result message for people (written back; '' leaves it unmapped)
 * @property {string} output where the run's output lives (written back; '' leaves it unmapped)
 * @property {string} [commitId] recorded commit ids, empty disables the column
 * @property {string} progress run progress as a percentage (written back; '' leaves it unmapped)
 * @property {string} stage the active column and child, or the wait reason (written back; '' leaves it unmapped)
 * @property {string} lastUpdate time of the last claim, stage, progress or wait change (written back; '' leaves it unmapped)
 */

/** @type {Record<string, string>} */
export const DEFAULT_NOTIFICATIONS = {
  done: 'Done by {owner}: {sessionId}',
  review: 'Work finished; waits for the owner\'s review.',
  failed: 'Failed: {reason}',
  waiting: 'Waiting: {reason}',
  decision: 'Needs decision: {reason}',
};

/** @type {TrackerFieldMap} */
export const DEFAULT_FIELDS = {
  id: 'id',
  assignee: 'assignee',
  status: 'status',
  title: 'title',
  description: 'description',
  claim: 'claim',
  session: 'session',
  startedAt: '',
  finishedAt: '',
  notification: '',
  output: '',
  progress: '',
  stage: '',
  lastUpdate: '',
};

/**
 * The immutable task number column the queue never writes; its default card field is `cardFields.taskNumber`.
 * @type {string}
 */
export const TASK_NUMBER_COLUMN = 'Task #';
export const COMMIT_ID_COLUMN = 'Git commit ID';

/**
 * @param {TrackerTask} task
 * @param {TrackerFieldMap} fields
 * @param {string} [commitId]
 * @returns {Record<string, string>}
 */
export function commitIdPatch(task, fields, commitId) {
  if (commitId === undefined || fields.commitId === '') return {};
  let column = fields.commitId ?? COMMIT_ID_COLUMN;
  if (fields.commitId === undefined && !Object.hasOwn(task.fields, column)) return {};
  return { [column]: commitId };
}

/** @typedef {'iso' | 'date' | 'datetime'} TrackerDateFormat */

function pad(value) {
  return String(value).padStart(2, '0');
}

/** @type {Record<TrackerDateFormat, (date: Date) => string>} */
const DATE_FORMATS = {
  iso: date => date.toISOString(),
  date: date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
  datetime: date => `${DATE_FORMATS.date(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`,
};

/**
 * @param {number} epochMs
 * @param {TrackerDateFormat} [format] `date` and `datetime` use the machine's local time zone
 * @returns {string}
 */
export function formatTrackerDate(epochMs, format = 'iso') {
  let formatter = DATE_FORMATS[format];
  if (!formatter) throw new Error(`Unknown tracker date format "${format}". Known formats: ${Object.keys(DATE_FORMATS).join(', ')}.`);
  return formatter(new Date(epochMs));
}

/**
 * What a row patch holds: text, or for a source with `nativeValues` a progress or time value it stores natively.
 * @typedef {string | { type: 'progress', percent: number } | { type: 'time', epochMs: number, dateOnly: boolean }} TrackerCellValue
 */

/**
 * @param {{ nativeValues?: boolean }} source
 * @param {number} percent
 * @returns {TrackerCellValue}
 */
export function progressCell(source, percent) {
  return source.nativeValues ? {
    type: 'progress',
    percent,
  } : `${percent}%`;
}

/**
 * @param {{ nativeValues?: boolean }} source
 * @param {number} epochMs
 * @param {TrackerDateFormat} format a native value keeps the time of day unless the format is `date`
 * @returns {TrackerCellValue}
 */
export function timeCell(source, epochMs, format) {
  return source.nativeValues ? {
    type: 'time',
    epochMs,
    dateOnly: format === 'date',
  } : formatTrackerDate(epochMs, format);
}

/**
 * A patch that sets each mapped field; unmapped fields ('' names) are left out.
 * @template {TrackerCellValue} V
 * @param {Array<[string, V]>} entries [field name, value]
 * @returns {Record<string, V>}
 */
export function mappedPatch(entries) {
  let patch = {};
  for (let [name, value] of entries) {
    if (name) patch[name] = value;
  }
  return patch;
}

/**
 * Fill `{name}` placeholders of a message template.
 * @param {string} template
 * @param {Record<string, string>} values
 * @returns {string}
 */
export function fillTemplate(template, values) {
  return template.replace(/\{(\w+)\}/g, (match, name) => values[name] ?? '');
}

/**
 * @typedef {object} TrackerClaim
 * @property {string} owner `<workerId>@<installationId>`
 * @property {string} token unique per claim attempt
 * @property {number} expiresAt epoch ms
 */

const CLAIM_PATTERN = /^(\S+) #([0-9a-f]+) until (\S+)$/;

/**
 * @param {TrackerClaim} claim
 * @returns {string}
 */
export function formatClaim(claim) {
  return `${claim.owner} #${claim.token} until ${new Date(claim.expiresAt).toISOString()}`;
}

/**
 * @param {string | undefined} value
 * @returns {TrackerClaim | null} null for an empty or unreadable claim cell
 */
export function parseClaim(value) {
  // The claim is the cell's first line: a shared notification column carries a waiting note below it.
  let match = CLAIM_PATTERN.exec(String(value ?? '').trim().split('\n')[0].trim());
  if (!match) return null;
  let expiresAt = Date.parse(match[3]);
  if (!Number.isFinite(expiresAt)) return null;
  return {
    owner: match[1],
    token: match[2],
    expiresAt,
  };
}

/**
 * A claim cell without its claim: a shared notification column keeps the text below it.
 * @param {string | undefined} value
 * @returns {string}
 */
export function withoutClaim(value) {
  return String(value ?? '').trim().split('\n').slice(1).join('\n').trim();
}

/** @returns {string} */
export function newClaimToken() {
  return crypto.randomBytes(8).toString('hex');
}

function normalizeText(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ');
}

/**
 * A row's stable task id: its id field, or an id minted from what identifies the task (source, assignee,
 * title, description), so a re-published copy of an id-less row gets the same id.
 * @param {string} sourceId
 * @param {Record<string, string>} fields
 * @param {TrackerFieldMap} fieldMap
 * @returns {string}
 */
export function stableTaskId(sourceId, fields, fieldMap) {
  let explicit = normalizeText(fields[fieldMap.id]);
  if (explicit) return explicit;
  let identity = [
    sourceId,
    normalizeText(fields[fieldMap.assignee]).toLowerCase(),
    normalizeText(fields[fieldMap.title]),
    normalizeText(fields[fieldMap.description]),
  ].join('\n');
  return `task-${crypto.createHash('sha256').update(identity).digest('hex').slice(0, 12)}`;
}

/**
 * @typedef {object} TrackerTask
 * @property {string} taskId
 * @property {string} rowKey
 * @property {string} title
 * @property {string} description
 * @property {string} status
 * @property {TrackerClaim | null} claim
 * @property {string} sessionId
 * @property {boolean} hasExplicitId
 * @property {Record<string, string>} fields
 * @property {string} [claimedStatus] the row's status when the claim was won (set for the dispatcher)
 */

/**
 * @param {string} sourceId
 * @param {import('./task-sources.js').TrackerRow} row
 * @param {TrackerFieldMap} fieldMap
 * @returns {TrackerTask}
 */
export function taskFromRow(sourceId, row, fieldMap) {
  let fields = row.fields;
  return {
    taskId: stableTaskId(sourceId, fields, fieldMap),
    rowKey: row.rowKey,
    title: normalizeText(fields[fieldMap.title]),
    description: String(fields[fieldMap.description] ?? '').trim(),
    status: normalizeText(fields[fieldMap.status]),
    claim: parseClaim(fields[fieldMap.claim]),
    sessionId: normalizeText(fields[fieldMap.session]),
    hasExplicitId: Boolean(normalizeText(fields[fieldMap.id])),
    fields,
  };
}

/**
 * Find a task's row in a fresh read: the row at the remembered key when it still holds the task, otherwise
 * the first row with that task id (rows may have moved).
 * @param {TrackerTask[]} tasks
 * @param {string} taskId
 * @param {string} [rowKey]
 * @returns {TrackerTask | undefined}
 */
export function findTask(tasks, taskId, rowKey) {
  return tasks.find(task => task.rowKey === rowKey && task.taskId === taskId)
    ?? tasks.find(task => task.taskId === taskId);
}

/**
 * The row fields the queue itself writes: the claim, the run fields and every field a status patch sets. They
 * are never part of a task's input.
 * @param {TrackerFieldMap} fields
 * @param {Array<Record<string, string>>} patches
 * @returns {string[]}
 */
export function writtenFieldNames(fields, patches) {
  return [...new Set([
    fields.id,
    fields.claim,
    fields.session,
    fields.startedAt,
    fields.finishedAt,
    fields.notification,
    fields.output,
    fields.commitId,
    fields.progress,
    fields.stage,
    fields.lastUpdate,
    ...patches.flatMap(patch => Object.keys(patch)),
  ].filter(Boolean))];
}
