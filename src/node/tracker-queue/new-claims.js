// The ready tasks a poll takes: claim, start patch and dispatch.
import { canonicalTasks } from './canonical-rows.js';
import { isFinished } from './continuation.js';
import { FINGERPRINT_VERSION, inputSnapshot } from './input-revision.js';
import { ownerStageOf } from './owner-stage.js';
import { RETRY_CODES } from './tracker-checked-writes.js';
import { adoptClaimIntent, rowReceipt } from './tracker-continuity.js';
import { skip } from './tracker-reports.js';
import { findTask } from './tracker-rows.js';

/** @typedef {import('./queue-journal.js').JournalEntry} JournalEntry */

/**
 * @param {Record<string, any>} context the queue's parts (tracker-queue.js)
 */
export function createNewClaims(context) {
  let {
    source, fields, writtenFields, guardFields, inputFields, owner, journal, history, alert, now, sleep, settleMs,
    concurrency, readBudget, claimsHeld, startsHeld, skipStatuses, readTasks, writeClaim, dispatch, conditional,
    assignedHere, takenHere, reopens, noteStatusLeft, continuationOf, journalIntent, confirmIntent, withdrawUnproven, restoreIntent,
    writeRow, withWrittenStatus, claimedShown, claimStartPatch, release,
  } = context;

  // The claim a finished or released task left on its row is this queue's own and holds nobody.
  function claimIsLive(task, entry) {
    let left = task.claim?.owner === owner && task.claim.token === entry?.token;
    return Boolean(task.claim && !left && task.claim.expiresAt > now());
  }

  // A finished task needs its owner's request on top of an eligible status.
  function mayStart(task, entry) {
    return assignedHere(task) && takenHere(task) && (!isFinished(entry) || reopens(task, entry));
  }

  async function claimNew({ tasks, archive, problem }, result, { notOccupying, reserved }) {
    let running = journal.active().filter(entry => !notOccupying.has(entry.taskId)).length + reserved;
    let limit = concurrency;
    await withdrawUnproven(tasks);
    for (let task of canonicalTasks({ tasks, assignedHere, journal, skipStatuses, result })) {
      noteStatusLeft(task, journal.get(task.taskId));
      let archived = archive?.holderOf(task);
      if (archived) {
        result.skipped.push({
          taskId: task.taskId,
          rowKey: task.rowKey,
          reason: 'duplicate',
          duplicateOf: `history:${archived.rowKey}`,
        });
        let runs = journal.active().some(entry => entry.taskId === task.taskId);
        if (takenHere(task) && !runs) history.reportConflict(task, archived);
        continue;
      }
      if (!takenHere(task)) continue;
      // A task released by a reassignment is claimed afresh when it comes back (a new ownership check).
      let entry = journal.get(task.taskId);
      if (entry?.state === 'released' && entry.waitingForGroup && task.status === entry.waitingForGroup) continue;
      let intent = entry?.state === 'claiming' ? entry : null;
      if (intent) entry = intent.previous?.entry ?? undefined;
      if (isFinished(entry)) {
        if (!intent && !reopens(task, entry)) {
          skip(result, task, `already_${entry.state}`);
          continue;
        }
      } else if (entry && entry.state !== 'released') continue;
      if (journal.openWrite(task.taskId)) {
        skip(result, task, 'write_unconfirmed');
        continue;
      }
      // A claim intent from before a restart: the row may already hold this installation's claim.
      let adopted = intent ? await adoptClaimIntent({ intent, readTasks, owner, conditional, settleMs, now, sleep }) : null;
      if (intent && !adopted && !conditional && !intent.writtenAt) {
        skip(result, task, 'claim_uncertain');
        continue;
      }
      if (intent && !adopted) restoreIntent(intent);
      if (claimsHeld() && !adopted) {
        skip(result, task, 'paused');
        continue;
      }
      if (problem && !adopted) {
        skip(result, task, problem.reason);
        alert(problem.reason, problem.message);
        continue;
      }
      if (!task.title) {
        skip(result, task, 'no_title');
        continue;
      }
      if (claimIsLive(task, entry) && !adopted) {
        skip(result, task, 'claimed');
        continue;
      }
      let fresh = adopted;
      let pending = intent;
      if (!adopted) {
        // A newly dispatched row may not have reserved an agent slot yet. Bound this poll by the
        // initial headroom and tighten it before each claim if the host got busier or the budget fell.
        if (running < limit) {
          let budget = readBudget();
          limit = Math.min(limit, budget.limit, running + budget.available);
        }
        if (running >= limit) {
          skip(result, task, 'at_capacity');
          continue;
        }
        let { observedAt, tasks: freshTasks } = await readTasks();
        fresh = findTask(freshTasks, task.taskId, task.rowKey);
        if (!fresh || !mayStart(fresh, entry)) continue;
        if (claimIsLive(fresh, entry)) {
          skip(result, fresh, 'claimed');
          continue;
        }
        let missing = source.fixedFields ? writtenFields.filter(name => !(name in fresh.fields)) : [];
        if (missing.length) {
          skip(result, fresh, 'missing_fields');
          alert('missing_fields', `The task source has no ${missing.join(', ')} field; nothing is claimed until it does.`);
          continue;
        }
        if (claimsHeld()) {
          skip(result, fresh, 'paused');
          continue;
        }
        // The claim intent is journaled before the write: a restart in the settle window finds its own claim.
        pending = journalIntent(fresh, entry);
        let written = await writeClaim(fresh, observedAt, pending.token, () => confirmIntent(pending));
        if (written.outcome !== 'won') {
          restoreIntent(pending);
          skip(result, fresh, `claim_${written.outcome}`);
          if (written.outcome === 'uncertain') {
            alert('claim_uncertain', `Claim write for task ${fresh.taskId} was too slow to trust; withdrawn.`, fresh.taskId);
          }
          continue;
        }
        fresh = written.task;
      }
      if (!mayStart(fresh, entry) || !fresh.title) {
        await writeRow(fresh, { [fields.claim]: '' }, { repeat: true });
        restoreIntent(pending);
        skip(result, fresh, 'row_changed');
        continue;
      }
      let claim = fresh.claim;
      // The claim takes the task at the input revision the row states now.
      let snapshot = inputSnapshot(fresh.fields, inputFields);
      let { question, continued, sessionId, revision } = continuationOf(fresh, entry, snapshot.fingerprint);
      let shown = claimedShown(continued);
      let startPatch = claimStartPatch(fresh, shown);
      /** @type {JournalEntry} */
      let claimed = withWrittenStatus({
        ...ownerStageOf({
          task: fresh,
          field: fields.stage,
          entry,
          started: continued,
          foreignClaim: Boolean(task.claim && ![claim.token, entry?.token].includes(task.claim.token)),
        }),
        ...(entry ? { handled: entry.handled, statusEvents: entry.statusEvents, answeredKey: entry.answeredKey } : {}),
        ...(entry?.state === 'released' && entry.fingerprint === snapshot.fingerprint
          ? { answerText: entry.answerText, answerBeside: entry.answerBeside } : {}),
        // The row still shows the note of the earlier claim: the first report replaces it.
        ...(entry ? { reported: 'reclaimed' } : {}),
        ...(sessionId ? { sessionId } : {}),
        taskId: fresh.taskId,
        rowKey: fresh.rowKey,
        token: claim.token,
        state: 'claimed',
        shown,
        claimedStatus: fresh.status,
        startGuard: rowReceipt(fresh, fields, guardFields),
        lastStatus: fresh.status,
        revision,
        fingerprint: snapshot.fingerprint,
        inputValues: snapshot.values,
        inputFields: [...inputFields].sort(),
        fingerprintVersion: FINGERPRINT_VERSION,
        expiresAt: claim.expiresAt,
        updatedAt: now(),
      }, question ? {} : startPatch);
      if (question) {
        try {
          await release({ ...claimed, shown: {}, askedForCard: true }, fresh, 'released', question, true);
        } catch (error) {
          if (!RETRY_CODES.has(error.code)) throw error;
          skip(result, fresh, error.code);
          continue;
        }
        skip(result, fresh, 'card_unrecognised');
        alert('task_needs_decision', `Task ${fresh.taskId} needs a decision: ${question}`, fresh.taskId);
        continue;
      }
      journal.put(claimed);
      if (startsHeld()) {
        skip(result, fresh, 'paused');
        continue;
      }
      if (Object.keys(startPatch).length) {
        try {
          await writeRow(fresh, startPatch);
        } catch (error) {
          if (!RETRY_CODES.has(error.code)) throw error;
          // An unconfirmed start is dispatched by the next poll, once the row shows it.
          if (error.code === 'row_changed') journal.put(pending);
          skip(result, fresh, error.code);
          continue;
        }
      }
      try {
        await dispatch(claimed, fresh, result);
      } catch (error) {
        if (!RETRY_CODES.has(error.code)) throw error;
        skip(result, fresh, error.code);
      }
      if (journal.get(fresh.taskId)?.state === 'running') running += 1;
    }
  }

  return claimNew;
}
