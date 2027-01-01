// A card that used up its automatic retries waits for work on another card. Once the board records the delivery of that
// work, the card gets one turn from its recorded state. Nothing weaker than a delivery after the stop starts it.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { HUMAN, closeBoards, item, link, move, openBoard, split, stopBoard } from './fixtures/card-ordering-board.js';

const STEP = 10 * 60_000;
const REFUSED = [
  'WORKFLOW_RESULT: blocked',
  'ESCALATION_KIND: needs_decision',
  'ESCALATION_DETAIL: The publication was refused: 20 staged files, limit 10.',
].join('\n');
const DENIED = [
  'WORKFLOW_RESULT: blocked',
  'ESCALATION_KIND: insufficient_permission',
  'ESCALATION_DETAIL: No authorized checkout of the target revision.',
].join('\n');

afterEach(closeBoards);

let blockOf = (harness, id = 'b') => harness.card(id).metadata.orchestratorBlock;

let endMainTurn = harness => harness.finish('task', 'WAIT_FOR: b | the part\nWORKFLOW_RESULT: completed');

async function startedCard() {
  let harness = openBoard();
  await split(harness, [item('b', 'shop'), item('fix', 'docs'), item('second', 'docs')]);
  assert.equal((await harness.call('task', move('b'))).ok, true);
  await endMainTurn(harness);
  harness.sg.commit([{
    op: 'set',
    path: 'workflowChecks/b',
    value: {
      cardId: 'b',
      checks: {
        audit: {
          status: 'passed',
        },
      },
    },
  }], 'test');
  return harness;
}

// Every turn of `b` ends with the same refusal until the board stops its retries.
async function refuseUntilStopped(harness) {
  let before = harness.turns('b').length;
  for (let pass = 0; pass < 200 && !blockOf(harness); pass++) {
    if (harness.runOf('b').status === 'running') await harness.finish('b', REFUSED);
    harness.clock.value += STEP;
    await harness.tick();
  }
  assert.equal(blockOf(harness)?.cause, 'reengagement_cap');
  return harness.turns('b').length - before;
}

async function exhaustedCard() {
  let harness = await startedCard();
  await refuseUntilStopped(harness);
  return harness;
}

// The stored state of such a card, without its turns.
async function stoppedCard(block = { cause: 'reengagement_cap', attempts: 6 }, metadata = {}) {
  let harness = await startedCard();
  await harness.finish('b', REFUSED);
  let { escalation } = harness.card('b').metadata;
  assert.equal(escalation.kind, 'needs_decision');
  harness.patchCard('b', { lifecycle: 'idle' }, {
    escalation: {
      ...escalation,
      attemptCount: 6,
    },
    orchestratorBlock: {
      ...block,
      detail: 'Automatic retries stopped.',
      at: harness.clock.value++,
    },
    ...metadata,
  });
  return harness;
}

// No card is above it, and MAIN has read the stop: the board asks the owner.
async function askedCard() {
  let harness = await stoppedCard({ cause: 'reengagement_cap', attempts: 6, actor: 'MAIN' });
  harness.patchCard('b', { parentCardId: null });
  await linkTo(harness, 'fix');
  harness.service.escalateStaleCards(harness.board.id);
  let { columnId, metadata } = harness.card('b');
  assert.equal(columnId, 'needs-decision');
  assert.equal(metadata.escalation.kind, 'needs_human');
  await deliver(harness, 'fix');
  return harness;
}

async function linkTo(harness, ...ids) {
  let linked = await harness.service.linkDependency({
    cardId: 'b',
    dependsOn: ids.map(cardId => ({
      cardId,
    })),
  }, HUMAN);
  assert.equal(linked.ok, true, JSON.stringify(linked));
}

