import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBoardHarness } from './fixtures/orchestration-board.js';

describe('queued admissions of closed cards', () => {
  let harness;

  beforeEach(() => {
    harness = createBoardHarness();
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  let queueEntries = () => Object.keys(harness.sg.get('workflowQueueEntries') ?? {});

  it('drops the queued admission when the card is closed', async () => {
    harness.readyCard('c1');
    harness.service.enqueueWorkflowCard({ cardId: 'c1' }, {});
    assert.equal(queueEntries().length, 1);

    let retired = await harness.service.retireWorkItem({ cardId: 'c1', reason: 'Closed by the owner.' }, {});

    assert.equal(retired.card.columnId, 'rejected');
    assert.deepEqual(queueEntries(), []);
  });

  it('discards, journals and does not escalate an admission whose card closed before the pass', async () => {
    harness.readyCard('c2');
    harness.service.enqueueWorkflowCard({ cardId: 'c2' }, {});
    let [admissionId] = queueEntries();
    harness.sg.merge('workflowCards/c2', { columnId: 'rejected' });

    let pass = await harness.service.drainWorkflowQueue('agent-workflow-default', {}, {});

    assert.deepEqual(pass.skipped.map(item => [item.admissionId, item.reason]), [[admissionId, 'card_closed']]);
    assert.deepEqual(queueEntries(), []);
    assert.equal(harness.pool.calls.length, 0, 'no run starts');
    let card = harness.service.getCard('c2');
    assert.equal(card.columnId, 'rejected');
    assert.equal(card.metadata.escalation ?? null, null, 'no escalation is raised on the closed card');
    let journalled = Object.values(harness.sg.get('workflowTransitions') ?? {})
      .some(event => event.cardId === 'c2' && event.sideEffects?.some(effect => effect.type === 'admission_discarded' && effect.admissionId === admissionId));
    assert.equal(journalled, true);
  });
});
