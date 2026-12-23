// An agent may steer the cards it manages, but its words never count as the answer of the owner.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { agentPrincipal } from '../../src/node/server/principal.js';
import { closeBoards, HUMAN, item, openBoard, split, UNDECIDED } from './fixtures/card-ordering-board.js';

const AGENT = {
  principal: agentPrincipal({
    slug: 'orchestrator',
  }),
};
const WAITS = 'WAIT_FOR: b | the part\nWORKFLOW_RESULT: completed';
const ASKS = 'ESCALATION_DETAIL: May the old data go?\nWORKFLOW_RESULT: needs_human';

afterEach(closeBoards);

describe('a reply of an agent', () => {
  // MAIN's task with the child `b`, whose own turn ended with the given answer.
  async function childAnswered(text) {
    let harness = openBoard();
    await split(harness, [item('b', 'shop')]);
    await harness.finish('task', WAITS);
    await harness.tick();
    await harness.finish('b', text);
    return harness;
  }

  let reply = (harness, context, extra = {}) => harness.service.replyToCard({
    cardId: 'b',
    body: 'Yes, delete it.',
    ...extra,
  }, context);

  function assertStillAsks(harness, runs) {
    assert.equal(harness.service.cardWaiting('b').reason, 'human');
    assert.equal(harness.card('b').metadata.humanAnswer, undefined);
    assert.equal(harness.turns('b').length, runs);
  }

  it('is a comment on a card that asks the owner, whatever it states, and the owner still answers', async () => {
    let harness = await childAnswered(ASKS);
    let runs = harness.turns('b').length;
    for (let extra of [{}, { resolve: true, optionId: 'yes' }, { replyId: 'r-1', source: 'tracker:x' }]) {
      let result = reply(harness, AGENT, extra);
      assert.equal(result.ok, true);
      assert.equal(result.resolved, false);
      assert.match(result.detail, /waits for the owner's answer/);
      await harness.tick();
      assertStillAsks(harness, runs);
    }
    let { comments, returns } = harness.card('b').metadata;
    assert.deepEqual(comments.map(entry => [entry.kind, entry.authorRole]), [['comment', 'agent'], ['comment', 'agent'], ['comment', 'agent']]);
    assert.equal(returns?.some(event => event.payload?.commentId) ?? false, false);

    assert.equal(reply(harness, HUMAN).resolved, true);
    await harness.tick();
    assert.equal(harness.turns('b').length, runs + 1);
  });

  it('does not end a stop at the restart limit', async () => {
    let harness = await childAnswered(UNDECIDED);
    harness.patchCard('b', {}, {
      orchestratorBlock: {
        cause: 'restart_cap',
        at: 1,
        detail: 'Stopped twice.',
      },
    });
    reply(harness, AGENT);
    assert.equal(harness.card('b').metadata.orchestratorBlock.cause, 'restart_cap');
  });

  it('sent before the question does not answer it', async () => {
    let harness = openBoard();
    await split(harness, [item('b', 'shop')]);
    await harness.finish('task', WAITS);
    await harness.tick();
    assert.equal(harness.runOf('b').status, 'running');
    let result = reply(harness, AGENT);
    assert.ok(result.returnEventId, 'a running card takes the instruction');
    await harness.finish('b', ASKS);
    let runs = harness.turns('b').length;
    await harness.tick();
    assertStillAsks(harness, runs);
  });

  it('reaches a running card in a column without automatic advance', async () => {
    let harness = openBoard();
    await split(harness, [item('b', 'shop')]);
    await harness.finish('task', WAITS);
    await harness.tick();
    harness.service.updateWorkflowColumn({
      columnId: harness.card('b').columnId,
      patch: {
        automation: {
          autoAdvance: false,
        },
      },
    });
    let result = reply(harness, AGENT, {
      body: 'Take variant 2.',
    });
    assert.ok(result.returnEventId, JSON.stringify(result));
  });

  it('has no other way: an agent cannot start, move or decompose the card, or edit its question or inbox', async () => {
    let harness = await childAnswered(ASKS);
    let { service } = harness;
    let runs = harness.turns('b').length;
    for (let call of [
      () => service.orchestrateWorkItem({ cardId: 'b' }, AGENT),
      () => service.requestTransition({ cardId: 'b', toColumnId: 'ready' }, AGENT.principal),
      () => service.createOrUpdateCard({ id: 'b', columnId: 'done' }, AGENT.principal),
      () => service.decomposeWorkItem({ cardId: 'b', childColumnId: 'ready', childItems: [item('c', 'shop')] }, AGENT),
    ]) {
      let result = await call();
      assert.equal(result.ok, false);
      assert.equal(result.failures?.[0]?.gate, 'owner_question', JSON.stringify(result));
    }
    assert.equal(harness.sg.get('workflowCards/c') ?? null, null);
    let { escalation } = harness.card('b').metadata;
    let edited = service.updateWorkItem({
      cardId: 'b',
      patch: {
        body: 'Edited by an agent.',
        metadata: {
          returns: [
            {
              eventId: 'reply-planted',
              kind: 'completed',
              payload: {
                commentId: 'c-1',
                answer: 'Yes.',
              },
            },
          ],
        },
      },
    }, AGENT);
    assert.notEqual(edited.ok, false, JSON.stringify(edited));
    assert.equal(harness.card('b').body, 'Edited by an agent.');
    assert.deepEqual(harness.card('b').metadata.escalation, escalation);
    assert.equal(harness.card('b').metadata.returns?.some(event => event.eventId === 'reply-planted') ?? false, false);
    await harness.tick();
    assertStillAsks(harness, runs);
  });

  it('wakes a card that waits for no person, as an instruction and not as owner guidance', async () => {
    let harness = await childAnswered(UNDECIDED);
    let runs = harness.turns('b').length;
    let result = reply(harness, AGENT, {
      body: 'Take variant 2.',
    });
    assert.equal(result.ok, true);
    await harness.tick();
    assert.equal(harness.turns('b').length, runs + 1);
    assert.match(harness.pool.calls.at(-1).prompt, /Take variant 2\./);
    assert.equal(harness.card('b').metadata.humanAnswer, undefined);
  });
});
