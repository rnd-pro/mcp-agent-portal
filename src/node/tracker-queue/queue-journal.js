import crypto from 'node:crypto';

import { writeJsonAtomic } from '../ops/file-lock.js';
import { readStateJson } from '../../../packages/agent-pool-mcp/src/isolation/state-file.js';

/**
 * What this installation knows about a task it claimed. `done` and `failed` entries stay, so a re-published
 * row of a finished task is not run again.
 * @typedef {object} JournalEntry
 * @property {string} taskId
 * @property {string} rowKey
 * @property {string} token claim token on the row
 * @property {'claiming' | 'claimed' | 'running' | 'done' | 'failed' | 'released' | 'cancelled'} state claiming: the
 *   claim token is journaled before the claim write, so a restart in the settle window finds its own claim;
 *   released: reassigned to another worker (claimed afresh if it comes back); cancelled: by the owner
 * @property {string} [sessionId]
 * @property {string} [claimedStatus] the row's status when the claim was won
 * @property {string} [startGuard] fingerprint of the claimed row before writing the start status
 * @property {{state: 'done'|'failed', accepted?: boolean, statusKept?: boolean, before: string, receipt: string, evidence?: Record<string, string>, outputField?: string}} [delivery]
 *   evidence for recovering a terminal write without copying the result into the journal; `evidence` holds hashes of
 *   the written texts by column
 * @property {number} [revision] the input revision this worker has applied
 * @property {string} [fingerprint] fingerprint of that revision's input fields
 * @property {Record<string, string>} [inputValues] hash per input field of that revision
 * @property {number} [fingerprintVersion] how the fingerprint was computed (input-revision.js FINGERPRINT_VERSION)
 * @property {string[]} [inputFields] the input fields the fingerprint covers
 * @property {{ entry: JournalEntry | null }} [previous] for a claim intent: the entry it replaces
 * @property {number} [writtenAt] for a claim intent: when its claim write returned within `maxWriteLagMs`; without it
 *   the claim on the row is not trusted after a restart
 * @property {{ fingerprint: string, firstSeenAt: number, answer?: string|null }} [pending] an input edit that is still settling, and
 *   the status the owner set with it to answer a question
 * @property {string} [lastStatus] the row status at the last poll
 * @property {boolean} [rowOver] whether the last status seen on the row of an ended task was one that accepts or cancels it
 * @property {string} [writtenStatus] the status this queue last wrote (never an event)
 * @property {boolean} [accepted] the queue wrote an accepted done status itself: the card closes at the next poll
 * @property {number} [turnSince] when a finished result first waited for nothing but an open turn
 * @property {number} [doneTold] the input revision whose done alert was sent before an open turn took the done status back
 * @property {boolean} [paused] paused by a status event
 * @property {{ reported: string, since: number, hasRetriedPush?: boolean }} [handoff] reassigned and not released yet, with the
 *   `reported` state before it
 * @property {number} [statusEvents] status and assignee events delivered so far
 * @property {string[]} [handled] logical event keys already delivered
 * @property {string} [waitingForGroup] the status written on release while the owner must act (an unresolved group
 *   or an unrecognised card)
 * @property {boolean} [askedForCard] released because the card of an already started task was not recognised
 * @property {boolean} [statusLeft] the row of a finished task has left the status it had at the finish
 * @property {string} [lateInput] fingerprint of the input a finished row got after its task finished, while the row was
 *   last told about it (late-input.js)
 * @property {string} [answeredKey] the orchestrator's answer last written to the row
 * @property {string} [answerText] that answer while the row still shows it, below any question or waiting note
 * @property {Record<string, string>} [answerBeside] the cards whose open question the row showed beside the answer, each
 *   with the owner's last reply at that time
 * @property {string} [reason]
 * @property {boolean} [reshow] the owner acted on the row but a question is still open: it is written again
 * @property {{ entry: JournalEntry, text: string }} [asking] a question on its way to the row: the entry once the row shows it,
 *   and its notification text, which tells that
 * @property {string[]} [announced] keys of the questions the owner was last alerted about
 * @property {string} [reported] the run state last written to the row: 'running' or 'waiting:<kind>:<reason>';
 *   'reclaimed' while the row shows the note of an earlier claim
 * @property {{ progress?: number, stage?: string }} [shown] the progress and stage last written to the row
 * @property {string|null} [ownerStage] the stage text the owner had written before the claim; null: none
 * @property {string} [note] the waiting note last written to the notification field
 * @property {number} expiresAt claim expiry written to the row
 * @property {number} updatedAt
 */

/**
 * @param {string} sourceId
 * @returns {string} the name of the files kept for a source
 */
export function sourceKeyOf(sourceId) {
  return crypto.createHash('sha256').update(sourceId).digest('hex').slice(0, 12);
}