// The card closes through the gate, so the journal has the event from which MAIN later records the end of each link.
async function deliver(harness, cardId) {
  let run = harness.runOf(cardId);
  let { columns } = harness.service.ensureBoard();
  harness.patchCard(cardId, {
    columnId: columns.find(column => column.automation?.action === 'publish').id,
    lifecycle: 'idle',
  });
  // The clock steps of these tests outlast a silent turn, so its end is written here.
  let ended = run?.status === 'running' ? [{
    op: 'set',
    path: `workflowRuns/${run.id}`,
    value: {
      ...run,
      status: 'completed',
      completedAt: harness.clock.value,
      stopRequest: null,
    },
  }, {
    op: 'delete',
    path: `workflowLeases/${cardId}`,
  }] : [];
  harness.sg.commit([...ended, {
    op: 'set',
    path: `workflowChecks/${cardId}`,
    value: {
      cardId,
      checks: {
        audit: {
          status: 'passed',
        },
        cleanDiff: {
          status: 'passed',
        },
        hygiene: {
          status: 'passed',
        },
      },
    },
  }], 'test');
  let closed = await harness.service.requestWorkflowTransition({
    cardId,
    toColumnId: 'done',
    reason: 'Delivered.',
  }, HUMAN);
  assert.equal(closed.status, 'accepted', JSON.stringify(closed));
}

let endOfLink = (harness, upstream) => harness.service.listWorkflowEvents({
  cardId: 'b',
  eventTypes: ['dependency'],
}).events.find(event => event.sideEffects.some(effect => effect.to?.cardId === upstream && effect.resolved));

// The state an earlier version left: the delivery released the card into the queue, and the stop refused every start.
function queueAsBefore(harness, { entry = true } = {}) {
  let { metadata } = harness.card('b');
  harness.patchCard('b', { lifecycle: 'idle', metadata: { ...metadata, dependencyBlock: undefined } });
  if (entry) assert.equal(harness.service.enqueueWorkItem(harness.board, harness.card('b')).ok, true);
}

async function assertStays(harness, block, turns, message) {
  await harness.tick();
  harness.clock.value += STEP;
  await harness.tick();
  assert.deepEqual(blockOf(harness), block, message);
  assert.equal(harness.turns('b').length, turns, `${message}: no turn`);
}

async function assertResumedOnce(harness, turns) {
  await harness.tick();
  await harness.tick();
  let card = harness.card('b');
  assert.equal(card.metadata.orchestratorBlock, undefined);
  assert.equal(card.metadata.escalation, undefined, 'the old escalation and its attempts are gone');
  assert.equal(harness.turns('b').length, turns + 1, 'exactly one turn');
  assert.equal(harness.runOf('b').status, 'running');
  assert.equal(harness.runOf('b').roleRouting.stage, 'orchestrate');
  assert.equal(harness.service.listQueueEntries(harness.board.id).some(entry => entry.cardId === 'b'), false);
}

