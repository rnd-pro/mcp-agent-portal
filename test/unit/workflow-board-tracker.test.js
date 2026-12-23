import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { trackerBadge, trackerControlState } from '../../web/panels/WorkflowBoard/workflow-board-tracker.js';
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

  it('names a row that got a write meant for another one', () => {
    let badge = trackerBadge({
      running: true,
      displacedWrites: [
        {
          at: Date.now(),
          taskId: 'T-1',
          rowKey: '42',
          columns: [
            'Status',
            'Output',
          ],
        },
      ],
    });
    assert.match(badge.title, /T-1.*42 \(Status, Output\)/);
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

  it('shows an owner pause as a warning and keeps a sign-in or failed poll ahead of it', () => {
    let since = Date.now();
    let paused = trackerBadge({
      running: true,
      authRequired: null,
      watching,
      lastPoll: {
        at: since,
        error: null,
      },
      ownerPause: {
        since,
      },
    });
    assert.equal(paused.variant, 'warning');
    assert.match(paused.label, /paused/i);
    assert.match(paused.title, /paused since/i);

    let failedWhilePaused = trackerBadge({
      running: true,
      authRequired: null,
      watching,
      lastPoll: {
        at: since,
        error: 'refused',
      },
      ownerPause: {
        since,
      },
    });
    assert.equal(failedWhilePaused.variant, 'error');
    assert.match(failedWhilePaused.title, /paused since/i);

    let signInWhilePaused = trackerBadge({
      running: true,
      authRequired: {
        message: 'Sign in again',
      },
      watching,
      ownerPause: {
        since,
      },
    });
    assert.equal(signInWhilePaused.variant, 'warning');
    assert.match(signInWhilePaused.title, /paused since/i);
    assert.match(signInWhilePaused.title, /Sign in again/);
  });

  it('offers resume while paused and pause while running, and no control without a queue', () => {
    assert.equal(trackerControlState(null), null);
    assert.equal(trackerControlState({
      running: false,
    }), null);
    assert.equal(trackerControlState({
      running: true,
      ownerPause: null,
    }).endpoint, '/api/tracker-queue/pause');
    let resume = trackerControlState({
      running: true,
      ownerPause: {
        since: Date.now(),
      },
    });
    assert.equal(resume.endpoint, '/api/tracker-queue/resume');
    assert.equal(resume.icon, 'play_arrow');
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
