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
  let { activation, drain, fence, ownerOnly, paused } = report;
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
  });
  same('every step of every row ran once', report.effects, {
    total: 4 * report.steps,
    duplicates: 0,
    sessions: 4,
  });
  same('no session has two agents at once', sessionsWithTwoAgents(report.agentRuns), []);

  same('a row added in Paused is not claimed', paused.intakeClaimsWhilePaused, 0);
  for (let [name, watch] of Object.entries({
    'across the handover': paused.parkedAcrossHandover,
    'before the restart': paused.midExecute.parked,
    'after the restart': restart.parked,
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
  same('the resumed session runs each step once', resumed.steps, allSteps);
  same('the paused row keeps one claim', resumed.claimTokens.length, 1);

  same('a card edit and unbound applies start nothing', [ownerOnly.cardEdited, ownerOnly.afterCardEdit, ownerOnly.otherSnapshot.ok, ownerOnly.olderRevision.ok, ownerOnly.afterRefusals], [true, ownerOnly.activationsBefore, false, false, ownerOnly.activationsBefore]);
  same('broken release C is rolled back', report.rollback.phase, 'rolled_back');
  same('the offline rollback is committed', report.offlineRollback.phase, 'committed');
  same('release A runs at the end', report.finalIdentity?.commit, report.manifests.a.commit);
  return checks;
}
