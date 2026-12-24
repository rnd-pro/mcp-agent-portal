// What the runtime continuity rehearsal (runtime-continuity-rehearsal.js) must have proven. A rehearsal that reached
// its last step still fails when one of these does not hold.
import { isDeepStrictEqual } from 'node:util';

/**
 * Agent processes that ran the same session at the same time.
 * @param {Array<{at: number, pid: number, sessionId: string, event: string}>} entries the run log of the stub agent
 * @returns {string[]} the sessions with two owners at once
 */
export function sessionsWithTwoAgents(entries) {
  let live = new Map();
  let doubled = new Set();
  for (let entry of entries) {
    let pids = live.get(entry.sessionId) ?? new Set();
    live.set(entry.sessionId, pids);
    if (entry.event === 'start') pids.add(entry.pid);
    if (entry.event === 'end' || entry.event === 'error') pids.delete(entry.pid);
    if (pids.size > 1) doubled.add(entry.sessionId);
  }
  return [...doubled];
}

/** A resume takes a reconcile of the ended run and one start, counted from the next try after the last refused start. */
const RESUME_LIMIT_MS = 10_000;
/** A host that stays busy longer proves nothing about the resume. */
const RESUME_TOTAL_LIMIT_MS = 300_000;

/**
 * @param {any} report the rehearsal report
 * @returns {Array<{name: string, ok: boolean, seen: unknown}>}
 */
export function rehearsalChecks(report) {
  let checks = [];
  let same = (name, seen, expected) => checks.push({
    name,
    ok: isDeepStrictEqual(seen, expected),
    seen,
  });
  let { activation, drain, fence, managed, ownerOnly, paused } = report;
  let { restart, resumed } = paused;
  let allSteps = Array.from({ length: report.steps }, (_, step) => step);

  same('release B is committed', activation.phase, 'committed');
  same('the drain leaves no task unsettled', drain.unsettled, 0);
  checks.push({
    name: 'the drain parks the running agent',
    ok: drain.suspended >= 1,
    seen: drain,
  });
  same('the repeated apply starts no second activation', report.activations.filter(item => item.candidate.commit === report.manifests.b.commit && item.actor !== 'offline-rollback').length, 1);
  same('generation 1 is gone and fenced', [fence.g1Alive, fence.write.refused, fence.rowsUnchanged], [false, true, true]);
  same('every row is reported done once', report.doneWrites, {
    row1: 1,
    row2: 1,
    pausedAtIntake: 1,
    pausedRunning: 1,
    restarted: 1,
  });
  same('every step of every row ran once', report.effects, {
    total: 5 * report.steps,
    duplicates: 0,
    sessions: 5,
  });
  same('no session has two agents at once', sessionsWithTwoAgents(report.agentRuns), []);

  same('a row added in Paused is not claimed', paused.intakeClaimsWhilePaused, 0);
  for (let [name, watch] of Object.entries({
    'across the handover': paused.parkedAcrossHandover,
    'before the restart': paused.midExecute.parked,
    'after the restart': restart.parked,
    'across the managed restart': managed.parked,
  })) {
    checks.push({
      name: `the paused row stays parked ${name}`,
      ok: watch.samples > 0 && watch.violations.length === 0,
      seen: watch,
    });
  }
  checks.push({
    name: 'the backend was down past the lease of the claim',
    ok: restart.stopped === 'stopped' && restart.leaseEndedMs > 0,
    seen: [restart.stopped, restart.leaseEndedMs],
  });
  same('the restart keeps the pause, the claim, the checkpoint and the session', restart.after, restart.before);
  same('the card holds no work lease while it is paused', restart.after.cardLease, null);
  same('the paused row resumes its session after New', resumed.resumedSession, true);
  checks.push({
    name: 'the paused row resumes in time after New or after its last refused start',
    ok: resumed.resumedSession && resumed.afterNewMs <= RESUME_TOTAL_LIMIT_MS
      && resumed.afterNewMs <= (resumed.refusedStarts.at(-1)?.nextTryMs ?? 0) + RESUME_LIMIT_MS,
    seen: [resumed.afterNewMs, resumed.refusedStarts],
  });
  same('the resumed session runs each step once', resumed.steps, allSteps);
  same('the paused row keeps one claim', resumed.claimTokens.length, 1);

  same('a restart nobody carries out is cancelled by the same backend', [managed.cancelled.phase, managed.keptBackend], ['cancelled', true]);
  same('the managed restart is completed by the next generation', [managed.done.phase, managed.generations[1]], ['done', managed.generations[0] + 1]);
  same('the managed restart parks the working agent and leaves none unsettled', [managed.done.drain.suspended, managed.done.drain.unsettled], [1, 0]);
  same('a second request during the restart is refused', managed.repeated, { status: 409, reason: 'restart_in_progress' });
  same('only the supervisor starts the backend, once', [managed.starts, managed.supervisor.carriedOut, managed.supervisor.ended, managed.supervisor.error ?? null], [1, [managed.done.id], [], null]);
  same('the working row goes on in its session, each step once', managed.steps, allSteps);
  same('the working row keeps one claim', managed.claimTokens.length, 1);
  same('the managed restart keeps the paused row as it was', managed.after, managed.before);

  same('a card edit and unbound applies start nothing', [ownerOnly.cardEdited, ownerOnly.afterCardEdit, ownerOnly.otherSnapshot.ok, ownerOnly.olderRevision.ok, ownerOnly.afterRefusals], [true, ownerOnly.activationsBefore, false, false, ownerOnly.activationsBefore]);
  same('broken release C is rolled back', report.rollback.phase, 'rolled_back');
  same('the previous release runs alone after the rollback', [report.rollback.history.at(-1).detail?.candidateStop, report.rollbackBackends.running], ['stopped', [report.rollbackBackends.serving]]);
  same('the offline rollback is committed', report.offlineRollback.phase, 'committed');
  same('release A runs at the end', report.finalIdentity?.commit, report.manifests.a.commit);
  same('a backend without a supervisor restarts twice, also without a commit identity', report.terminalRestarts, [
    {
      phase: 'done',
      reason: null,
      generations: 1,
      commit: null,
      running: 1,
    },
    {
      phase: 'done',
      reason: null,
      generations: 1,
      commit: null,
      running: 1,
    },
  ]);
  return checks;
}
