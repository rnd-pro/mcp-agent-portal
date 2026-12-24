import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createTrackerHarness } from './fixtures/tracker-main-board.js';

const CARD_ID = 'tracker-t-1';

describe('tracker tasks whose row a person moved or whose event is refused', () => {
  let harness;

  beforeEach(() => {
    harness = createTrackerHarness({
      rows: ['T-1', 'T-2'].map(id => ({
        id,
        title: `Work on ${id}`,
      })),
    });
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  // A person moving the row back to the task tab.
  function returnRow(patch) {
    let [{ fields }] = harness.archived.splice(0, 1);
    fs.writeFileSync(harness.file, JSON.stringify({
      rows: [
        ...harness.readRows(),
        {
          ...fields,
          ...patch,
        },
      ],
    }));
  }

  let blockers = () => harness.service.getCard(CARD_ID).blockers;

  it('reports an open task whose row is on the history tab, and pauses it for a pause status', async () => {
    await harness.poll();
    harness.archiveRow('T-1');
    assert.deepEqual((await harness.poll()).events, []);
    assert.deepEqual(harness.alerts.map(alert => [alert.reason, alert.taskId]), [['history_open_task', 'T-1']]);

    harness.archived[0].fields.status = 'Paused';
    assert.deepEqual((await harness.poll()).events.map(item => item.kind), ['pause']);
    assert.deepEqual((await harness.poll()).events, [], 'paused once');
    assert.ok(blockers().includes('Paused in the tracker.'));

    returnRow({ status: 'In progress' });
    assert.deepEqual((await harness.poll()).events.map(item => item.kind), ['resume']);
    assert.equal(blockers().includes('Paused in the tracker.'), false);
  });

  it('takes a reopened row that still shows the claim this queue left on it', async () => {
    await harness.poll();
    harness.archiveRow('T-1', { status: 'Rejected' });
    await harness.poll();
    returnRow({ status: 'New' });
    assert.notEqual(harness.row('T-1').claim, '');
    let result = await harness.poll();
    assert.deepEqual(result.claimed.map(item => item.taskId), ['T-1']);
  });

  it('holds only the task whose event is refused, and applies the event once it is accepted', async () => {
    await harness.poll();
    let { service } = harness;
    let { retireWorkItem } = service;
    service.retireWorkItem = async () => ({
      ok: false,
      reason: 'the run could not be cancelled',
    });
    harness.editRow('T-1', { status: 'Rejected' });
    harness.editRow('T-2', { status: 'Draft' });

    for (let count of [1, 0]) {
      let result = await harness.poll();
      assert.equal(result.events.length, count, 'the other task goes on');
      assert.ok(result.skipped.some(item => item.taskId === 'T-1' && item.reason === 'event_failed'));
    }
    assert.notEqual(service.getCard(CARD_ID).columnId, 'rejected');
    assert.notEqual(harness.row('T-1').claim, '');
    assert.deepEqual(harness.records('intake', CARD_ID).filter(item => item.kind === 'cancellation'), []);
    assert.deepEqual(harness.alerts.map(alert => [alert.reason, alert.taskId]), [['event_failed', 'T-1']]);

    service.retireWorkItem = retireWorkItem;
    assert.deepEqual((await harness.poll()).events.map(item => item.kind), ['cancellation']);
    assert.equal(harness.service.getCard(CARD_ID).columnId, 'rejected');
    assert.equal(harness.row('T-1').claim, '');
  });

  it('counts a card as at rest only once it is closed with nothing running', async () => {
    await harness.poll();
    let { dispatcher, sg } = harness;
    assert.equal(dispatcher.rests(CARD_ID), false);
    harness.moveCard(CARD_ID, 'done');
    for (let id of Object.keys(sg.get('workflowRuns') ?? {})) {
      sg.commit([
        {
          op: 'set',
          path: `workflowRuns/${id}`,
          value: {
            ...sg.get(`workflowRuns/${id}`),
            status: 'completed',
          },
        },
      ], 'test');
    }
    assert.equal(dispatcher.rests(CARD_ID), true);
    let { pendingResult } = harness.service;
    harness.service.pendingResult = () => ({ summary: 'Ready' });
    assert.equal(dispatcher.rests(CARD_ID), false, 'a result the owner has not accepted');
    harness.service.pendingResult = pendingResult;
    let child = columnId => sg.commit([
      {
        op: 'set',
        path: 'workflowCards/child',
        value: {
          ...harness.service.getCard(CARD_ID),
          id: 'child',
          parentCardId: CARD_ID,
          columnId,
          metadata: {},
        },
      },
    ], 'test');
    child('ready');
    assert.equal(dispatcher.rests(CARD_ID), false, 'an open card below');
    child('rejected');
    assert.equal(dispatcher.rests(CARD_ID), true, 'accepted beside a rejected child');
  });
});
