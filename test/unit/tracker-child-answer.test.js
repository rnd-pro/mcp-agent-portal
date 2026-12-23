// The owner answers on the tracker row; the question may come from a card below the card of the row.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createTrackerHarness, useMainCoordinator } from './fixtures/tracker-main-board.js';
import { agentPrincipal } from '../../src/node/server/principal.js';

const ROOT = 'tracker-t-1';
const AGENT = {
  principal: agentPrincipal({
    slug: 'orchestrator',
  }),
};

describe('an owner answer for a card below the card of the row', () => {
  let harness;

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  let card = id => harness.service.getCard(id);
  let repliesTo = id => (card(id).metadata.returns ?? []).filter(item => item.payload?.commentId);

  async function tick() {
    await harness.service.reconcileWorkflowEscalations({
      boardId: harness.board.id,
    });
    await harness.service.drainWorkflowQueue(harness.board.id, {});
  }

  // Children whose own orchestrator turn ended with a question to the owner.
  async function childrenAsk(...ids) {
    harness = createTrackerHarness({
      rows: [
        {
          id: 'T-1',
          title: 'Feature',
          description: 'Build it.',
          notes: '',
        },
      ],
      contextFields: ['notes'],
    });
    useMainCoordinator(harness, 'shop');
    await harness.poll();
    await harness.service.decomposeWorkItem({
      cardId: ROOT,
      childColumnId: 'ready',
      childItems: ids.map(id => ({
        id,
        title: `Child ${id}`,
        projectId: 'shop',
        owner: 'orchestrator',
        acceptanceCriteria: ['Done'],
      })),
    }, AGENT);
    await harness.finish(ROOT, `WAIT_FOR: ${ids.join(', ')} | the children\nWORKFLOW_RESULT: completed`);
    for (let id of ids) {
      await tick();
      await harness.finish(id, `ESCALATION_KIND: needs_human\nESCALATION_DETAIL: Which template for ${id}?\nWORKFLOW_RESULT: needs_human`);
      assert.equal(harness.service.cardWaiting(id)?.reason, 'human');
    }
    // MAIN sees the returns of its children and has nothing else to do.
    for (let id of ids) {
      await tick();
      if (harness.runOf(ROOT).status !== 'running') break;
      await harness.finish(ROOT, `WAIT_FOR: ${id} | the owner\nWORKFLOW_RESULT: completed`);
    }
    await harness.poll();
    assert.equal(harness.row('T-1').status, 'Waiting for user');
  }

  async function answer(patch) {
    harness.editRow('T-1', patch);
    return harness.settle();
  }

  it('gives the text of the row to the only card that asks, with its source, and wakes it once', async () => {
    await childrenAsk('kid');
    let runs = harness.service.getRunsForCard('kid').length;
    let answered = await answer({
      notes: 'Use the 2026 template.',
    });
    assert.deepEqual(answered.events.map(item => item.kind), ['owner_response']);

    let { humanAnswer, escalation } = card('kid').metadata;
    assert.equal(humanAnswer.answer, 'Tracker owner response on row 1 (revision 2): the task was updated (notes).\nnotes: Use the 2026 template.');
    assert.match(humanAnswer.source, /^tracker:.*#row1@rev2$/);
    assert.equal(escalation, undefined, 'the question is answered');
    assert.match(card(ROOT).metadata.humanAnswer.answer, /notes: Use the 2026 template\.\n\nThe host gave this answer to card kid \("Child kid"\)/);

    await harness.settle();
    assert.equal(repliesTo('kid').length, 1);
    await tick();
    assert.equal(harness.service.getRunsForCard('kid').length, runs + 1, 'the child continues');
  });

  it('gives a repeated event to no card twice', async () => {
    await childrenAsk('kid');
    let task = {
      taskId: 'T-1',
      rowKey: '1',
      title: 'Feature',
      status: 'In progress',
      fields: harness.row('T-1'),
    };
    let event = {
      kind: 'owner_response',
      key: 'T-1:owner_response:1:in progress:1',
      revision: 1,
      status: 'In progress',
    };
    await harness.dispatcher.applyEvent(ROOT, task, event);
    // The process ended before the journal recorded the event.
    let record = harness.service.orchestration.journalEvent;
    harness.service.orchestration.journalEvent = () => null;
    await harness.dispatcher.applyEvent(ROOT, task, event);
    harness.service.orchestration.journalEvent = record;
    assert.equal(repliesTo('kid').length, 1);
    assert.equal(repliesTo(ROOT).length, 1);
  });

  it('gives the answer to the card of the row alone when several cards ask, and names them', async () => {
    await childrenAsk('kid', 'other');
    await answer({
      notes: 'Use the 2026 template.',
    });
    assert.deepEqual([...repliesTo('kid'), ...repliesTo('other')], []);
    assert.match(card(ROOT).metadata.humanAnswer.answer, /to no other card\. These cards below still wait for the owner: kid \("Child kid"\), other \("Child other"\)\./);
  });

  it('gives the answer to the card of the row alone when the question is newer than the answer', async () => {
    await childrenAsk('kid');
    harness.editRow('T-1', {
      notes: 'Go on.',
    });
    await harness.poll();
    let asked = card('kid');
    harness.sg.commit([
      {
        op: 'set',
        path: 'workflowCards/kid',
        value: {
          ...asked,
          metadata: {
            ...asked.metadata,
            escalation: {
              ...asked.metadata.escalation,
              lastAt: 10_000_000,
            },
          },
        },
      },
    ], 'test');
    await harness.poll(1_500);
    assert.deepEqual(repliesTo('kid'), []);
    assert.match(card(ROOT).metadata.humanAnswer.answer, /still wait for the owner: kid/);
  });

  it('gives the answer to the card of the row alone when that card asks too', async () => {
    await childrenAsk('kid');
    harness.moveCard(ROOT, 'needs-decision');
    await harness.poll();
    await answer({
      notes: 'Go on.',
    });
    assert.deepEqual(repliesTo('kid'), []);
    assert.equal(repliesTo(ROOT).length, 1);
  });

  it('leaves a paused card alone and gives it the answer written meanwhile when the row resumes', async () => {
    await childrenAsk('kid');
    harness.editRow('T-1', {
      status: 'Paused',
    });
    await harness.poll();
    await answer({
      notes: 'Use the 2026 template.',
    });
    assert.deepEqual(repliesTo('kid'), []);
    harness.editRow('T-1', {
      status: 'Ready',
    });
    await harness.poll();
    assert.equal(repliesTo('kid').length, 1);
    assert.match(card('kid').metadata.humanAnswer.answer, /notes: Use the 2026 template\./);
  });
});
