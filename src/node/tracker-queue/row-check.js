// Whether a write by row number reached the row it was meant for. Somebody can move rows between the read of a row
// and the write; the answer comes from comparing the tab before the write with the tab after it.
import crypto from 'node:crypto';

/** @typedef {import('./task-sources.js').TrackerRow} TrackerRow */
/** @typedef {import('./tracker-rows.js').TrackerCellValue} TrackerCellValue */

/**
 * The columns that name a task to a person and to the check.
 * @typedef {{ id: string, number?: string }} RowIdentity
 */

/**
 * What a later look at the tab needs to judge a write. It is plain data, so it can wait in a state file.
 * @typedef {object} WriteCheck
 * @property {string} rowKey the row the write named
 * @property {RowIdentity} identity
 * @property {Record<string, TrackerCellValue>} patch
 * @property {string[]} unwritten the guarded columns the write left alone
 * @property {string|null} ownKey
 * @property {Record<string, string>} held the guarded and written columns of the row before the write
 * @property {Array<{ rowKey: string, key: string|null, texts: Record<string, string> }>} before every row, with the
 *   written and the identity columns
 * @property {string[]} [formatted] the columns whose number format the write set
 * @property {boolean} [unanswered] Google did not answer the write, so it may never have been stored
 */

/**
 * A row that got a write meant for another one.
 * @typedef {object} HitRow
 * @property {string} rowKey
 * @property {string} id
 * @property {string} number
 * @property {string[]} columns the columns that changed
 * @property {Record<string, string>|null} previous their earlier texts; null when the row was not read before
 */

const OWN_TEXT_LENGTH = 20;

function textOf(fields, name) {
  return String(fields?.[name] ?? '').trim();
}

// A row is known by its task id. One without an id, or whose id the write itself sets, is known by the guarded
// columns the write leaves alone; a row with none of them filled has no key.
function keyOf(fields, { identity, patch, unwritten }) {
  let id = textOf(fields, identity.id);
  if (id && !Object.hasOwn(patch, identity.id)) return `id:${id}`;
  let values = unwritten.map(name => textOf(fields, name));
  return values.some(Boolean) ? crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex') : null;
}

function pick(fields, names) {
  return Object.fromEntries(names.map(name => [name, String(fields?.[name] ?? '')]));
}

/**
 * @param {object} write
 * @param {string} write.rowKey
 * @param {RowIdentity} write.identity
 * @param {Record<string, TrackerCellValue>} write.patch
 * @param {Record<string, string>} write.guard
 * @param {TrackerRow[]} write.rows the tab as the guard saw it
 * @param {string[]} [write.formatted]
 * @returns {WriteCheck}
 */
export function createWriteCheck({ rowKey, identity, patch, guard, rows, formatted = [] }) {
  let written = Object.keys(patch);
  let known = {
    identity,
    patch,
    unwritten: Object.keys(guard).filter(name => !written.includes(name)),
  };
  let own = rows.find(row => row.rowKey === rowKey)?.fields;
  let named = [identity.id, identity.number].filter(Boolean);
  return {
    ...known,
    rowKey,
    ownKey: keyOf(own, known),
    held: pick(own, [...new Set([...Object.keys(guard), ...written])]),
    before: rows.map(row => ({
      rowKey: row.rowKey,
      key: keyOf(row.fields, known),
      texts: pick(row.fields, [...new Set([...named, ...written])]),
    })),
    ...(formatted.length ? { formatted } : {}),
  };
}

/**
 * @param {WriteCheck} check
 * @param {Record<string, string>} fields what the named row holds now
 * @returns {boolean} whether it is still the row the write was meant for
 */
export function holdsOwnRow(check, fields) {
  return keyOf(fields, check) === check.ownKey;
}

function earlierTexts(check, row, key) {
  let same = check.before.filter(item => item.key === key);
  let known = same.find(item => item.rowKey === row.rowKey) ?? (key ? same[0] : undefined);
  return known?.texts ?? (key ? null : {});
}

function hitRow(check, row) {
  let previous = earlierTexts(check, row, keyOf(row.fields, check));
  let names = Object.keys(check.patch);
  let changed = names.filter(name => textOf(row.fields, name) !== textOf(previous, name));
  let texts = names.filter(name => typeof check.patch[name] === 'string');
  let filled = texts.filter(name => String(check.patch[name]).trim());
  let matches = name => textOf(row.fields, name) === String(check.patch[name]).trim();
  let hit;
  if (row.rowKey === check.rowKey) {
    hit = filled.length ? filled.some(name => changed.includes(name) && matches(name)) : Boolean(previous) && changed.length > 0;
  } else {
    // The row moved on after the write. Only a text of some length tells it from a row that got its own status.
    hit = texts.every(matches) && filled.some(name => changed.includes(name) && String(check.patch[name]).length >= OWN_TEXT_LENGTH);
  }
  if (!hit) return null;
  let label = { ...row.fields, ...(previous && Object.hasOwn(check.patch, check.identity.id) ? previous : {}) };
  return {
    rowKey: row.rowKey,
    id: textOf(label, check.identity.id),
    number: check.identity.number ? textOf(label, check.identity.number) : '',
    columns: previous ? changed : names,
    previous: previous ? pick(previous, changed) : null,
  };
}