describe('a delivered prerequisite answers the stop of a card', () => {
  it('starts one turn from the recorded state after the linked card is done', async () => {
    let harness = await exhaustedCard();
    let turns = harness.turns('b').length;
    let block = blockOf(harness);
    await endMainTurn(harness);
    await harness.tick();
    assert.equal(harness.runOf('task').status, 'running', 'MAIN reads the stop');
    let linked = await harness.call('task', link('b', 'fix'));
    assert.equal(linked.ok, true, JSON.stringify(linked));
    await endMainTurn(harness);
    await assertStays(harness, block, turns, 'the prerequisite is open');
    await deliver(harness, 'fix');
    await assertResumedOnce(harness, turns);
    assert.equal(harness.card('b').columnId, 'ready');
    assert.equal(harness.sg.get('workflowChecks/b').checks.audit.status, 'passed', 'the passed audit stays');
    let prompt = harness.pool.calls.at(-1).prompt;
    assert.match(prompt, /Delivered since the last turn of this card started: fix "Part fix"[^]*20 staged files, limit 10/);
    await harness.finish('b', 'WAIT_FOR: second | the next part\nWORKFLOW_RESULT: completed');
    await harness.tick();
    assert.equal(harness.turns('b').length, turns + 1, 'the evidence wakes no second turn');
  });

  for (let entry of [true, false]) {
    it(`resumes after a restart when the delivery came before it, ${entry ? 'with' : 'without'} a queued start`, async () => {
      let harness = await exhaustedCard();
      let turns = harness.turns('b').length;
      await linkTo(harness, 'fix');
      await deliver(harness, 'fix');
      queueAsBefore(harness, { entry });
      assert.ok(blockOf(harness).at < harness.card('fix').metadata.enteredColumnAt);
      await stopBoard(harness);
      let restarted = openBoard({ dir: harness.dir, load: true });
      await assertResumedOnce(restarted, turns);
    });
  }

  it('resumes a card whose released links the board journaled after they closed', async () => {
    let harness = await startedCard();
    await linkTo(harness, 'second');
    await deliver(harness, 'second');
    await harness.tick();
    assert.ok(endOfLink(harness, 'second'), 'an earlier prerequisite ended before the stop');
    await refuseUntilStopped(harness);
    let turns = harness.turns('b').length;
    // Without automatic recovery the release tick works as in the version that left the card stopped.
    harness.service.updateWorkflowBoard({ patch: { automation: { recovery: 'manual' } }, reason: 'test' }, HUMAN);
    await linkTo(harness, 'fix');
    await harness.tick();
    assert.equal(harness.card('b').lifecycle, 'blocked');
    await deliver(harness, 'fix');
    await harness.tick();
    queueAsBefore(harness);
    let card = harness.card('b');
    assert.equal(card.metadata.orchestratorBlock.cause, 'reengagement_cap');
    assert.ok(endOfLink(harness, 'fix').createdAt > harness.card('fix').metadata.enteredColumnAt);
    assert.equal(harness.turns('b').length, turns);
    // What else such a card stores: an open commit decision and the result of an ended turn that wakes nobody.
    harness.patchCard('b', {}, {
      commitDecisionPending: {
        runId: harness.runOf('b').id,
        at: harness.clock.value,
        owner: 'orchestrator',
      },
      returns: [
        ...card.metadata.returns,
        {
          eventId: 'term-b',
          kind: 'completed',
          terminal: true,
          actionable: true,
          routed: false,
          correlationId: 'b',
          runId: harness.runOf('b').id,
          raisedBy: 'escalation-channel',
          raisedAt: harness.clock.value,
        },
      ],
    });
    harness.service.updateWorkflowBoard({ patch: { automation: { recovery: 'auto' } }, reason: 'test' }, HUMAN);
    await stopBoard(harness);
    await assertResumedOnce(openBoard({ dir: harness.dir, load: true }), turns);
  });

  for (let order of ['before', 'after']) {
    it(`resumes when the release tick runs ${order} the end of the link is journaled`, async () => {
      let harness = await stoppedCard();
      let turns = harness.turns('b').length;
      await linkTo(harness, 'fix');
      await deliver(harness, 'fix');
      if (order === 'before') harness.service.releaseDependencies(harness.board.id);
      else harness.service.orchestration.consolidatePending();
      assert.equal(Boolean(endOfLink(harness, 'fix')), order === 'after');
      await assertResumedOnce(harness, turns);
    });
  }

  it('counts a delivery during the last turn before the stop, once', async () => {
    let harness = await startedCard();
    await linkTo(harness, 'fix');
    await deliver(harness, 'fix');
    harness.clock.value++;
    await harness.finish('b', DENIED);
    assert.ok(blockOf(harness).at > harness.card('fix').metadata.enteredColumnAt);
    await assertResumedOnce(harness, 1);
    await harness.finish('b', DENIED);
    await assertStays(harness, blockOf(harness), 2, 'the same delivery');
  });

  it('withdraws the question of the board about the stop', async () => {
    let harness = await askedCard();
    await assertResumedOnce(harness, 1);
    assert.equal(harness.card('b').columnId, 'ready');
  });

  it('keeps the one restart that an orchestrator may order', async () => {
    let harness = await stoppedCard(undefined, {
      orchestratorReturns: {
        count: 1,
        cause: 'ordered_restart',
        at: 1,
        restartedAt: 1,
      },
    });
    await linkTo(harness, 'fix');
    await deliver(harness, 'fix');
    await assertResumedOnce(harness, 1);
    let { count, restartedAt } = harness.card('b').metadata.orchestratorReturns;
    assert.deepEqual({ count, restartedAt }, { count: 0, restartedAt: 1 });
  });

  it('resumes three times without a passed audit, and again after input of a person', async () => {
    let harness = await startedCard();
    let deliverNext = async id => {
      await harness.finish('b', DENIED);
      harness.readyCard(id, { columnId: 'ideas', projectId: 'docs' });
      await linkTo(harness, id);
      await deliver(harness, id);
    };
    for (let turns of [1, 2, 3]) {
      await deliverNext(`small-${turns}`);
      assert.doesNotMatch(blockOf(harness).detail, /another delivery does not resume it/);
      await assertResumedOnce(harness, turns);
    }
    await deliverNext('small-4');
    assert.match(blockOf(harness).detail, /resumed this card 3 times without a passed audit, so another delivery does not resume it/);
    await assertStays(harness, blockOf(harness), 4, 'the limit');
    harness.service.replyToCard({ cardId: 'b', body: 'Use the other checkout.' }, HUMAN);
    await harness.tick();
    assert.equal(harness.turns('b').length, 5);
    await deliverNext('small-5');
    await assertResumedOnce(harness, 5);
  });

  for (let [name, stage, resumes] of [
    ['a failed audit', 'audit', false],
    ['a completed execute stage', 'execute', false],
    ['a passed audit', 'audit', true],
  ]) {
    it(`counts ${resumes ? 'anew' : 'on'} after ${name}`, async () => {
      let harness = await startedCard();
      let deliverNext = async id => {
        harness.readyCard(id, { columnId: 'ideas', projectId: 'docs' });
        await linkTo(harness, id);
        await deliver(harness, id);
      };
      for (let turns of [1, 2, 3]) {
        await harness.finish('b', DENIED);
        await deliverNext(`small-${turns}`);
        await assertResumedOnce(harness, turns);
      }
      await harness.finish('b', DENIED);
      let at = harness.clock.value++;
      harness.sg.set('workflowRuns/stage-b', {
        ...harness.runOf('b'),
        id: 'stage-b',
        taskIds: [],
        status: 'completed',
        startedAt: at,
        completedAt: at,
        projectOrchestrator: undefined,
        roleRouting: {
          stage,
        },
        ...(resumes ? {
          auditRevision: {
            passedAt: at,
          },
        } : {}),
      });
      await deliverNext('small-4');
      if (resumes) await assertResumedOnce(harness, 5);
      else await assertStays(harness, blockOf(harness), 5, name);
    });
  }

  it('keeps one queued turn over a restart between the release and the start', async () => {
    let harness = await stoppedCard();
    let turns = harness.turns('b').length;
    await linkTo(harness, 'fix');
    await deliver(harness, 'fix');
    harness.service.releaseDependencies(harness.board.id);
    harness.service.releaseDependencies(harness.board.id);
    assert.equal(blockOf(harness), undefined);
    assert.equal(harness.service.listQueueEntries(harness.board.id).filter(entry => entry.cardId === 'b').length, 1);
    await stopBoard(harness);
    await assertResumedOnce(openBoard({ dir: harness.dir, load: true }), turns);
  });

  it('waits for both prerequisites and starts one turn when they end at once', async () => {
    let harness = await stoppedCard();
    let turns = harness.turns('b').length;
    let block = blockOf(harness);
    await linkTo(harness, 'fix', 'second');
    await deliver(harness, 'fix');
    await assertStays(harness, block, turns, 'one prerequisite is open');
    await deliver(harness, 'second');
    await assertResumedOnce(harness, turns);
    assert.match(harness.pool.calls.at(-1).prompt, /started: fix "Part fix", second "Part second"/);
  });

  it('counts anew after a real failure, and only another delivery lifts the next stop', async () => {
    let harness = await exhaustedCard();
    await linkTo(harness, 'fix');
    await deliver(harness, 'fix');
    await assertResumedOnce(harness, harness.turns('b').length);
    assert.ok(await refuseUntilStopped(harness) > 1, 'the full limit counts again');
    await assertStays(harness, blockOf(harness), harness.turns('b').length, 'the same delivery');
    let turns = harness.turns('b').length;
    await linkTo(harness, 'second');
    await deliver(harness, 'second');
    await assertResumedOnce(harness, turns);
  });

  it('answers a missing permission that the orchestrator reported', async () => {
    let harness = await startedCard();
    await harness.finish('b', DENIED);
    await harness.tick();
    assert.equal(blockOf(harness).cause, 'insufficient_permission');
    await linkTo(harness, 'fix');
    await deliver(harness, 'fix');
    await assertResumedOnce(harness, harness.turns('b').length);
  });

  it('answers a return limit', async () => {
    let harness = await stoppedCard({ cause: 'audit_rework', returns: 8, cap: 8 }, { orchestratorReturns: { count: 8 } });
    await linkTo(harness, 'fix');
    await deliver(harness, 'fix');
    await assertResumedOnce(harness, harness.turns('b').length);
    assert.equal(harness.card('b').metadata.orchestratorReturns, undefined);
  });
});

