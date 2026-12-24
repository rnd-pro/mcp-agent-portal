import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTrackerAlert } from '../../src/node/tracker-queue/tracker-alert.js';
import { createRowCheck } from '../../src/node/tracker-queue/row-collisions.js';
import { stateDisagreement, stateRulesOf } from '../../src/node/tracker-queue/row-state.js';

const REVIEW = 'Work finished; waits for the owner\'s review.';
const FIELDS = {
  id: 'Task ID',
  title: 'Task',
  description: 'Details',
  status: 'Status',
  stage: 'Stage',
  notification: 'Notification',
};
const IDENTITY = {
  id: 'Task ID',
  number: 'Task #',
};
const ROW_STATES = {
  donePatch: {
    Status: 'Ready for Review',
  },
  claimedPatch: {
    Status: 'In progress',
  },
  statusEvents: {
    done: ['done', 'completed'],
    cancel: ['cancelled'],
  },
  notifications: {
    review: REVIEW,
  },
};
const rules = stateRulesOf({
  fields: FIELDS,
  ...ROW_STATES,
});

function row({ status, stage = '', message = '' }) {
  return {
    status,
    stage,
    message,
  };
}

describe('row state rule', () => {
  it('judges consistent rows as consistent', () => {
    assert.equal(stateDisagreement(row({
      status: 'Ready for Review',
      stage: 'Waiting for owner review',
      message: REVIEW,
    }), rules), null);
    assert.equal(stateDisagreement(row({
      status: 'Done',
      stage: 'Done',
      message: 'Done by worker-1@host: session-1',
    }), rules), null);
    assert.equal(stateDisagreement(row({
      status: 'In progress',
      stage: 'Claimed',
    }), rules), null);
  });

  it('keeps an owner-typed stage on an end-of-work row', () => {
    assert.equal(stateDisagreement(row({
      status: 'Ready for Review',
      stage: 'Ready to test',
    }), rules), null);
  });

  it('never judges paused, waiting or owner-set statuses', () => {
    for (let status of ['Paused', 'Waiting for user', 'New', 'Draft']) {
      assert.equal(stateDisagreement(row({
        status,
        stage: 'Done',
        message: 'Done by x',
      }), rules), null, status);
    }
  });

  it('recognises the configured done text and the old default, and an empty prefix matches nothing', () => {
    let custom = stateRulesOf({
      fields: FIELDS,
      ...ROW_STATES,
      notifications: {
        done: 'Closed by {owner}: {sessionId}',
        review: REVIEW,
      },
    });
    let accepted = (message) => stateDisagreement(row({
      status: 'Ready for Review',
      stage: 'Done',
      message,
    }), custom);
    assert.deepEqual(accepted('Closed by worker-1: s-1'), ['end', 'finished', 'done']);
    assert.deepEqual(accepted('Done by worker-1@host: session-1'), ['end', 'finished', 'done']);
    assert.deepEqual(accepted('Waiting for the owner'), ['end', 'finished', 'none']);
    let placeholderFirst = stateRulesOf({
      fields: FIELDS,
      ...ROW_STATES,
      notifications: {
        done: '{owner} finished',
      },
    });
    assert.deepEqual(placeholderFirst.doneMessages, ['Done by ']);
  });

  it('finds an accepted row whose stage still waits for review', () => {
    assert.deepEqual(stateDisagreement(row({
      status: 'Done',
      stage: 'Waiting for owner review',
      message: REVIEW,
    }), rules), ['done', 'review', 'review']);
  });

  it('finds an end-of-work row whose stage says Done', () => {
    assert.deepEqual(stateDisagreement(row({
      status: 'Ready for Review',
      stage: 'Done',
      message: 'Done by worker-1@host: session-1',
    }), rules), ['end', 'finished', 'done']);
  });

  it('finds a claimed row whose stage waits for review', () => {
    assert.deepEqual(stateDisagreement(row({
      status: 'In progress',
      stage: 'Waiting for owner review',
    }), rules), ['claimed', 'review', 'none']);
  });
});

describe('row state check on the queue', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-row-state-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  function checkerAt(clock, events) {
    let alert = createTrackerAlert(event => events.push(event));
    return createRowCheck({
      filePath: path.join(tmpDir, 'source.row-memory.json'),
      identity: IDENTITY,
      fields: FIELDS,
      rowStates: ROW_STATES,
      alert,
      now: () => clock.at,
    });
  }

  function listing(stage, message = REVIEW) {
    return {
      tasks: [{
        rowKey: '2',
        fields: {
          'Task ID': 'T-7',
          'Task #': '7',
          'Task': 'Rotate the logs',
          'Details': '',
          'Status': 'Done',
          'Stage': stage,
          'Notification': message,
        },
      }],
      archive: null,
    };
  }

  it('reports a disagreeing row once, after it was seen for the confirmation time, and names nothing to repair', (t) => {
    let logged = [];
    t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
    let clock = { at: 0 };
    let events = [];
    let check = checkerAt(clock, events);
    check.check(listing('Waiting for owner review'));
    assert.equal(events.filter(event => event.reason === 'row_state_disagrees').length, 0, 'not yet confirmed');
    clock.at = 31_000;
    check.check(listing('Waiting for owner review'));
    clock.at = 62_000;
    check.check(listing('Waiting for owner review'));
    let raised = events.filter(event => event.reason === 'row_state_disagrees');
    assert.equal(raised.length, 1);
    assert.match(raised[0].message, /Task T-7 on working tab row 2 .* disagree\. Nothing was changed\.$/);
    assert.equal(logged.some(line => line.includes('row_state_disagrees')), true);
  });

  it('reports an old delivered row once, also after a restart, and raises nothing for an accepted row with old text', () => {
    let clock = { at: 0 };
    let events = [];
    let oldRow = listing('Done', 'Done by worker-1@host: session-1');
    oldRow.tasks[0].fields.Status = 'Ready for Review';
    oldRow.tasks[0].fields.Stage = 'Done';
    let before = checkerAt(clock, events);
    before.check(oldRow);
    clock.at = 31_000;
    before.check(oldRow);
    assert.equal(events.filter(event => event.reason === 'row_state_disagrees').length, 1);
    clock.at = 62_000;
    checkerAt(clock, events).check(oldRow);
    clock.at = 93_000;
    checkerAt(clock, events).check(oldRow);
    assert.equal(events.filter(event => event.reason === 'row_state_disagrees').length, 1, 'not repeated after a restart');
    let accepted = [];
    checkerAt(clock, accepted).check(listing('Done', 'Commit: abc123'));
    clock.at = 200_000;
    checkerAt(clock, accepted).check(listing('Done', 'Commit: abc123'));
    assert.equal(accepted.filter(event => event.reason === 'row_state_disagrees').length, 0);
  });

  it('raises nothing for a consistent row, even after the confirmation time', () => {
    let clock = { at: 0 };
    let events = [];
    let check = checkerAt(clock, events);
    check.check(listing('Done', 'Done by worker-1@host: session-1'));
    clock.at = 60_000;
    check.check(listing('Done', 'Done by worker-1@host: session-1'));
    assert.equal(events.filter(event => event.reason === 'row_state_disagrees').length, 0);
  });
});
