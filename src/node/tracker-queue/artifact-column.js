// An optional column with the results of a task that readers of the table can open, on the task tab and the history tab.
// It is written apart from the claims: without the column nothing is written and every task runs as before.
import { secretHit } from '../preview-publication/preview-content.js';
import { reviewRecordLink } from '../review/review-publication.js';
import { createWriteCheck, displacedReport, judgeWrite } from './row-check.js';

const MAX_LINES = 8;
const MAX_LABEL = 80;
// Every write reads the tab again; the rest follows at the next polls.
const WRITES_PER_POLL = 5;
const LOCAL_HOST = /^(?:localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|\[|[^.]+$)|\.(?:local|internal)$/i;
const TASK_TAB = 'task tab';
const HISTORY_TAB = 'history tab';
const DOCUMENT_LABELS = {
  result: 'Result document',
  review: 'Review record',
};

// A line as artifactText() writes it. A person can write one too, so it is a hint and no proof.
const OWN_LINE = /^(?:(?:.+ \(preview\)|Preview|Result document|Review record): https:\/\/\S+|\d+ more in Agent Portal)$/;

/** @typedef {import('../../../types/artifacts.d.ts').CardArtifact} CardArtifact */

/**
 * @typedef {object} ArtifactColumnSettings
 * @property {string} column header of the column
 * @property {string[]} [documents] ids of Google Docs that every reader of the table may open
 */

/**
 * A write whose outcome is not known yet, recorded before it is sent, so that a stop in between leaves it too.
 * @typedef {import('./row-check.js').WriteCheck & { taskId: string, tab: string }} OpenArtifactWrite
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

/** @typedef {{ tasks: import('./tracker-rows.js').TrackerTask[], archive: import('./tracker-history.js').TrackerArchive|null }} TrackerListing */

/**
 * @typedef {object} ArtifactTab
 * @property {string} name
 * @property {import('./tracker-rows.js').TrackerTask[]} rows
 * @property {import('./task-sources.js').TrackerTaskSource['updateRow']} write
 */

/** @typedef {{ task: import('./tracker-rows.js').TrackerTask, text: string, tab: ArtifactTab }} ArtifactChange */

/**
 * @param {object} context
 * @param {ArtifactColumnSettings} context.settings
 * @param {import('./task-sources.js').TrackerTaskSource} context.source
 * @param {import('./tracker-queue.js').TrackerDispatcher['artifactLookup']} context.lookup
 * @param {(task: import('./tracker-rows.js').TrackerTask) => boolean} context.assignedHere
 * @param {import('./tracker-rows.js').TrackerFieldMap} context.fields
 * @param {import('./row-check.js').RowIdentity} context.identity
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} context.journal
 * @param {ReturnType<typeof import('./tracker-alert.js').createTrackerAlert>} context.alert
 * @param {(taskId: string, report: import('./row-check.js').DisplacedReport) => void} context.reportDisplaced
 * @param {() => boolean} context.held no write while true
 */
export function createArtifactColumn({ settings, source, lookup, assignedHere, fields, identity, journal, alert, reportDisplaced, held }) {
  let { column, documents } = settings;

  // What the cell should hold now, or null when there is nothing to write. A text without a record as the queue's own
  // is a person's, and so is a cell they emptied.
  function nextText(task, artifacts) {
    let text = artifactText(artifacts, documents);
    let cell = cellText(task.fields[column]);
    let written = journal.artifactTexts(task.taskId);
    if (cell === text) {
      if (text && (written.length !== 1 || written[0] !== text)) journal.noteArtifacts(task.taskId, [text]);
      return null;
    }
    let own = written.length ? written.includes(cell) : !cell;
    return own ? text : null;
  }

  function isDoubtful(task) {
    let cell = cellText(task.fields[column]);
    return Boolean(cell) && assignedHere(task) && !journal.artifactTexts(task.taskId).length
      && !journal.doubtedArtifacts(task.taskId) && cell.split('\n').every(line => OWN_LINE.test(line));
  }

  function report({ taskId, tab }, displaced) {
    let where = `On the ${tab}, a write of "${column}" meant for task ${taskId}`;
    reportDisplaced(taskId, {
      ...displaced,
      message: `${where}: ${displaced.message}`,
      summary: `${where}: ${displaced.summary}`,
    });
    // The queue replaced its own text there: an emptied cell is not a person's wish then, and is filled again.
    for (let hit of displaced.taskIds) {
      let written = journal.artifactTexts(hit);
      if (written.length) journal.noteArtifacts(hit, [...new Set([...written, ''])]);
    }
  }

  /**
   * Looks for the outcome of an open write by the Task IDs of the rows, before anything else is written. A row that
   * got the text of another one is reported with its earlier text.
   * @param {TrackerListing} listing
   */
  function settle({ tasks, archive }) {
    let open = journal.artifactWrite();
    if (!open) return;
    let archived = archive?.tasks ?? [];
    let [rows, others] = open.tab === HISTORY_TAB ? [archived, tasks] : [tasks, archived];
    let verdict = judgeWrite(open, rows);
    if (!verdict.own && !verdict.hits.length) {
      // The row may have gone to the other tab: without a look at both nothing is known.
      if (!archive) return;
      verdict = {
        ...judgeWrite(open, others),
        hits: [],
      };
      verdict.own = {
        rowKey: '',
        fields: {},
      };
    }
    let displaced = displacedReport(verdict, open);
    if (displaced) report(open, displaced);
    journal.noteArtifacts(open.taskId, journal.artifactTexts(open.taskId));
    alert.forget('write_unconfirmed', open.taskId);
  }

  /**
   * @param {ArtifactChange} change
   */
  async function writeText({ task, text, tab }) {
    let { taskId, rowKey } = task;
    let cell = String(task.fields[column] ?? '');
    let written = journal.artifactTexts(taskId);
    let patch = {
      [column]: text,
    };
    let guard = {
      [fields.id]: task.fields[fields.id] ?? '',
      [column]: cell,
    };
    // Until the write is confirmed both texts count as the queue's own.
    let hold = check => journal.noteArtifacts(taskId, [cellText(cell), text], {
      ...check,
      taskId,
      tab: tab.name,
    });
    hold({
      ...createWriteCheck({
        rowKey,
        identity,
        patch,
        guard,
        rows: tab.rows,
      }),
      unanswered: true,
    });
    try {
      await tab.write(rowKey, patch, guard, identity);
    } catch (error) {
      if (error.code === 'write_unconfirmed') hold(error.check);
      else if (error.code !== 'generation_fenced') journal.noteArtifacts(taskId, written);
      throw error;
    }
    journal.noteArtifacts(taskId, [text]);
  }

  /** @returns {boolean} whether the pass goes on with the next row */
  function goesOn(error, { task, tab }) {
    if (error.code === 'generation_fenced' || error.code === 'google_auth_required') throw error;
    if (error.displaced) {
      report({
        taskId: task.taskId,
        tab: tab.name,
      }, error.report);
    }
    if (error.code === 'row_changed') return true;
    if (error.code === 'write_unconfirmed') {
      alert('write_unconfirmed', `On the ${tab.name}, a write of "${column}" for task ${task.taskId} (row ${task.rowKey}) is not confirmed. The next poll checks the rows by Task ID before the column is written again.`, task.taskId);
    } else {
      alert('artifacts_not_written', `The "${column}" column was not written: ${error.message} The next poll tries again.`);
    }
    return false;
  }

  /** @returns {ArtifactTab[]} the tabs that have the column */
  function tabsOf({ tasks, archive }) {
    return [
      {
        name: TASK_TAB,
        rows: tasks,
        write: (...args) => source.updateRow(...args),
      },
      {
        name: HISTORY_TAB,
        rows: (source.updateHistoryRow && archive?.tasks) || [],
        write: (...args) => source.updateHistoryRow(...args),
      },
    ].filter(({ name, rows }) => {
      let missing = source.fixedFields && rows.length && !Object.hasOwn(rows[0].fields, column);
      if (missing) alert('artifacts_column_missing', `The ${name} has no "${column}" column, so it shows no artifacts. Tasks run as before.`);
      return !missing;
    });
  }

  /**
   * One pass after the claims: brings the column of both tabs up to date.
   * @param {TrackerListing} listing
   */
  async function sync(listing) {
    if (journal.artifactWrite()) return;
    let counts = new Map();
    for (let { taskId } of [...listing.tasks, ...(listing.archive?.tasks ?? [])]) counts.set(taskId, (counts.get(taskId) ?? 0) + 1);
    let artifactsOf = lookup();
    /** @type {ArtifactChange[]} */
    let changes = [];
    let doubtful = [];
    for (let tab of tabsOf(listing)) {
      for (let task of tab.rows) {
        if (!Object.hasOwn(task.fields, column) || counts.get(task.taskId) > 1 || journal.openWrite(task.taskId)) continue;
        let artifacts = artifactsOf(task);
        let text = artifacts && nextText(task, artifacts);
        if (text !== null) {
          changes.push({
            task,
            text,
            tab,
          });
        } else if (isDoubtful(task)) doubtful.push(task);
      }
    }
    if (doubtful.length) {
      // The text of another task got there by a displaced write, which has its own report.
      let unknown = doubtful.filter(({ fields: cells }) => !journal.isArtifactText(cellText(cells[column]))).map(task => task.taskId);
      if (unknown.length) {
        alert('artifacts_text_unknown', `The "${column}" column of ${unknown.join(', ')} holds links this queue has no record of writing. They stay as they are and may be out of date. Empty a cell to have it filled again.`);
      }
      journal.noteArtifactDoubts(doubtful.map(task => task.taskId));
    }
    for (let change of changes.slice(0, WRITES_PER_POLL)) {
      if (held()) return;
      try {
        await writeText(change);
      } catch (error) {
        if (!goesOn(error, change)) return;
      }
    }
  }

  return {
    settle,
    sync,
  };
}
