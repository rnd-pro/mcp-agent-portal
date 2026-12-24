import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { decideCleanup, REFUSAL_REASONS } from '../../src/node/workspace-lifecycle/protection.js';

function makeCandidate(overrides = {}) {
  return {
    kind: 'preview',
    registered: true,
    managed: true,
    symlinkEscape: false,
    isOriginal: false,
    sharedCache: false,
    pinned: false,
    leaseActive: false,
    processActive: false,
    ownerId: 'install-a',
    expectedOwnerId: 'install-a',
    cardStatus: 'done',
    reproducibleReadyForReview: false,
    durableOutcomeVerified: true,
    dirty: false,
    uniqueUnmergedCommits: 0,
    ...overrides,
  };
}

describe('workspace lifecycle protection rules', () => {
  it('quarantines an owned, finished, clean candidate', () => {
    assert.deepEqual(decideCleanup(makeCandidate()), { decision: 'quarantine', reason: null });
    assert.deepEqual(decideCleanup(makeCandidate({ kind: 'artifact' })), {
      decision: 'keep',
      reason: REFUSAL_REASONS.KIND_NOT_QUARANTINABLE,
    });
  });

  it('refuses each protected condition with its reason', () => {
    let cases = [
      [{ registered: false }, REFUSAL_REASONS.UNREGISTERED],
      [{ managed: false }, REFUSAL_REASONS.OUTSIDE_MANAGED_LAYOUT],
      [{ symlinkEscape: true }, REFUSAL_REASONS.SYMLINK_ESCAPE],
      [{ isOriginal: true }, REFUSAL_REASONS.ORIGINAL_CHECKOUT],
      [{ sharedCache: true }, REFUSAL_REASONS.SHARED_CACHE],
      [{ pinned: true }, REFUSAL_REASONS.PINNED],
      [{ leaseActive: true }, REFUSAL_REASONS.ACTIVE_LEASE],
      [{ processActive: true }, REFUSAL_REASONS.ACTIVE_PROCESS],
      [{ ownerId: null }, REFUSAL_REASONS.OWNERSHIP_UNCLEAR],
      [{ ownerId: 'install-b' }, REFUSAL_REASONS.OWNERSHIP_UNCLEAR],
      [{ cardStatus: 'in_progress' }, REFUSAL_REASONS.STATUS_NOT_DONE],
      [{ cardStatus: 'paused' }, REFUSAL_REASONS.STATUS_NOT_DONE],
      [{ cardStatus: 'waiting_for_user' }, REFUSAL_REASONS.STATUS_NOT_DONE],
      [{ cardStatus: null }, REFUSAL_REASONS.STATUS_NOT_DONE],
      [{ cardStatus: 'ready_for_review', reproducibleReadyForReview: true }, REFUSAL_REASONS.STATUS_NOT_DONE],
      [{ durableOutcomeVerified: false }, REFUSAL_REASONS.DURABLE_OUTCOME_UNVERIFIED],
      [{ dirty: true }, REFUSAL_REASONS.UNPUBLISHED_WORK],
      [{ uniqueUnmergedCommits: 2 }, REFUSAL_REASONS.UNPUBLISHED_WORK],
      [{ contentUnknown: true }, REFUSAL_REASONS.CONTENT_UNKNOWN],
    ];

    for (let [overrides, reason] of cases) {
      assert.deepEqual(
        decideCleanup(makeCandidate(overrides)),
        { decision: 'keep', reason },
        `expected refusal ${reason} for ${JSON.stringify(overrides)}`,
      );
    }
  });

  it('reports the cheapest refusal first when several conditions hold', () => {
    let verdict = decideCleanup(makeCandidate({ registered: false, pinned: true, dirty: true }));

    assert.deepEqual(verdict, { decision: 'keep', reason: REFUSAL_REASONS.UNREGISTERED });
  });

  it('keeps a reproducible Ready for Review preview even when its card is otherwise done', () => {
    let verdict = decideCleanup(makeCandidate({ cardStatus: 'done', reproducibleReadyForReview: true }));

    assert.deepEqual(verdict, { decision: 'keep', reason: REFUSAL_REASONS.REPRODUCIBLE_READY_FOR_REVIEW });
  });

  it('refuses git worktrees, which need admin-record handling outside this MVP', () => {
    let verdict = decideCleanup(makeCandidate({ kind: 'worktree' }));

    assert.deepEqual(verdict, { decision: 'keep', reason: REFUSAL_REASONS.KIND_NOT_QUARANTINABLE });
  });
});
