// The tasks this installation runs: their events, reports and results at each poll.
import { claimedRow } from './tracker-claim.js';
import { inputSnapshot, isDecision, withShownQuestion } from './input-revision.js';
import { RETRY_CODES } from './tracker-checked-writes.js';
import { rowReceipt } from './tracker-continuity.js';
import { runReport, skip } from './tracker-reports.js';
import { findTask } from './tracker-rows.js';

/**
 * @param {Record<string, any>} context the queue's parts (tracker-queue.js)
 */
export function createRunningTasks(context) {
  let {
    dispatcher, fields, guardFields, inputFields, owner, journal, history, archivedTasks, alert, now, startsHeld,
    assignedHere, takenHere, asksToRun, applyTaskEvents, revisionVerified, yieldToClaimHolder,
    writeRow, claimStartPatch, release, finish, recoverDelivery, renewClaim, reportPause, reportProgress, advanceHandoff,
  } = context;

  async function dispatch(entry, task, result) {
    if (startsHeld()) {
      skip(result, task, 'paused');
      return;
    }
    let sessionId;
    try {
      ({ sessionId } = await dispatcher.start({
        ...task,
        claimedStatus: entry.claimedStatus ?? task.status,
        revision: entry.revision ?? 1,
        fingerprint: entry.fingerprint ?? null,
        ...('ownerStage' in entry ? { ownerStage: entry.ownerStage } : {}),
        cardId: entry.sessionId ?? null,
        asksToRun: asksToRun(entry.claimedStatus ?? task.status),
      }));
    } catch (error) {
      if (error.code === 'generation_fenced') throw error;
      if (error.code === 'TRACKER_GROUP_REQUIRED') {
        await release(entry, task, 'released', error.message, true);
        skip(result, task, 'group_unavailable');
        return;
      }
      await finish(entry, task, 'failed', `dispatch_failed: ${error.message}`, result);
      return;
    }
    let running = {
      ...entry,
      rowKey: task.rowKey,
      state: 'running',
      sessionId,
      updatedAt: now(),
    };
    delete running.startGuard;
    if (fields.session && task.sessionId !== sessionId) {
      try {
        await writeRow(task, { [fields.session]: sessionId }, { repeat: true });
      } catch (error) {
        if (!RETRY_CODES.has(error.code)) throw error;
        journal.put(running);
        skip(result, task, error.code);
        return;
      }
    }
    journal.put(running);
    result.claimed.push({ taskId: entry.taskId, rowKey: task.rowKey, sessionId });
  }

  // The wait for an open turn is measured from the first poll that saw it, without the time the owner paused the task.
  function withOpenTurn(entry, isOpen) {
    let turnSince = isOpen ? entry.turnSince ?? now() : undefined;
    if (turnSince === entry.turnSince) return entry;
    let updated = {
      ...entry,
      turnSince,
    };
    journal.put(updated);
    return updated;
  }

  async function reconcileActive({ tasks, archive, problem }, result) {
    let notOccupying = new Set();
    let reserved = 0;
    async function reconcile(active, task) {
      if (!task && !archive) {
        // The row may be on the history tab with a status that ends the task.
        alert(problem.reason, problem.message);
        return;
      }
      let archived = archive?.tasks.filter(item => item.taskId === active.taskId) ?? [];
      if (!task && archived.length === 1) {
        if (await archivedTasks.close(active, archived[0], result)) return;
        active = await archivedTasks.keepOpen(active, archived[0], result);
      }
      if (archived.length > (task ? 0 : 1)) history.reportRunning(active.taskId);
      if (active.delivery) {
        let unique = tasks.filter(item => item.taskId === active.taskId).length === 1;
        let recovery = unique && task && assignedHere(task)
          ? await recoverDelivery(active, task, result) : 'hold';
        if (recovery === 'done') return;
        if (recovery === 'hold') {
          notOccupying.add(active.taskId);
          if (task) skip(result, task, 'delivery_unconfirmed');
          let message = `Check task ${active.taskId} before retrying its unconfirmed result.`;
          alert('delivery_unconfirmed', message, active.taskId);
          return;
        }
        active = journal.get(active.taskId);
      }
      if (task?.claim && (task.claim.token !== active.token || task.claim.owner !== owner)) {
        alert('claim_conflict', `Task ${active.taskId} has a different claim.`, active.taskId);
        await yieldToClaimHolder(active, task);
        return;
      }
      if (active.state === 'claimed') {
        if (!task) {
          alert('row_missing', `Restore the row for task ${active.taskId} before dispatch.`, active.taskId);
          notOccupying.add(active.taskId);
          return;
        }
        let changed = active.fingerprint
          && inputSnapshot(task.fields, inputFields).fingerprint !== active.fingerprint;
        let retryStart = task.status !== active.lastStatus && takenHere(task)
          && task.status === active.claimedStatus && active.startGuard
          && active.startGuard === rowReceipt(task, fields, guardFields);
        if (!task.claim || !assignedHere(task) || changed
            || (task.status !== active.lastStatus && !retryStart)) {
          await release(active, task, 'released', 'Task changed before dispatch');
          return;
        }
        if (startsHeld()) {
          skip(result, task, 'paused');
          return;
        }
        if (retryStart) await writeRow(task, claimStartPatch(task, active.shown));
        await dispatch(active, task, result);
        return;
      }
      if (task && !task.claim && assignedHere(task)) {
        let sameSession = !fields.session || task.sessionId === active.sessionId;
        if (sameSession && !task.fields[fields.claim] && task.status === active.lastStatus) {
          await renewClaim(active, task);
        } else {
          skip(result, task, 'claim_conflict');
          alert('claim_conflict', `Task ${active.taskId} no longer holds this claim.`, active.taskId);
        }
        return;
      }
      let entry = await applyTaskEvents(active, task, result);
      if (entry.state !== 'running') return;
      if (entry.handoff && task) {
        // It came back with a new project that is still being edited.
        if (assignedHere(task)) {
          await renewClaim(entry, task);
          return;
        }
        let handoff = await advanceHandoff(entry, task);
        if (handoff.conflict) await yieldToClaimHolder(handoff.entry, task);
        else if (!handoff.occupies) notOccupying.add(entry.taskId);
        return;
      }
      // A task the owner paused keeps its claim and the pause acknowledgement until it resumes.
      if (entry.paused) {
        let shown = await reportPause(withOpenTurn(entry, false), task);
        if (await renewClaim(shown, task) === 'conflict') await yieldToClaimHolder(shown, task);
        else notOccupying.add(entry.taskId);
        return;
      }
      let report = runReport(await dispatcher.status(entry.sessionId ?? '', task, {
        settling: Boolean(entry.pending),
        asked: isDecision(entry),
        turnWaitedMs: entry.turnSince ? now() - entry.turnSince : 0,
      }));
      if (['done', 'failed'].includes(report.state) && !revisionVerified(entry, task, report)) {
        let reason = entry.pending ? 'edit pending' : `current revision ${entry.revision ?? 1}`;
        let detail = `Task ${entry.taskId} held revision ${report.revision ?? '?'} (${reason}).`;
        alert('stale_result', detail, entry.taskId);
        report = { state: 'running' };
      }
      if (report.state === 'running' || report.state === 'waiting') {
        let progressed = await reportProgress(withOpenTurn(entry, Boolean(report.openTurn)), task, report);
        if (await renewClaim(progressed, task) === 'conflict') await yieldToClaimHolder(progressed, task);
        else if (report.state === 'waiting') notOccupying.add(entry.taskId);
        return;
      }
      let reason = report.state === 'unknown' ? 'session_missing' : undefined;
      if (reason) reserved++;
      await finish(entry, task, report.state === 'done' ? 'done' : 'failed', reason, result, report);
    }
    // A task whose event was refused keeps its claim until the event is applied.
    async function reconcileOne(active, task) {
      try {
        await reconcile(active, task);
      } catch (error) {
        if (error.code !== 'event_failed') throw error;
        if (!task) return;
        skip(result, task, error.code);
        if (task.claim?.token === active.token) await renewClaim(active, task);
      }
    }
    for (let active of journal.active()) {
      let task = claimedRow(tasks, active) ?? findTask(tasks, active.taskId, active.rowKey);
      active = withShownQuestion(active, task, fields.notification);
      if (journal.openWrite(active.taskId)) {
        if (task) skip(result, task, 'write_unconfirmed');
        continue;
      }
      try {
        await reconcileOne(active, task);
      } catch (error) {
        if (!RETRY_CODES.has(error.code) || !task) throw error;
        skip(result, task, error.code);
      }
    }
    return { notOccupying, reserved };
  }

  return {
    dispatch,
    reconcileActive,
  };
}
