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

  it('has no other way: an agent can only comment on a card that asks, and a person can still change it', async () => {
    let harness = await childAnswered(ASKS);
    let { service } = harness;
    let runs = harness.turns('b').length;
    let asking = harness.card('b');
    let update = patch => () => service.updateWorkItem({ cardId: 'b', patch }, AGENT);
    let calls = {
      orchestrate: () => service.orchestrateWorkItem({ cardId: 'b' }, AGENT),
      transition: () => service.requestTransition({ cardId: 'b', toColumnId: 'ready' }, AGENT.principal),
      'create over it': () => service.createOrUpdateCard({ id: 'b', columnId: 'done' }, AGENT.principal),
      decompose: () => service.decomposeWorkItem({ cardId: 'b', childColumnId: 'ready', childItems: [item('c', 'shop')] }, AGENT),
      'kind join': update({ kind: 'join' }),
      parent: update({ parentCardId: null }),
      project: update({ projectId: 'docs' }),
      question: update({ metadata: { escalation: null } }),
      delete: () => service.deleteWorkItem({ cardId: 'b' }, AGENT),
      retire: () => service.retireWorkItem({ cardId: 'b' }, AGENT),
      complete: () => service.completeCard({ cardId: 'b', reason: 'Done.' }, AGENT),
      link: () => service.linkDependency({ cardId: 'b', dependsOn: ['task'] }, AGENT),
      control: () => service.controlWorkItem({ cardId: 'b', action: 'cancel' }, AGENT),
    };
    for (let [name, call] of Object.entries(calls)) {
      let result = await call();
      assert.equal(result.ok, false, name);
      assert.equal(result.failures?.[0]?.gate, 'owner_question', `${name}: ${result.reason ?? result.error}`);
    }
    assert.deepEqual(harness.card('b'), asking);
    assert.equal(harness.sg.get('workflowCards/c') ?? null, null);
    await harness.tick();
    assertStillAsks(harness, runs);
    assert.equal(service.answerOwner({ cardId: 'b', body: 'I read the row.' }, AGENT).ok, true);
    assertStillAsks(harness, runs);

    assert.equal(service.updateWorkItem({ cardId: 'b', patch: { body: 'Edited by the owner.' } }, HUMAN).ok, true);
    assert.equal(service.deleteWorkItem({ cardId: 'b' }, HUMAN).ok, true);
  });

  it('cannot be planted in the inbox of a card before it asks', async () => {
    let harness = await childAnswered(UNDECIDED);
    let result = harness.service.updateWorkItem({
      cardId: 'b',
      patch: {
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
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(harness.card('b').metadata.returns?.some(event => event.eventId === 'reply-planted') ?? false, false);
  });

  it('names the asking card in the prompt of the orchestrator above it', async () => {
    let harness = await childAnswered(ASKS);
    await harness.service.orchestrateWorkItem({ cardId: 'task', force: true }, HUMAN);
    assert.match(harness.pool.calls.at(-1).prompt, /Cards below that wait for the owner[^\n]*\n- b: Part b/);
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
