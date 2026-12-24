// Tasks this installation still runs whose row a person moved to the history tab. What the row says there ends the
// task; nothing here writes to that tab.
import crypto from 'node:crypto';

import { endStageOf } from './review-stage.js';

/** @typedef {import('./queue-journal.js').JournalEntry} JournalEntry */
/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */

function textHash(value) {
  let text = String(value ?? '').replace(/\r\n/g, '\n').trim();
  return text ? crypto.createHash('sha256').update(text).digest('hex') : '';
}

/**
 * Hashes of the texts by which a result write is recognised later: the result cells that change, or without any the
 * other changing texts. A status or an output the row held before proves nothing.
 * @param {TrackerTask} task the row before the write
 * @param {Record<string, import('./tracker-rows.js').TrackerCellValue>} patch
 * @param {string[]} resultFields
 * @returns {Record<string, string>} by column name
 */
export function resultEvidence(task, patch, resultFields) {
  let changed = Object.entries(patch)
    .filter(([, value]) => typeof value === 'string')
    .map(([name, value]) => [name, textHash(value)])
    .filter(([name, hash]) => hash && hash !== textHash(task.fields[name]));
  let results = changed.filter(([name]) => resultFields.includes(name));
  return Object.fromEntries(results.length ? results : changed);
}

/**
 * @param {object} context
 * @param {import('./tracker-queue.js').TrackerDispatcher} context.dispatcher
 * @param {import('./tracker-rows.js').TrackerFieldMap} context.fields
 * @param {{ done: Record<string, string>, failed: Record<string, string> }} context.patches
 * @param {{ pause: string[], cancel: string[], done: string[] }} context.statusEvents lower case
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} context.journal
 * @param {(entry: object, state: string, result: object, options: object) => Promise<void>} context.complete
 * @param {(entry: JournalEntry, task: TrackerTask, kind: 'cancellation'|'completion'|'pause', result: object) => Promise<JournalEntry>} context.applyOwnerStatus
 * @param {(reason: string, message: string, taskId?: string) => void} context.alert
 */
export function createArchivedTasks({ dispatcher, fields, patches, statusEvents, journal, complete, applyOwnerStatus, alert }) {
  async function closeDelivery({ delivery, ...entry }, task, result) {
    let evidence = Object.entries(delivery.evidence ?? {});
    let delivered = !task.claim && evidence.some(([name, hash]) => textHash(task.fields[name]) === hash);
    if (!delivered) {
      alert('write_dropped', `Task ${entry.taskId}: its result was not found on the row on the history tab. Nothing is written there; see the board for the result.`, entry.taskId);
    }
    let answeredKey = (delivered && delivery.answeredKey) || entry.answeredKey;
    await complete({ ...entry, answeredKey }, delivery.state, result, {
      output: delivered && delivery.outputField ? task.fields[delivery.outputField] : null,
      delivered,
      shown: delivered && delivery.state === 'done' ? { progress: 100, stage: endStageOf(Boolean(delivery.review)) } : entry.shown,
    });
  }

  /**
   * @param {JournalEntry} entry an active task without a row on the task tab
   * @param {TrackerTask} task its only row on the history tab
   * @param {object} result
   * @returns {Promise<boolean>} false when the row does not end the task
   */
  async function close(entry, task, result) {
    let { delivery, ...open } = entry;
    let status = task.status.toLowerCase();
    let kind = statusEvents.cancel.includes(status) ? 'cancellation' : statusEvents.done.includes(status) ? 'completion' : null;
    if (delivery) {
      let ownStatus = String(patches[delivery.state][fields.status] ?? '').toLowerCase();
      if (!kind || status === ownStatus || (kind === 'completion' && delivery.state === 'done')) {
        await closeDelivery(entry, task, result);
        return true;
      }
    } else if (!kind || (entry.state === 'running' && !dispatcher.applyEvent)) return false;
    journal.put({
      ...await applyOwnerStatus(open, task, kind, result),
      state: kind === 'cancellation' ? 'cancelled' : 'done',
    });
    return true;
  }

  /**
   * Reports an active task whose only row is on the history tab without ending it. A pause status there still pauses it.
   * @param {JournalEntry} entry
   * @param {TrackerTask} task
   * @param {object} result
   * @returns {Promise<JournalEntry>}
   */
  async function keepOpen(entry, task, result) {
    alert('history_open_task', `Task ${entry.taskId} is still open, but its only row is on the history tab with status "${task.status}". Move the row back to the task tab, or set a done or cancel status.`, entry.taskId);
    let pauses = statusEvents.pause.includes(task.status.toLowerCase()) && !entry.paused && dispatcher.applyEvent;
    if (!pauses || entry.state !== 'running') return entry;
    let paused = await applyOwnerStatus(entry, task, 'pause', result);
    journal.put(paused);
    return paused;
  }

  return {
    close,
    keepOpen,
  };
}
