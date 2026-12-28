import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  deriveWorkflowWaiting,
  WORKFLOW_WAITING_REASONS,
  WORKFLOW_WAITING_SCHEMA,
  normalizeWorkflowReturnEvent,
} from '../../src/iso/workflow-board.js';

// F2: one derived record folds the five overlapping "is this card waiting" signals (dependency
// block, human escalation, machine backoff, queued return, run-error recovery flags) into a single
// {reason, since, dueAt, owner, wakeOn, wake}. These pin the reason each axis maps to and the
// precedence.

const HOUR = 3_600_000;

function card(overrides = {}) {
  return { columnId: 'in-progress', lifecycle: 'idle', recoveryFlags: [], metadata: {}, ...overrides };
}

describe('deriveWorkflowWaiting (F2 unified waiting record)', () => {
  it('returns null for a running, fresh, or terminal-settled card', () => {
    assert.equal(deriveWorkflowWaiting(card(), { hasActiveRun: true }), null, 'running card is not waiting');
    assert.equal(deriveWorkflowWaiting(card(), { isTerminal: true }), null, 'terminal card is not waiting');
    assert.equal(deriveWorkflowWaiting(card()), null, 'a fresh idle card with no signal is not waiting');
  });

  it('keeps child work visible while its parent awaits audit, preserving real interruptions', () => {
    let parent = card({ recoveryFlags: ['needs_audit'] });
    let childWait = { at: 1, titles: ['Browser verification'] };
    assert.equal(deriveWorkflowWaiting(parent, { childWait }).cause, 'child_cards');
    assert.equal(deriveWorkflowWaiting(parent).reason, 'run_error');
    parent.recoveryFlags.push('needs_resume');
    assert.equal(deriveWorkflowWaiting(parent, { childWait }).reason, 'run_error');
  });

  it('maps a live needs_human episode to reason=human, owner=human', () => {
    let w = deriveWorkflowWaiting(card({
      metadata: { escalation: { kind: 'needs_human', lastAt: 100, firstAt: 90 } },
    }));
    assert.equal(w.schema, WORKFLOW_WAITING_SCHEMA);
    assert.equal(w.reason, 'human');
    assert.equal(w.owner, 'human');
    assert.equal(w.wakeOn, 'human_reply');
    assert.equal(w.since, 100);
    assert.equal(w.dueAt, null, 'a human wait has no machine due date');
  });

  it('maps any live escalation on a card resting in the human lane to reason=human', () => {
    let w = deriveWorkflowWaiting(
      card({ columnId: 'needs-decision', metadata: { escalation: { kind: 'needs_decision', lastAt: 5 } } }),
      { inHumanLane: true },
    );
    assert.equal(w.reason, 'human');
  });

  it('maps a dependency-blocked card to reason=dependency with a dueAt horizon', () => {
    let w = deriveWorkflowWaiting(
      card({ lifecycle: 'blocked', metadata: { dependencyBlock: { blockedAt: 1000 } } }),
      { maxBlockedAgeMs: 24 * HOUR },
    );
    assert.equal(w.reason, 'dependency');
    assert.equal(w.owner, 'upstream');
    assert.equal(w.wakeOn, 'upstream_release');
    assert.equal(w.since, 1000);
    assert.equal(w.dueAt, 1000 + 24 * HOUR, 'dueAt is the max-blocked-age escalation horizon');
  });

  it('maps a live escalation with a future retry window to reason=backoff with dueAt=nextAttemptAt', () => {
    let w = deriveWorkflowWaiting(
      card({ metadata: { escalation: { kind: 'needs_decision', lastAt: 200, nextAttemptAt: 5000 } } }),
      { now: 1000 },
    );
    assert.equal(w.reason, 'backoff');
    assert.equal(w.owner, 'daemon');
    assert.equal(w.wakeOn, 'timer');
    assert.equal(w.dueAt, 5000);
  });

  it('reports backoff with dueAt=null once the retry window has already elapsed', () => {
    let w = deriveWorkflowWaiting(
      card({ metadata: { escalation: { kind: 'rework', lastAt: 200, nextAttemptAt: 300 } } }),
      { now: 9999 },
    );
    assert.equal(w.reason, 'backoff');
    assert.equal(w.dueAt, null, 'an elapsed window is due now, not in the future');
  });

  it('maps an unconsumed wake-driving return to reason=return, owner=orchestrator', () => {
    let event = normalizeWorkflowReturnEvent({ kind: 'discovered', correlationId: 'c1', detail: 'a finding' }, { now: 42 });
    let w = deriveWorkflowWaiting(card({ metadata: { returns: [event] } }));
    assert.equal(w.reason, 'return');
    assert.equal(w.owner, 'orchestrator');
    assert.equal(w.wakeOn, 'return');
    assert.equal(w.since, 42);
    assert.equal(w.wake.actionableReturn, true);
  });

  it('keeps wake carve-outs on the derived record even when the primary wait is human', () => {
    let hardInterrupt = normalizeWorkflowReturnEvent(
      { kind: 'blocked', correlationId: 'c1', detail: 'child is blocked' },
      { now: 42 },
    );
    let humanReply = {
      ...normalizeWorkflowReturnEvent(
        { kind: 'discovered', correlationId: 'c2', detail: 'human added context' },
        { now: 43 },
      ),
      eventId: 'reply-c2',
    };
    let w = deriveWorkflowWaiting(card({
      metadata: {
        escalation: { kind: 'needs_human', lastAt: 10 },
        returns: [hardInterrupt, humanReply],
      },
    }));
    assert.equal(w.reason, 'human');
    assert.equal(w.wake.actionableReturn, true);
    assert.equal(w.wake.hardInterrupt, true);
    assert.equal(w.wake.humanReply, true);
  });

  it('ignores a consumed return (no longer waiting on that axis)', () => {
    let event = normalizeWorkflowReturnEvent({ kind: 'discovered', correlationId: 'c1' }, { now: 42 });
    let w = deriveWorkflowWaiting(card({ metadata: { returns: [{ ...event, consumedAt: 99 }] } }));
    assert.equal(w, null, 'a consumed return does not keep the card waiting');
  });

  it('maps recovery flags alone to reason=run_error', () => {
    let w = deriveWorkflowWaiting(card({ recoveryFlags: ['needs_resume'] }));
    assert.equal(w.reason, 'run_error');
    assert.equal(w.owner, 'daemon');
    assert.equal(w.wakeOn, 'reconcile');
  });

  it('holds an audited card on its blockers instead of reporting a run error', () => {
    let audited = card({ recoveryFlags: ['blocked', 'needs_resume'], blockers: ['Owner decision pending'] });
    let w = deriveWorkflowWaiting(audited, { now: 10, auditPassed: true });
    assert.equal(w.reason, 'hold');
    assert.equal(w.owner, 'owner');
    assert.deepEqual(w.blockers, ['Owner decision pending']);
    assert.equal(deriveWorkflowWaiting(audited, { now: 10 }).reason, 'run_error', 'without a passed audit the flags are still a run error');
  });

  it('keeps a live recovery or an expired lease a run error even after a passed audit', () => {
    let recovering = deriveWorkflowWaiting(card({ recoveryFlags: ['recovering'], blockers: ['x'] }), { now: 10, auditPassed: true });
    assert.equal(recovering.reason, 'run_error');
    let expired = deriveWorkflowWaiting(card({ recoveryFlags: ['needs_resume'] }), { now: 10, auditPassed: true, leaseExpired: true });
    assert.equal(expired.reason, 'run_error');
  });

  it('precedence: a person\'s turn outranks a machine backoff on the same card', () => {
    let w = deriveWorkflowWaiting(card({
      metadata: { escalation: { kind: 'needs_human', lastAt: 10, nextAttemptAt: 5000 } },
    }), { now: 1 });
    assert.equal(w.reason, 'human', 'needs_human with a retry window is still the human\'s turn');
  });

  it('every emitted reason is in the closed vocabulary', () => {
    let samples = [
      card({ metadata: { escalation: { kind: 'needs_human' } } }),
      card({ lifecycle: 'blocked', metadata: { dependencyBlock: { blockedAt: 1 } } }),
      card({ metadata: { escalation: { kind: 'needs_decision', nextAttemptAt: 9 } } }),
      card({ recoveryFlags: ['needs_audit'] }),
    ];
    for (let sample of samples) {
      let w = deriveWorkflowWaiting(sample, { now: 0 });
      assert.ok(WORKFLOW_WAITING_REASONS.includes(w.reason), `reason ${w.reason} is known`);
    }
  });

  it('reports a paused run as waiting for a resume by the owner, not as a run error', () => {
    let paused = card({
      lifecycle: 'running',
      recoveryFlags: ['blocked'],
      runs: [
        { status: 'paused', updatedAt: 5, suspension: { requestedAt: 4, reachedAt: 5 } },
      ],
    });
    let w = deriveWorkflowWaiting(paused, { now: 10 });
    assert.equal(w.reason, 'paused');
    assert.equal(w.owner, 'owner');
    assert.equal(w.waitClass, 'owner');
    assert.equal(w.since, 4);
    assert.equal(deriveWorkflowWaiting(card({ recoveryFlags: ['blocked'] }), { now: 10 }).reason, 'run_error');
  });

  it('keeps a pending or running independent audit with the reviewer', () => {
    for (let status of ['pending', 'running']) {
      let w = deriveWorkflowWaiting(card({ metadata: { independentAudit: { status, requestedAt: 3 } } }), { now: 10 });
      assert.equal(w.reason, 'audit_hold', `${status} audit holds the card`);
      assert.equal(w.owner, 'reviewer', `${status} audit waits for its reviewer`);
      assert.equal(w.wakeOn, 'review');
      assert.equal(w.since, 3);
    }
  });

  it('hands a stale, changes-requested or failed independent audit to the orchestrator, not the reviewer', () => {
    for (let status of ['stale', 'changes_requested', 'failed']) {
      let w = deriveWorkflowWaiting(card({ metadata: { independentAudit: { status, requestedAt: 3 } } }), { now: 10 });
      assert.equal(w.reason, 'audit_hold', `${status} audit still holds the card`);
      assert.equal(w.owner, 'orchestrator', `${status} audit waits for the orchestrator to request a new audit`);
      assert.equal(w.wakeOn, 'return');
      assert.equal(w.waitClass, 'approval');
    }
    assert.equal(deriveWorkflowWaiting(card({ metadata: { independentAudit: { status: 'approved', requestedAt: 3 } } }), { now: 10 }), null, 'an approved audit does not hold');
  });
});
