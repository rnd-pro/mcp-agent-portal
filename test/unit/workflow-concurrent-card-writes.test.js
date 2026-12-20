import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBoardHarness } from './fixtures/orchestration-board.js';

const PAUSE_REASON = 'Paused by the owner.';
const CONCURRENCY_TEXT = '⚠️ Concurrency limit reached (4/4 active tasks). Wait for existing tasks to complete or cancel them first.';

function approvedAudit(cardId) {
  return {
    id: `audit-${cardId}-approved`,
    status: 'approved',
    requestedBy: 'local-human',
    reviewer: 'qa-engineer',
    artifactRevision: null,
    scopeRevision: 'scope',
    attempts: 1,
    taskId: null,
    readOnly: true,
  };
}

// A writer that read the card before an await must not write it back over what another writer saved meanwhile.
describe('concurrent card writes', () => {
  let harness;

  beforeEach(() => {
    harness = createBoardHarness();
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  function interleaveOnce(toolName, write) {
    let requestFromChild = harness.pool.proxy.requestFromChild;
    let injected = false;
    harness.pool.proxy.requestFromChild = async (server, method, payload, timeout) => {
      if (!injected && payload?.name === toolName) {
        injected = true;
        await write();
      }
      return requestFromChild(server, method, payload, timeout);
    };
  }

  it('keeps an audit record saved while a pause waits for Agent Pool', async () => {
    harness.readyCard('p1');
    await harness.service.orchestrateWorkItem({ cardId: 'p1', force: true });
    interleaveOnce('suspend_task', () => harness.sg.merge('workflowCards/p1', {
      metadata: { ...harness.service.getCard('p1').metadata, independentAudit: approvedAudit('p1') },
    }));

    await harness.service.controlWorkItem({ cardId: 'p1', action: 'pause', reason: PAUSE_REASON }, {});

    let card = harness.service.getCard('p1');
    assert.equal(card.metadata.independentAudit.status, 'approved');
    assert.ok(card.blockers.includes(PAUSE_REASON));
  });

  it('keeps an audit record and a pause saved while an orchestration delegation is in flight', async () => {
    harness.readyCard('p2');
    interleaveOnce('delegate_task', async () => {
      harness.sg.merge('workflowCards/p2', {
        metadata: { ...harness.service.getCard('p2').metadata, independentAudit: approvedAudit('p2') },
      });
      await harness.service.controlWorkItem({ cardId: 'p2', action: 'pause', reason: PAUSE_REASON }, {});
    });

    await harness.service.orchestrateWorkItem({ cardId: 'p2', force: true });

    let card = harness.service.getCard('p2');
    assert.equal(card.metadata.independentAudit.status, 'approved');
    assert.ok(card.blockers.includes(PAUSE_REASON));
    assert.equal(harness.pool.calls.length, 1);
  });

  it('keeps an audit record and a pause saved while a delegation is refused for capacity', async () => {
    harness.readyCard('p3');
    let requestFromChild = harness.pool.proxy.requestFromChild;
    harness.pool.proxy.requestFromChild = async (server, method, payload, timeout) => {
      if (server !== 'agent-pool' || payload?.name !== 'delegate_task') return requestFromChild(server, method, payload, timeout);
      harness.sg.merge('workflowCards/p3', {
        metadata: { ...harness.service.getCard('p3').metadata, independentAudit: approvedAudit('p3') },
      });
      await harness.service.controlWorkItem({ cardId: 'p3', action: 'pause', reason: PAUSE_REASON }, {});
      return {
        isError: true,
        content: [{ type: 'text', text: CONCURRENCY_TEXT }],
        structuredContent: { admission: { notStarted: true, reason: 'concurrency', message: CONCURRENCY_TEXT } },
      };
    };

    let result = await harness.service.orchestrateWorkItem({ cardId: 'p3', force: true });

    assert.equal(result.ok, false);
    let card = harness.service.getCard('p3');
    assert.equal(card.metadata.independentAudit.status, 'approved');
    assert.ok(card.blockers.includes(PAUSE_REASON));
    assert.equal(harness.service.getCard('p3').columnId, 'ready', 'the refused card keeps its column');
  });

  it('keeps a field another writer changed while the delegation was in flight and applies its own changes', async () => {
    harness.readyCard('p4');
    interleaveOnce('delegate_task', () => harness.sg.merge('workflowCards/p4', { title: 'Renamed by another writer' }));

    await harness.service.orchestrateWorkItem({ cardId: 'p4', force: true });

    let card = harness.service.getCard('p4');
    assert.equal(card.title, 'Renamed by another writer');
    assert.equal(card.columnId, 'ready', 'the running turn stays in its stage');
    assert.equal(card.lifecycle, 'running');
    assert.equal(harness.pool.calls.length, 1);
  });
});
