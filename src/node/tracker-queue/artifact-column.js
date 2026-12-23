// An optional column with the results of a task that readers of the table can open, on the task tab and the history tab.
// It is written apart from the claims: without the column nothing is written and every task runs as before.
import { secretHit } from '../preview-publication/preview-content.js';
import { reviewRecordLink } from '../review/review-publication.js';

const MAX_LINES = 8;
const MAX_LABEL = 80;
// Every write reads the tab again; the rest follows at the next polls.
const WRITES_PER_POLL = 5;
const LOCAL_HOST = /^(?:localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|\[|[^.]+$)|\.(?:local|internal)$/i;
const DOCUMENT_LABELS = {
  result: 'Result document',
  review: 'Review record',
};

/** @typedef {import('../../../types/artifacts.d.ts').CardArtifact} CardArtifact */

/**
 * @typedef {object} ArtifactColumnSettings
 * @property {string} column header of the column
 * @property {string[]} [documents] ids of Google Docs that every reader of the table may open
 */

function opensRemotely(link) {
  if (!URL.canParse(link)) return false;
  let url = new URL(link);
  return url.protocol === 'https:' && !url.username && !LOCAL_HOST.test(url.hostname);
}

/**
 * The cell text: one `Label: address` line per result that a reader of the table can open. A preview is unlisted but
 * open to anyone with its link; a document needs the word of the installation, because its permission is set in Google.
 * @param {CardArtifact[]} artifacts
 * @param {string[]} [documents]
 * @returns {string}
 */
export function artifactText(artifacts, documents = []) {
  let shared = new Set(documents.map(reviewRecordLink));
  let lines = artifacts
    .filter(({ kind, link }) => link && (kind === 'preview' || (kind === 'document' && shared.has(link))) && opensRemotely(link))
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || a.link.localeCompare(b.link))
    .map(({ kind, label, role, link }) => {
      let name = (label ?? DOCUMENT_LABELS[role] ?? 'Preview').replace(/\s+/g, ' ').trim();
      return `${name.slice(0, MAX_LABEL)}${kind === 'preview' && label ? ' (preview)' : ''}: ${link}`;
    })
    .filter(line => !secretHit(line));
  lines = [...new Set(lines)];
  let rest = lines.length - MAX_LINES;
  return (rest > 0 ? [...lines.slice(0, MAX_LINES), `${rest} more in Agent Portal`] : lines).join('\n');
}

function cellText(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n').trim();
}

/**
 * @param {object} context
 * @param {ArtifactColumnSettings} context.settings
 * @param {import('./task-sources.js').TrackerTaskSource} context.source
 * @param {(task: import('./tracker-rows.js').TrackerTask) => CardArtifact[]|null} context.artifactsOf null for a task without a card here
 * @param {import('./tracker-rows.js').TrackerFieldMap} context.fields
 * @param {import('./row-check.js').RowIdentity} context.identity
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} context.journal
 * @param {ReturnType<typeof import('./tracker-alert.js').createTrackerAlert>} context.alert
 * @param {(taskId: string, report: import('./row-check.js').DisplacedReport) => void} context.reportDisplaced
 * @param {() => boolean} context.held no write while true
 */
export function createArtifactColumn({ settings, source, artifactsOf, fields, identity, journal, alert, reportDisplaced, held }) {
  let { column, documents } = settings;

  // What the cell should hold now, or null when there is nothing to write. A text the queue did not write is a
  // person's, and so is a cell they emptied.
  function nextText(task) {
    let artifacts = artifactsOf(task);
    if (!artifacts) return null;
    let text = artifactText(artifacts, documents);
    let cell = cellText(task.fields[column]);
    let written = journal.artifactTexts(task.taskId);
    if (cell === text) {
      if (text && (written.length !== 1 || written[0] !== text)) journal.noteArtifactTexts(task.taskId, [text]);
      return null;
    }
    let own = written.length ? written.includes(cell) : !cell;
    return own ? text : null;
  }

  /**
   * @param {import('./tracker-rows.js').TrackerTask} task
   * @param {string} text
   * @param {import('./task-sources.js').TrackerTaskSource['updateRow']} write
   */
  async function writeText(task, text, write) {
    let cell = String(task.fields[column] ?? '');
    // Both texts count as the queue's own until the write is confirmed, also after a restart.
    journal.noteArtifactTexts(task.taskId, [cellText(cell), text]);
    await write(task.rowKey, {
      [column]: text,
    }, {
      [fields.id]: task.fields[fields.id] ?? '',
      [column]: cell,
    }, identity);
    journal.noteArtifactTexts(task.taskId, [text]);
  }

  /** @returns {boolean} whether the pass goes on with the next row */
  function goesOn(error, task, tab) {
    if (error.code === 'generation_fenced' || error.code === 'google_auth_required') throw error;
    if (error.displaced) {
      reportDisplaced(task.taskId, {
        ...error.report,
        message: `On the ${tab}: ${error.report.message}`,
        summary: `On the ${tab}: ${error.report.summary}`,
      });
    }
    if (error.code === 'row_changed') return true;
    alert('artifacts_not_written', `The "${column}" column was not written: ${error.message} The next poll tries again.`);
    return false;
  }

  /**
   * One pass after the claims: brings the column of both tabs up to date.
   * @param {{ tasks: import('./tracker-rows.js').TrackerTask[], archive: import('./tracker-history.js').TrackerArchive|null }} listing
   */
  async function sync({ tasks, archive }) {
    let tabs = [
      {
        name: 'task tab',
        rows: tasks,
        write: (...args) => source.updateRow(...args),
      },
      {
        name: 'history tab',
        rows: (source.updateHistoryRow && archive?.tasks) || [],
        write: (...args) => source.updateHistoryRow(...args),
      },
    ];
    let ids = tabs.flatMap(({ rows }) => rows.map(task => task.taskId));
    let repeated = new Set(ids.filter((id, index) => ids.indexOf(id) !== index));
    let left = WRITES_PER_POLL;
    for (let { name, rows, write } of tabs) {
      if (source.fixedFields && rows.length && !Object.hasOwn(rows[0].fields, column)) {
        alert('artifacts_column_missing', `The ${name} has no "${column}" column, so it shows no artifacts. Tasks run as before.`);
        continue;
      }
      for (let task of rows) {
        if (!Object.hasOwn(task.fields, column) || repeated.has(task.taskId) || journal.openWrite(task.taskId)) continue;
        let text = nextText(task);
        if (text === null) continue;
        if (!left || held()) return;
        left -= 1;
        try {
          await writeText(task, text, write);
        } catch (error) {
          if (!goesOn(error, task, name)) return;
        }
      }
    }
  }

  return {
    sync,
  };
}