/**
 * @param {WriteCheck} check
 * @param {TrackerRow[]} rows the tab read after the write
 * @returns {{ landed: boolean, own: TrackerRow|null, hits: HitRow[] }} `own` is the row the write was meant for,
 *   wherever it is now
 */
export function judgeWrite(check, rows) {
  let candidates = rows.filter(row => holdsOwnRow(check, row.fields));
  let own = candidates.find(row => row.rowKey === check.rowKey) ?? candidates[0] ?? null;
  let changes = Object.entries(check.patch).filter(([name, value]) => (
    typeof value === 'string' && value.trim() !== textOf(check.held, name)));
  let filled = changes.filter(([, value]) => String(value).trim());
  let shows = ([name, value]) => textOf(own.fields, name) === String(value).trim();
  // One request writes all cells, so one new text on the row stands for the rest, also after a person's edit.
  let landed = Boolean(own) && (changes.length
    ? (filled.length ? filled.some(shows) : changes.every(shows))
    : Object.keys(check.patch).some(name => textOf(own.fields, name) !== textOf(check.held, name)));
  return {
    landed,
    own,
    hits: landed ? [] : rows.filter(row => row !== own).map(row => hitRow(check, row)).filter(Boolean),
  };
}

/**
 * @typedef {object} DisplacedReport
 * @property {string} message what a person needs to put the cells back, with their earlier texts; for the app log
 * @property {string} summary the rows and columns without cell texts
 * @property {Array<{ rowKey: string, columns: string[] }>} rows
 * @property {string[]} taskIds the tasks of the rows that were hit, as far as known
 */

/**
 * The Portal writes nothing more into a row that got a write meant for another one.
 * @param {ReturnType<typeof judgeWrite>} verdict
 * @param {WriteCheck} check
 * @returns {DisplacedReport|null} null when the write is on its row, went away with it or was never stored
 */
export function displacedReport({ landed, own, hits }, check) {
  if (landed || (!hits.length && !own)) return null;
  // Without an answer nothing shows that the write was stored, and it could miss only a row that moved.
  if (!hits.length && check.unanswered && own.rowKey === check.rowKey) return null;
  let formats = check.formatted?.length
    ? ` The write also set the number format of ${check.formatted.join(', ')} there; the earlier format is in the version history of the sheet.`
    : '';
  if (!hits.length) {
    let columns = Object.keys(check.patch);
    let state = check.unanswered
      ? `A write to row ${check.rowKey} got no answer and is not on its row. It may not have been stored, or it hit a row that was not recognised.`
      : `A write to row ${check.rowKey} is not on its row, and the row it may have hit was not recognised.`;
    let message = `${state} Check ${columns.join(', ')} around that row in the version history of the sheet.${formats}`;
    return {
      message,
      summary: message,
      rows: [
        {
          rowKey: check.rowKey,
          columns,
        },
      ],
      taskIds: [],
    };
  }
  let named = hits.map(({ rowKey, id, number, columns, previous }) => ({
    rowKey,
    columns,
    previous,
    name: [
      id ? `Task ID ${id}` : 'no Task ID',
      ...(number ? [`Task # ${number.replace(/^#/, '')}`] : []),
      `row ${rowKey}`,
    ].join(', '),
  }));
  return {
    message: named.map(({ name, columns, previous }) => {
      let cells = previous
        ? `Restore by hand: ${columns.map(column => `${column}: ${previous[column] ? JSON.stringify(previous[column]) : 'empty'}`).join('; ')}.`
        : `The earlier texts of ${columns.join(', ')} are not known; see the version history of the sheet.`;
      return `Rows moved during a write of the Portal, and it hit another row (${name}). ${cells}${formats}`;
    }).join('\n'),
    summary: named.map(({ name, columns, previous }) => {
      let texts = previous ? 'The earlier texts are in the app log of this Portal' : 'The earlier texts are not known; see the version history of the sheet';
      return `Rows moved during a write of the Portal, and it hit another row (${name}). Restore by hand: ${columns.join(', ')}. ${texts}.${formats}`;
    }).join('\n'),
    rows: named.map(({ rowKey, columns }) => ({
      rowKey,
      columns,
    })),
    taskIds: hits.map(({ id }) => id).filter(Boolean),
  };
}
