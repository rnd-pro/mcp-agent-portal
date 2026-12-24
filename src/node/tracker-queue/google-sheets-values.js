// What the Google Sheets source puts in a cell: the queue's progress and time values as the numbers Sheets
// stores for percentages and date-times, everything else as text.

const SERIAL_EPOCH = Date.UTC(1899, 11, 30);
const DAY_MS = 86_400_000;
// Sheets names a time zone it does not recognize by its offset.
const OFFSET_ZONE = /^GMT([+-])(\d\d):(\d\d)$/;

// The wall clock of a time zone at an instant, as the epoch ms of the same reading in UTC.
function wallTime(epochMs, timeZone) {
  let offset = OFFSET_ZONE.exec(timeZone);
  if (offset) {
    let minutes = Number(offset[2]) * 60 + Number(offset[3]);
    return epochMs + (offset[1] === '-' ? -minutes : minutes) * 60_000;
  }
  let parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(epochMs).map(part => [
    part.type,
    Number(part.value),
  ]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

const PERCENT_FORMAT = {
  type: 'PERCENT',
  pattern: '0%',
};
const DATE_FORMAT = {
  type: 'DATE',
  pattern: 'yyyy-mm-dd',
};
const DATE_TIME_FORMAT = {
  type: 'DATE_TIME',
  pattern: 'yyyy-mm-dd hh:mm:ss',
};

const FORMAT_BY_KIND = {
  progress: PERCENT_FORMAT,
  date: DATE_FORMAT,
  datetime: DATE_TIME_FORMAT,
};

/**
 * The number format of a column kind, for a repair of cells that have none.
 * @param {string} kind `progress`, `date` or `datetime`
 * @returns {{ type: string, pattern: string }}
 */
export function kindFormat(kind) {
  if (!FORMAT_BY_KIND[kind]) throw new Error(`Unknown number format kind "${kind}"; use progress, date or datetime.`);
  return FORMAT_BY_KIND[kind];
}

/**
 * The number format a progress or time value shows in a cell that has none.
 * @param {import('./tracker-rows.js').TrackerCellValue} value a progress or time value, not text
 * @returns {{ type: string, pattern: string }}
 */
export function sheetNumberFormat(value) {
  if (value.type === 'progress') return PERCENT_FORMAT;
  return value.dateOnly ? DATE_FORMAT : DATE_TIME_FORMAT;
}

/**
 * @param {import('./tracker-rows.js').TrackerCellValue} value
 * @param {string|null} timeZone the spreadsheet's time zone, needed for a time value
 * @returns {string|number} a number for progress (fraction of 1), time (date serial) and a plain number, otherwise text
 */
export function sheetCellValue(value, timeZone) {
  if (typeof value === 'number') return value;
  if (typeof value !== 'object' || value === null) return String(value ?? '');
  if (value.type === 'progress') return value.percent / 100;
  let serial = (wallTime(value.epochMs, timeZone) - SERIAL_EPOCH) / DAY_MS;
  return value.dateOnly ? Math.floor(serial) : serial;
}

// A formula that fills the cells below or beside it; a value written into them breaks it.
const SPILLING_FORMULA = /\b(ARRAYFORMULA|BYROW|FILTER|IMPORTRANGE|MAKEARRAY|MAP|QUERY|SCAN|SEQUENCE|SORT|UNIQUE)\s*\(/i;
const QUOTED_TEXT = /"[^"]*"/g;

/**
 * @param {{ formula?: string }|undefined} cell
 * @returns {boolean}
 */
export function spills(cell) {
  return Boolean(cell?.formula) && SPILLING_FORMULA.test(cell.formula.replace(QUOTED_TEXT, ''));
}
