import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { trackerBadge } from '../../web/panels/WorkflowBoard/workflow-board-tracker.js';
import { cardMetaChips } from '../../web/panels/WorkflowBoard/workflow-card-presentation.js';

const watching = {
  sourceId: 'google-sheets:test',
  owner: 'worker-1',
};

describe('tracker queue on the workflow board', () => {
  it('shows no badge when no queue runs in this backend', () => {
    assert.equal(trackerBadge(null), null);
    assert.equal(trackerBadge({
      running: false,
      authRequired: null,
    }), null);
  });

  it('shows the watched source and the last poll', () => {
    let badge = trackerBadge({
      running: true,
      authRequired: null,
      watching,
      lastPoll: {
        at: Date.now(),
        error: null,
      },
      lastClaim: {
        at: Date.now(),
        taskIds: [
          'T-1',
        ],
      },
    });
    assert.equal(badge.variant, 'neutral');
    assert.match(badge.title, /google-sheets:test/);
    assert.match(badge.title, /worker-1/);
    assert.match(badge.title, /T-1/);
  });

  it('warns about a lost sign-in before a failed poll', () => {
    let lastPoll = {
      at: Date.now(),
      error: 'refused',
    };
    assert.equal(trackerBadge({
      running: true,
      authRequired: null,
      watching,
      lastPoll,
    }).variant, 'error');
    let badge = trackerBadge({
      running: true,
      authRequired: {
        message: 'Sign in again',
      },
      watching,
      lastPoll,
    });
    assert.equal(badge.variant, 'warning');
    assert.match(badge.title, /Sign in again/);
  });

  it('marks a card that runs a tracker task with its task id', () => {
    let chips = cardMetaChips({
      metadata: {
        tracker: {
          sourceId: 'google-sheets:test',
          taskId: 'T-7',
          rowKey: '12',
        },
      },
    });
    assert.equal(chips[0].label, 'T-7');
    assert.equal(cardMetaChips({}).length, 0);
  });
});
