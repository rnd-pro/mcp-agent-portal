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

  // The board stopped the card itself, or also after a question.
  async function stopped(text, cause) {
    let harness = await childAnswered(text);
    harness.patchCard('b', {}, {
      orchestratorBlock: {
        cause,
        at: 1,
        detail: 'Stopped.',
      },
    });
    return harness;
  }

  for (let cause of ['restart_cap', 'undecided', 'run_limit']) {
    it(`and its other actions still manage a card the board stopped: ${cause}`, async () => {
      let calls = {
        change: ({ service }) => service.updateWorkItem({ cardId: 'b', patch: { body: 'Smaller.' } }, AGENT),
        close: ({ service }) => service.retireWorkItem({ cardId: 'b' }, AGENT),
        replace: ({ service }) => service.decomposeWorkItem({ cardId: 'task', childColumnId: 'backlog', childItems: [item('c', 'shop')] }, AGENT),
        delete: ({ service }) => service.deleteWorkItem({ cardId: 'b' }, AGENT),
      };
      for (let [name, call] of Object.entries(calls)) {
        let result = await call(await stopped(UNDECIDED, cause));
        assert.equal(result.ok, true, `${name}: ${JSON.stringify(result.failures ?? result.reason)}`);
      }
      let harness = await stopped(UNDECIDED, cause);
      let runs = harness.turns('b').length;
      assert.ok(reply(harness, AGENT, { body: 'Take variant 2.' }).returnEventId);
      await harness.tick();
      assert.equal(harness.turns('b').length, runs + 1, 'the instruction starts it again');
      assert.equal(harness.card('b').metadata.humanAnswer, undefined);
    });
  }

  it('does not touch a card that has a question and a stop', async () => {
    let harness = await stopped(ASKS, 'restart_cap');
    assert.equal(reply(harness, AGENT).resolved, false);
    assert.equal(harness.service.deleteWorkItem({ cardId: 'b' }, AGENT).failures[0].gate, 'owner_question');
    assert.equal(harness.card('b').metadata.orchestratorBlock.cause, 'restart_cap');
  });

  it('does not touch a card in an approval step that is also stopped', async () => {
    let harness = await stopped(UNDECIDED, 'restart_cap');
    harness.patchCard('b', {}, {
      awaitingHuman: {
        stage: harness.card('b').columnId,
        at: 1,
      },
    });
    assert.equal(harness.service.deleteWorkItem({ cardId: 'b' }, AGENT).failures[0].gate, 'owner_question');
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

  // `b` asks the owner and depends on `a`, which the owner deletes or cancels.
  async function upstreamGone(onUpstreamFailure, lifecycle = 'idle', call = 'deleteWorkItem') {
    let harness = openBoard();
    await split(harness, [item('a', 'docs'), item('b', 'shop')]);
    await harness.finish('task', WAITS);
    await harness.tick();
    await harness.finish('b', ASKS);
    await harness.tick();
    harness.patchCard('b', {
      lifecycle,
      dependsOn: [
        {
          cardId: 'a',
          releaseWhen: 'card_done',
          onUpstreamFailure,
        },
      ],
    }, lifecycle === 'blocked' ? {
      dependencyBlock: {
        blockedAt: harness.clock.value,
      },
    } : {});
    let asking = harness.card('b');
    assert.equal((await harness.service[call]({ cardId: 'a', force: true }, HUMAN)).ok, true);
    await harness.tick();
    assert.deepEqual(harness.card('b'), asking);
    return harness;
  }

  for (let [call, pattern] of [
    ['deleteWorkItem', /Upstream dependency a was deleted/],
    ['retireWorkItem', /Upstream dependency a reached a terminal failure/],
  ]) {
    for (let lifecycle of ['idle', 'blocked']) {
      it(`leaves the question of a card (${lifecycle}) open after ${call} of its upstream, and one turn gets the answer and the result`, async () => {
        let harness = await upstreamGone('block_and_escalate', lifecycle, call);
        let runs = harness.turns('b').length;
        assert.equal(reply(harness, HUMAN).resolved, true);
        await harness.tick();
        assert.equal(harness.turns('b').length, runs + 1);
        let { prompt } = harness.pool.calls.at(-1);
        assert.match(prompt, /Yes, delete it\./);
        assert.match(prompt, pattern);
        await harness.finish('b', UNDECIDED);
        await harness.tick();
        assert.equal(harness.turns('b').length, runs + 1, 'the result is decided once');
      });
    }
  }

  it('forgets the failure of an upstream that recovered before the answer', async () => {
    let harness = openBoard();
    await split(harness, [item('a', 'docs'), item('b', 'shop')]);
    await harness.finish('task', WAITS);
    await harness.tick();
    await harness.finish('b', ASKS);
    await harness.tick();
    harness.patchCard('b', {
      dependsOn: [
        {
          cardId: 'a',
          releaseWhen: 'card_done',
          onUpstreamFailure: 'cancel_self',
        },
      ],
    });
    // Nothing restarts the upstream, so the card that depends on it hears of the failure.
    harness.service.updateWorkflowBoard({
      automation: {
        recovery: 'manual',
      },
    }, {
      gatedBy: 'board.control',
    });
    await harness.finish('a', 'It broke.', 'error');
    let deferred = () => Object.values(harness.sg.get('workflowTransitions'))
      .filter(event => event.sideEffects?.some(effect => effect.type === 'dependency_deferred')).map(event => event.status);
    assert.deepEqual(deferred(), ['blocked']);
    harness.sg.commit([
      {
        op: 'set',
        path: `workflowRuns/${harness.runOf('a').id}`,
        value: {
          ...harness.runOf('a'),
          status: 'completed',
        },
      },
    ], 'test');
    assert.equal(reply(harness, HUMAN).resolved, true);
    assert.deepEqual(deferred(), ['accepted']);
    assert.notEqual(harness.card('b').columnId, 'rejected');
  });

  it('comes before the cancellation a deleted card it depends on asks for', async () => {
    let harness = await upstreamGone('cancel_self');
    assert.equal(reply(harness, HUMAN).resolved, true);
    await harness.tick();
    let { columnId, metadata } = harness.card('b');
    assert.equal(columnId, 'rejected');
    assert.equal(metadata.humanAnswer.answer, 'Yes, delete it.');
    assert.equal(metadata.resolution.status, 'cancelled');
  });

  it('stays open on a card blocked by its upstream when that is cancelled, and the cancellation follows the answer', async () => {
    let harness = openBoard();
    await split(harness, [item('a', 'docs'), item('b', 'shop')]);
    await harness.finish('task', WAITS);
    await harness.tick();
    await harness.finish('b', ASKS);
    await harness.tick();
    harness.patchCard('b', {
      lifecycle: 'blocked',
      dependsOn: [
        {
          cardId: 'a',
          releaseWhen: 'card_done',
          onUpstreamFailure: 'cancel_self',
        },
      ],
    }, {
      dependencyBlock: {
        blockedAt: harness.clock.value,
      },
    });
    let asking = harness.card('b');
    await harness.service.retireWorkItem({ cardId: 'a' }, HUMAN);
    await harness.tick();
    assert.deepEqual(harness.card('b'), asking);
    assert.equal(reply(harness, HUMAN).resolved, true);
    await harness.tick();
    assert.equal(harness.card('b').columnId, 'rejected');
  });

  it('has no other way while a run works on the card that asks', async () => {
    let harness = await childAnswered(ASKS);
    let { escalation } = harness.card('b').metadata;
    assert.equal(reply(harness, HUMAN).resolved, true);
    await harness.tick();
    assert.equal(harness.runOf('b').status, 'running');
    harness.patchCard('b', {}, {
      escalation,
    });
    harness.service.updateWorkItem({ cardId: 'b', patch: { metadata: { escalation: null } } }, AGENT);
    assert.equal(reply(harness, AGENT).resolved, false);
    assert.equal(harness.service.deleteWorkItem({ cardId: 'b', force: true }, AGENT).ok, false);
    assert.deepEqual(harness.card('b').metadata.escalation, escalation);
  });

  it('cannot be cut off by deleting the card of the task above the question', async () => {
    let harness = await childAnswered(ASKS);
    let result = harness.service.deleteWorkItem({ cardId: 'task', force: true }, AGENT);
    assert.equal(result.failures?.[0]?.gate, 'owner_question');
    assert.equal(harness.service.deleteWorkItem({ cardId: 'task', force: true }, HUMAN).ok, true);
  });

  it('cannot be planted in a card that decompose creates', async () => {
    let harness = await childAnswered(UNDECIDED);
    let result = await harness.service.decomposeWorkItem({
      cardId: 'b',
      childColumnId: 'backlog',
      childItems: [
        item('c', 'shop', {
          metadata: {
            humanAnswer: {
              answer: 'Yes.',
            },
            returns: [
              {
                eventId: 'reply-planted',
              },
            ],
            executedBy: ['someone'],
          },
        }),
      ],
    }, AGENT);
    assert.notEqual(result.ok, false, JSON.stringify(result));
    let { humanAnswer, returns, executedBy } = harness.card('c').metadata;
    assert.deepEqual([humanAnswer, returns, executedBy], [undefined, undefined, undefined]);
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
