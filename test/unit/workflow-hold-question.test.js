import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBoardHarness } from './fixtures/orchestration-board.js';

const DAY_MS = 24 * 60 * 60 * 1000;

// A MAIN card that its own orchestrator blocked has nothing above it: the owner is asked once, through the
// existing needs_human question, and the block stays until the reply.
describe('owner question for a MAIN hold', () => {
  let harness;

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  function mainCard(id) {
    return harness.readyCard(id, { projectId: undefined, metadata: { mainRequest: true } });
  }

  function holdOn(id, block) {
    let card = harness.sg.get(`workflowCards/${id}`);
    harness.sg.commit([{
      op: 'set',
      path: `workflowCards/${id}`,
      value: { ...card, metadata: { ...card.metadata, mainRequest: true, orchestratorBlock: { at: harness.clock.value, ...block } } },
    }]);
  }

  function cardOf(id) {
    return harness.sg.get(`workflowCards/${id}`);
  }

  function eventsOf(id) {
    return Object.values(harness.sg.get('workflowTransitions') ?? {}).filter(event => event.cardId === id);
  }

  async function passes(count) {
    for (let index = 0; index < count; index += 1) {
      await harness.service.drainWorkflowQueue(harness.board.id, {});
    }
  }

  it('asks the owner once for a route stop of MAIN, however many passes follow', async () => {
    harness = createBoardHarness();
    mainCard('main-route');
    holdOn('main-route', { cause: 'route_stopped', detail: 'Agent Pool ended the process of main-route.' });
    await passes(1);
    let asked = cardOf('main-route');
    let eventsAfterFirst = eventsOf('main-route').length;
    assert.equal(asked.metadata.escalation?.kind, 'needs_human');
    assert.ok(asked.metadata.ownerHoldQuestion?.key, 'the question carries its key');
    await passes(5);
    let later = cardOf('main-route');
    assert.equal(later.metadata.ownerHoldQuestion.key, asked.metadata.ownerHoldQuestion.key, 'the same question');
    assert.equal(eventsOf('main-route').length, eventsAfterFirst, 'no second question event');
  });

  it('releases the hold on reply and asks nothing more', async () => {
    harness = createBoardHarness();
    mainCard('main-reply');
    holdOn('main-reply', { cause: 'route_stopped', detail: 'Agent Pool ended the process of main-reply.' });
    await passes(1);
    harness.service.replyToCard({ cardId: 'main-reply', body: 'Cancel the task.' });
    let answered = cardOf('main-reply');
    assert.equal(answered.metadata.orchestratorBlock, undefined, 'the block is released by the reply');
    let eventsAfterReply = eventsOf('main-reply').length;
    await passes(3);
    assert.equal(eventsOf('main-reply').length, eventsAfterReply, 'no new question after the answer');
  });

  for (let cause of ['undecided', 'reengagement_cap']) {
    it(`asks the owner about a ${cause} hold once, and only after its column budget`, async () => {
      harness = createBoardHarness();
      mainCard(`main-${cause}`);
      holdOn(`main-${cause}`, { cause, detail: `Block ${cause} on MAIN.` });
      await passes(1);
      assert.equal(cardOf(`main-${cause}`).metadata.ownerHoldQuestion, undefined, 'the orchestrator still has its time');
      harness.clock.value += 10 * DAY_MS;
      await passes(1);
      let asked = cardOf(`main-${cause}`);
      assert.equal(asked.metadata.escalation?.kind, 'needs_human', 'the owner is asked after the budget');
      let events = eventsOf(`main-${cause}`).length;
      await passes(3);
      assert.equal(eventsOf(`main-${cause}`).length, events, 'exactly one question');
    });
  }

  it('does not withdraw a question of MAIN itself when the hold is answered', async () => {
    harness = createBoardHarness();
    mainCard('main-own');
    holdOn('main-own', { cause: 'route_stopped', detail: 'Route stopped on main-own.' });
    await passes(1);
    let card = cardOf('main-own');
    let rest = { ...card.metadata };
    delete rest.orchestratorBlock;
    harness.sg.commit([{
      op: 'set',
      path: 'workflowCards/main-own',
      value: {
        ...card,
        metadata: { ...rest, escalation: { ...card.metadata.escalation, lastAt: card.metadata.escalation.lastAt + 1, detail: 'MAIN asks its own question.' } },
      },
    }]);
    await passes(3);
    assert.equal(cardOf('main-own').metadata.escalation?.detail, 'MAIN asks its own question.', 'its question stays');
  });

  it('asks nothing for a paused MAIN card', async () => {
    harness = createBoardHarness();
    mainCard('main-paused');
    holdOn('main-paused', { cause: 'route_stopped', detail: 'Route stopped on a paused card.' });
    let card = cardOf('main-paused');
    harness.sg.commit([{
      op: 'set',
      path: `workflowCards/main-paused`,
      value: { ...card, recoveryFlags: ['blocked'] },
    }]);
    await passes(2);
    assert.equal(cardOf('main-paused').metadata.ownerHoldQuestion, undefined, 'a paused card is not asked');
  });
});