describe('a stop stays without a delivery that answers it', () => {
  async function deliveredCard(metadata = {}, patch = {}) {
    let harness = await stoppedCard();
    await linkTo(harness, 'fix');
    await deliver(harness, 'fix');
    queueAsBefore(harness, { entry: false });
    harness.patchCard('b', patch, metadata);
    return harness;
  }

  for (let status of ['rejected', 'cancelled']) {
    it(`a ${status} prerequisite delivers nothing`, async () => {
      let harness = await stoppedCard();
      let block = blockOf(harness);
      await linkTo(harness, 'fix', 'second');
      let rejected = harness.service.ensureBoard().columns.find(column => column.automation?.closeKind === 'rejected').id;
      let at = harness.clock.value++;
      harness.patchCard('fix', { columnId: rejected, lifecycle: 'idle' }, {
        enteredColumn: rejected,
        enteredColumnAt: at,
        resolution: { status, reason: 'Not needed.', at },
      });
      queueAsBefore(harness, { entry: false });
      harness.service.releaseDependencies(harness.board.id);
      assert.deepEqual(blockOf(harness), block, 'the other one is open');
      await deliver(harness, 'second');
      queueAsBefore(harness, { entry: false });
      await assertStays(harness, block, harness.turns('b').length, status);
    });
  }

  it('a card that was done before the link is no prerequisite, by link or by update', async () => {
    let harness = await stoppedCard();
    let block = blockOf(harness);
    await deliver(harness, 'fix');
    await deliver(harness, 'second');
    await linkTo(harness, 'fix');
    await assertStays(harness, block, harness.turns('b').length, 'linked late');
    await harness.service.updateWorkItem({
      cardId: 'b',
      patch: {
        dependsOn: [{ cardId: 'second' }],
      },
    }, HUMAN);
    assert.deepEqual(harness.card('b').dependsOn.map(edge => edge.cardId), ['second']);
    await assertStays(harness, block, harness.turns('b').length, 'updated late');
  });

  it('a link made again after its release is no new prerequisite', async () => {
    let harness = await startedCard();
    await linkTo(harness, 'fix');
    await deliver(harness, 'fix');
    await harness.tick();
    assert.ok(endOfLink(harness, 'fix'));
    await harness.finish('b', REFUSED);
    // The last turn started before the delivery, so only the time of the second link speaks against it.
    harness.patchCard('b', { lifecycle: 'idle' }, {
      orchestratorBlock: {
        cause: 'reengagement_cap',
        attempts: 6,
        detail: 'Automatic retries stopped.',
        at: harness.clock.value++,
      },
    });
    let block = blockOf(harness);
    let turns = harness.turns('b').length;
    let unlinked = harness.service.unlinkDependency({
      cardId: 'b',
      dependsOn: ['fix'],
    }, HUMAN);
    assert.equal(unlinked.ok, true);
    harness.clock.value++;
    await linkTo(harness, 'fix');
    await assertStays(harness, block, turns, 'linked again');
  });

  it('a delivery before the stop, time and an unrelated delivery change nothing', async () => {
    let harness = await startedCard();
    await deliver(harness, 'fix');
    await refuseUntilStopped(harness);
    await deliver(harness, 'second');
    await assertStays(harness, blockOf(harness), harness.turns('b').length, 'no new fact');
  });

  for (let [name, block] of Object.entries({
    'a stop by a person': { cause: 'stopped_by_person' },
    'an undecided turn': { cause: 'undecided' },
    'a restart limit': { cause: 'restart_cap' },
    'a root limit': { cause: 'root_convergence' },
    'a failed recovery': { cause: 'run_recovery', returns: 8, cap: 8 },
    'a missing conversation': { cause: 'run_recovery', missingSession: 'gone' },
    'a refused orchestrator route': { cause: 'orchestrator_route_refused' },
    'a stopped route': { cause: 'route_stopped', returns: 1, cap: 8 },
  })) {
    it(`${name} stays`, async () => {
      let harness = await stoppedCard(block);
      let stop = blockOf(harness);
      await linkTo(harness, 'fix');
      await deliver(harness, 'fix');
      queueAsBefore(harness, { entry: false });
      harness.service.releaseDependencies(harness.board.id);
      assert.deepEqual(blockOf(harness), stop);
      assert.equal(harness.service.releaseDependencies(harness.board.id).released.some(one => one.cardId === 'b'), false);
    });
  }

  it('a running turn keeps the stop, and no second one starts beside it', async () => {
    let harness = await startedCard();
    await linkTo(harness, 'fix');
    harness.patchCard('b', {}, { orchestratorBlock: { cause: 'reengagement_cap', detail: 'Stopped.', at: harness.clock.value++ } });
    await deliver(harness, 'fix');
    harness.service.releaseDependencies(harness.board.id);
    assert.ok(blockOf(harness));
    assert.equal(harness.turns('b').length, 1);
  });

  it('a pause of the card or of the card above it keeps the stop until it is lifted', async () => {
    for (let cardId of ['b', 'task']) {
      let harness = await stoppedCard();
      let turns = harness.turns('b').length;
      let block = blockOf(harness);
      await linkTo(harness, 'fix');
      await harness.service.controlWorkItem({ cardId, action: 'pause', reason: 'Paused.' }, HUMAN);
      await deliver(harness, 'fix');
      await assertStays(harness, block, turns, `paused ${cardId}`);
    }
  });

  it('a prerequisite with open work below it is not delivered', async () => {
    let harness = await stoppedCard();
    let block = blockOf(harness);
    await linkTo(harness, 'fix');
    harness.readyCard('part', { columnId: 'ideas', projectId: 'docs', parentCardId: 'fix' });
    await deliver(harness, 'fix');
    harness.service.releaseDependencies(harness.board.id);
    assert.deepEqual(blockOf(harness), block);
    await deliver(harness, 'part');
    harness.service.releaseDependencies(harness.board.id);
    assert.equal(blockOf(harness), undefined);
  });

  it('a question of an agent in the place of the question of the board stays open', async () => {
    let harness = await askedCard();
    let { escalation } = harness.card('b').metadata;
    harness.patchCard('b', {}, {
      escalation: {
        ...escalation,
        lastAt: escalation.lastAt + 1,
      },
    });
    await assertStays(harness, blockOf(harness), 1, 'asked by an agent');
    assert.equal(harness.card('b').columnId, 'needs-decision');
  });

  it('a stop before the publication waits for a person without a queued start', async () => {
    let harness = await stoppedCard();
    harness.patchCard('b', { columnId: 'commit-publish' });
    await linkTo(harness, 'fix');
    await deliver(harness, 'fix');
    await assertStays(harness, blockOf(harness), 1, 'publication');
    assert.deepEqual(harness.service.listQueueEntries(harness.board.id).filter(entry => entry.cardId === 'b'), []);
  });

  it('a question to the owner stays open', async () => {
    let escalation = { kind: 'needs_human', detail: 'Which price?', attemptCount: 0, firstAt: 1, lastAt: 1 };
    let harness = await deliveredCard({ escalation });
    let block = blockOf(harness);
    let turns = harness.turns('b').length;
    await harness.tick();
    assert.deepEqual(blockOf(harness), block);
    assert.equal(harness.card('b').metadata.escalation.kind, 'needs_human');
    assert.equal(harness.turns('b').length, turns);
  });

  it('a blocker and a hold for the owner stay', async () => {
    for (let [patch, metadata] of [[{ blockers: ['Waits for access.'] }, {}], [{}, { awaitingHuman: { stage: 'ready', at: 1 } }]]) {
      let harness = await deliveredCard(metadata, patch);
      let block = blockOf(harness);
      harness.service.releaseDependencies(harness.board.id);
      assert.deepEqual(blockOf(harness), block);
    }
  });
});