/**
 * The installation's local record of claimed tasks for one source, kept in a JSON file. Only the holder of the
 * queue's poll lock reads and writes it; call `reload` after taking the lock.
 * @param {string} filePath
 * @param {import('./tracker-continuity.js').RuntimeFence|null} [fence]
 */
export function createQueueJournal(filePath, fence = null) {
  /** @type {Record<string, JournalEntry>} */
  let entries = {};
  /** @type {Record<string, import('./tracker-checked-writes.js').OpenWrite>} writes the next poll must look at, by task */
  let writes = {};
  /** @type {string[]} names of the history tabs this queue has read, in lower case */
  let historySheets = [];
  /** @type {Record<string, string[]>} the texts of the artifacts column that are the queue's own, by task */
  let artifactTexts = {};
  /** @type {import('./artifact-column.js').OpenArtifactWrite|null} a write of that column whose outcome is not known */
  let artifactWrite = null;
  /** @type {string[]} tasks whose text in that column a person was told the queue cannot place */
  let artifactDoubts = [];

  function save() {
    writeJsonAtomic(filePath, {
      tasks: entries,
      ...(Object.keys(writes).length ? { writes } : {}),
      ...(historySheets.length ? { historySheets } : {}),
      ...(Object.keys(artifactTexts).length ? { artifactTexts } : {}),
      ...(artifactWrite ? { artifactWrite } : {}),
      ...(artifactDoubts.length ? { artifactDoubts } : {}),
    });
  }

  return {
    /**
     * Re-read the file: another process may have held the poll lock since the last read. A missing file is an
     * empty journal; a damaged one throws (CorruptStateError) and is left as it is, so no claim is made over
     * the record of the tasks this installation runs.
     */
    reload() {
      let stored = readStateJson(filePath, {
        empty: () => ({ tasks: {} }),
        label: 'tracker queue journal',
      });
      entries = stored.tasks ?? {};
      writes = stored.writes ?? {};
      historySheets = stored.historySheets ?? [];
      artifactTexts = stored.artifactTexts ?? {};
      artifactWrite = stored.artifactWrite ?? null;
      artifactDoubts = stored.artifactDoubts ?? [];
    },
    /**
     * @param {string} taskId
     * @returns {JournalEntry | undefined}
     */
    get(taskId) {
      return entries[taskId];
    },
    /** @returns {JournalEntry[]} */
    active() {
      return Object.values(entries).filter(entry => entry.state === 'claimed' || entry.state === 'running');
    },
    /**
     * @param {JournalEntry} entry
     */
    put(entry) {
      fence?.assertCurrent('update the tracker journal');
      entries[entry.taskId] = entry;
      save();
    },
    /**
     * Forget a task so a row with its id can be claimed again.
     * @param {string} taskId
     */
    forget(taskId) {
      fence?.assertCurrent('remove a tracker journal entry');
      delete entries[taskId];
      save();
    },
    /** @param {string} taskId */
    openWrite: taskId => writes[taskId],
    openWrites: () => Object.values(writes),
    /** @param {import('./tracker-checked-writes.js').OpenWrite} write */
    holdWrite(write) {
      fence?.assertCurrent('record an unconfirmed tracker write');
      writes[write.taskId] = write;
      save();
    },
    /** @param {string} taskId */
    closeWrite(taskId) {
      if (!writes[taskId]) return;
      fence?.assertCurrent('settle a tracker write');
      delete writes[taskId];
      save();
    },
    /** @param {string} taskId */
    artifactTexts: taskId => artifactTexts[taskId] ?? [],
    /** @param {string} text */
    isArtifactText: text => Object.values(artifactTexts).some(texts => texts.includes(text)),
    artifactWrite: () => artifactWrite,
    /**
     * @param {string} taskId
     * @param {string[]} texts
     * @param {import('./artifact-column.js').OpenArtifactWrite|null} [write] the write that is still open after this
     */
    noteArtifacts(taskId, texts, write = null) {
      fence?.assertCurrent('record a tracker artifacts text');
      if (texts.length) artifactTexts[taskId] = texts;
      else delete artifactTexts[taskId];
      artifactWrite = write;
      save();
    },
    /** @param {string} taskId */
    doubtedArtifacts: taskId => artifactDoubts.includes(taskId),
    /** @param {string[]} taskIds */
    noteArtifactDoubts(taskIds) {
      fence?.assertCurrent('record tracker artifacts texts of unknown origin');
      artifactDoubts.push(...taskIds);
      save();
    },
    /** @param {string} name */
    usedHistory: name => historySheets.includes(name.toLowerCase()),
    /** @param {string} name */
    noteHistory(name) {
      if (historySheets.includes(name.toLowerCase())) return;
      fence?.assertCurrent('record the tracker history tab');
      historySheets.push(name.toLowerCase());
      save();
    },
  };
}
