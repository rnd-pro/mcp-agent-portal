// A terminal status on the row ends the card of the task and every open card below it.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ROOT, set } from './fixtures/tracker-handoff.js';
import { createTrackerHarness, useMainCoordinator } from './fixtures/tracker-main-board.js';
import { OWNER_PAUSE_REASON } from '../../src/node/orchestration/card-pause.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';

const AGENT = {
  principal: agentPrincipal({
    slug: 'orchestrator',
  }),
};
const HUMAN = {
  principal: humanPrincipal({
    label: 'owner',
  }),
};
const OPEN = ['running', 'paused', 'waiting', 'commit', 'publish', 'below-commit', 'below-done'];
const TERMINAL_RUNS = ['completed', 'error', 'failed', 'cancelled', 'stopped'];
const STATUSES = [
  ['Rejected', 'rejected'],
  ['Cancelled', 'rejected'],
  ['Done', 'done'],
];

let harnesses = [];

afterEach(async () => {
  let opened = harnesses;
  harnesses = [];
  for (let harness of opened) await harness.close();
  for (let harness of opened) harness.remove();
});

function open(options = {}) {
  let harness = createTrackerHarness({
    rows: [
      {
        id: 'T-1',
        title: 'Write the page',
        description: 'One page.',
      },
    ],
    stageField: 'stage',
    ...options,
  });
  harnesses.push(harness);
  return harness;
}

function change(harness, id, patch, metadata = {}) {
  let card = harness.service.getCard(id);
  set(harness, `workflowCards/${id}`, {
    ...card,
    ...patch,
    metadata: {
      ...card.metadata,
      ...metadata,
    },
  });
}

async function split(harness, parentId, ids) {
  let result = await harness.service.decomposeWorkItem({
    cardId: parentId,
    childColumnId: 'ready',
    childItems: ids.map(id => ({
      id,
      title: `Part ${id}`,
      projectId: 'shop',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
    })),
  }, AGENT);
  assert.notEqual(result.ok, false, JSON.stringify(result));
}

const GUARD = {
  cause: 'no_progress',
  at: 1,
  detail: 'Nothing starts it again.',
};

// The parts of a task in each state, and a card of another task beside them.
async function tree(harness) {
  useMainCoordinator(harness, 'shop');
  harness.readyCard('unrelated', { projectId: 'shop' });
  await harness.poll();
  await split(harness, ROOT, ['paused', 'running', 'waiting', 'commit', 'publish', 'finished']);
  await harness.finish(ROOT, 'WAIT_FOR: running, paused | the parts\nWORKFLOW_RESULT: completed');
  await harness.service.reconcileWorkflowEscalations({ boardId: harness.board.id });
  await harness.service.drainWorkflowQueue(harness.board.id, {});
  await harness.service.controlWorkItem({
    cardId: 'paused',
    action: 'pause',
    reason: OWNER_PAUSE_REASON,
  }, HUMAN);
  await harness.suspend('paused');
  await harness.service.drainWorkflowQueue(harness.board.id, {});
  assert.equal(harness.runOf('paused').status, 'paused');
  assert.equal(harness.runOf('running').status, 'running');
  await split(harness, 'commit', ['below-commit']);
  await split(harness, 'finished', ['below-done']);
  harness.sg.commit(Object.entries(harness.sg.get('workflowQueueEntries') ?? {})
    .filter(([, entry]) => ['waiting', 'commit', 'publish', 'finished'].includes(entry.cardId))
    .map(([id]) => ({
      op: 'delete',
      path: `workflowQueueEntries/${id}`,
    })), 'test');
  change(harness, 'waiting', { lifecycle: 'idle' }, { orchestratorBlock: GUARD });
  for (let id of ['commit', 'publish']) {
    change(harness, id, {
      columnId: 'commit-publish',
      lifecycle: 'idle',
    }, {
      orchestratorBlock: GUARD,
      publication: {
        branch: `feat/${id}`,
        commits: [
          {
            sha: 'a'.repeat(40),
          },
        ],
      },
    });
  }
  change(harness, 'finished', {
    columnId: 'done',
    lifecycle: 'idle',
  });
  assert.equal(harness.service.cardWaiting('publish').reason, 'guard');
}

// The task went to another worker, and its tree stayed here paused.
async function handedOver(harness) {
  await tree(harness);
  for (let id of ['commit', 'publish']) change(harness, id, {}, { publication: null });
  harness.editRow('T-1', { assignee: 'w2' });
  await harness.poll();
  await harness.suspend('running');
  await harness.poll(61_000);
  assert.equal(harness.row('T-1').claim, '', harness.row('T-1').notification);
}

function snapshot(harness, id) {
  return JSON.stringify([harness.service.getCard(id), harness.service.getRunsForCard(id)]);
}

function assertTreeEndedExcept(harness, leased, rootColumn = 'rejected') {
  assert.equal(harness.service.getCard(ROOT).columnId, rootColumn);
  let left = OPEN.filter(id => harness.service.getCard(id).columnId !== 'rejected');
  assert.deepEqual(left, [], 'nothing stays in an active column');
  for (let id of OPEN) {
    let card = harness.service.getCard(id);
    assert.equal(card.metadata.resolution.status, 'cancelled', id);
    assert.equal(card.lifecycle, 'idle', id);
    if (!leased.includes(id)) assert.equal(harness.sg.get(`workflowLeases/${id}`) ?? null, null, id);
  }
  assert.deepEqual(Object.values(harness.sg.get('workflowQueueEntries') ?? {}).filter(entry => OPEN.includes(entry.cardId)), []);
}

function assertTreeEnded(harness, rootColumn) {
  assertTreeEndedExcept(harness, [], rootColumn);
}

function assertNothingShown(harness) {
  let shown = OPEN.flatMap(id => {
    let card = harness.service.getCard(id);
    let runs = harness.service.getRunsForCard(id).filter(run => !TERMINAL_RUNS.includes(run.status)).map(run => `${id}: run ${run.status}`);
    let waiting = harness.service.cardWaiting(id);
    return [
      ...runs,
      ...(waiting ? [`${id}: waits for ${waiting.reason}`] : []),
      ...(card.blockers.length ? [`${id}: ${card.blockers.join(', ')}`] : []),
    ];
  });
  assert.deepEqual(shown, [], 'a closed part shows no wait, pause or open run');
}

async function assertNothingStarts(harness) {
  let calls = harness.pool.calls.length;
  for (let turn = 0; turn < 2; turn++) {
    await harness.service.reconcileWorkflowEscalations({ boardId: harness.board.id });
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    await harness.poll();
  }
  let started = harness.pool.calls.slice(calls).length;
  let parts = OPEN.filter(id => harness.runOf(id) && !TERMINAL_RUNS.includes(harness.runOf(id).status) && harness.runOf(id).status !== 'paused');
  assert.deepEqual([started, parts], [0, []]);
}

// The task ended for the queue before the owner set the status.
function settleEntry(harness, state, handled) {
  let folder = path.join(harness.dir, 'queue');
  let file = fs.readdirSync(folder).map(name => path.join(folder, name))
    .find(name => name.endsWith('.json') && JSON.parse(fs.readFileSync(name, 'utf8')).tasks?.['T-1']);
  let journal = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(journal.tasks['T-1'], {
    state,
    ...(handled ? { handled } : {}),
  });
  fs.writeFileSync(file, JSON.stringify(journal));
  harness.editRow('T-1', { claim: '' });
}

// One write of a card is refused, as by a full disk or an end of the process.
function failOnce(harness, id) {
  let { commit } = harness.sg;
  harness.sg.commit = (ops, ...rest) => {
    if (ops.some(op => op.path === `workflowCards/${id}` && op.value?.columnId === 'rejected')) {
      harness.sg.commit = commit;
      throw new Error('write failed');
    }
    return commit.call(harness.sg, ops, ...rest);
  };
}

describe('a terminal status on the row', () => {
  for (let [status, rootColumn] of STATUSES) {
    it(`${status} ends every open part and keeps results, history and other cards`, async () => {
      let harness = open();
      await tree(harness);
      let kept = ['finished', 'unrelated'].map(id => snapshot(harness, id));
      let runs = OPEN.map(id => harness.service.getRunsForCard(id).length);
      harness.editRow('T-1', { status });
      await harness.poll();
      assert.equal(harness.row('T-1').claim, '');
      assertTreeEnded(harness, rootColumn);
      assert.deepEqual(['finished', 'unrelated'].map(id => snapshot(harness, id)), kept);
      assert.deepEqual(OPEN.map(id => harness.service.getRunsForCard(id).length), runs);
      assert.equal(harness.service.getCard('publish').metadata.publication.commits.length, 1);
    });

    it(`${status} leaves no wait, pause or open run on a part`, async () => {
      let harness = open();
      await tree(harness);
      harness.editRow('T-1', { status });
      await harness.poll();
      assertNothingShown(harness);
    });

    it(`${status} starts nothing below`, async () => {
      let harness = open();
      await tree(harness);
      harness.editRow('T-1', { status });
      await harness.poll();
      harness.sg.commit([
        {
          op: 'delete',
          path: 'workflowCards/unrelated',
        },
      ], 'test');
      await assertNothingStarts(harness);
    });

    it(`${status} ends the parts that an interrupted end left open`, async () => {
      let harness = open();
      await tree(harness);
      failOnce(harness, 'waiting');
      harness.editRow('T-1', { status });
      await harness.poll();
      assert.notEqual(harness.row('T-1').claim, '', 'the claim stays until the event is applied');
      await harness.poll();
      assertTreeEnded(harness, rootColumn);
      assert.equal(harness.row('T-1').claim, '');
    });

    it(`${status} ends the parts when the card of the task was closed before by an agent`, async () => {
      let harness = open();
      await tree(harness);
      await harness.service.retireWorkItem({
        cardId: ROOT,
        reason: 'Not needed.',
      }, AGENT);
      harness.editRow('T-1', { status });
      await harness.poll();
      assertTreeEnded(harness, 'rejected');
    });

    // `cancelled` with open parts is what an end by an earlier version or an interrupted one left.
    for (let state of ['done', 'failed', 'cancelled']) {
      it(`${status} ends open parts below a closed card whose task the queue has settled as ${state}`, async () => {
        let harness = open();
        await tree(harness);
        await harness.service.retireWorkItem({
          cardId: ROOT,
          reason: 'Not needed.',
        }, AGENT);
        settleEntry(harness, state);
        harness.editRow('T-1', { status });
        await harness.poll();
        assertTreeEnded(harness, 'rejected');
      });
    }

    it(`${status} asks Agent Pool to end a paused part whose worker has not stopped`, async () => {
      let harness = open();
      await tree(harness);
      await harness.service.controlWorkItem({
        cardId: 'running',
        action: 'pause',
        reason: OWNER_PAUSE_REASON,
      }, HUMAN);
      let ended = [];
      let { requestFromChild } = harness.pool.proxy;
      harness.pool.proxy.requestFromChild = (server, method, payload) => {
        if (payload?.name === 'cancel_task') ended.push(payload.arguments.task_id);
        return requestFromChild(server, method, payload);
      };
      harness.editRow('T-1', { status });
      await harness.poll();
      assert.deepEqual(harness.runOf('running').taskIds.filter(id => !ended.includes(id)), []);
    });

    it(`${status} under the recipient ends the tree that stayed here`, async () => {
      let harness = open();
      await handedOver(harness);
      harness.editRow('T-1', { status });
      await harness.poll();
      assertTreeEnded(harness, rootColumn);
      assert.equal(harness.row('T-1').status, status);
    });

    it(`${status} under the recipient leaves no wait, pause or open run on a part`, async () => {
      let harness = open();
      await handedOver(harness);
      harness.editRow('T-1', { status });
      await harness.poll();
      assertNothingShown(harness);
    });

    it(`${status} under the recipient ends the parts that an interrupted end left open`, async () => {
      let harness = open();
      await handedOver(harness);
      failOnce(harness, 'waiting');
      harness.editRow('T-1', { status });
      await harness.poll();
      await harness.poll();
      assertTreeEnded(harness, rootColumn);
    });

    it(`${status} under the recipient ends the parts when the card was closed here before`, async () => {
      let harness = open();
      await handedOver(harness);
      await harness.service.retireWorkItem({
        cardId: ROOT,
        reason: 'Not needed.',
      }, AGENT);
      harness.editRow('T-1', { status });
      await harness.poll();
      assertTreeEnded(harness, 'rejected');
    });
  }
});

// Agent Pool cannot prove the end of any task.
function refuseStops(harness) {
  let { requestFromChild } = harness.pool.proxy;
  let stop = {
    ended: false,
    reason: 'the process did not exit',
    processes: [],
  };
  harness.pool.proxy.requestFromChild = async (server, method, payload) => (payload?.name === 'cancel_task' ? {
    content: [
      {
        type: 'text',
        text: JSON.stringify(stop),
      },
    ],
    structuredContent: {
      stop,
    },
  } : requestFromChild(server, method, payload));
}

function end(harness, status = 'Rejected') {
  harness.editRow('T-1', { status });
  return harness.poll();
}

describe('the end of a task tree', () => {
  it('goes on after a restart', async () => {
    let harness = open();
    await tree(harness);
    failOnce(harness, 'waiting');
    await end(harness);
    await harness.close();
    let again = open({ dir: harness.dir });
    await again.poll();
    assertTreeEnded(again, 'rejected');
    assert.equal(again.row('T-1').claim, '');
  });

  it('finds an open card below closed ones', async () => {
    let harness = open();
    await tree(harness);
    await end(harness);
    change(harness, 'below-done', { columnId: 'ready' }, { resolution: null });
    settleEntry(harness, 'cancelled', []);
    await harness.poll();
    assertTreeEnded(harness, 'rejected');
  });

  it('leaves an open part below a closed card alone while the task is open and paused', async () => {
    let harness = open();
    await tree(harness);
    await end(harness, 'Paused');
    let before = ['below-done', 'running', 'paused', ROOT].map(id => harness.service.getCard(id));
    assert.equal(harness.service.getCard('finished').columnId, 'done');
    for (let count = 0; count < 3; count++) await harness.poll(61_000);
    assert.deepEqual(['below-done', 'running', 'paused', ROOT].map(id => harness.service.getCard(id)), before);
    assert.equal(harness.service.getCard('below-done').columnId, 'ready');
    assert.notEqual(harness.row('T-1').claim, '');
  });

  it('names committed parts that were not delivered in the receipt', async () => {
    let harness = open();
    await tree(harness);
    change(harness, 'publish', { title: `Page\n${'x'.repeat(300)}` });
    await end(harness, 'Done');
    let receipt = harness.row('T-1').notification;
    assert.match(receipt, /Committed but not delivered: 2 \(/);
    assert.match(receipt, /"Part commit"/);
    assert.ok(receipt.length < 400, receipt);
  });

  it('is not held by an unconfirmed stop, which stays on the card', async () => {
    let harness = open();
    await tree(harness);
    refuseStops(harness);
    let delivered = [];
    let { applyEvent } = harness.dispatcher;
    harness.dispatcher.applyEvent = (id, task, event) => {
      delivered.push(event.key);
      return applyEvent(id, task, event);
    };
    await end(harness);
    assertTreeEndedExcept(harness, ['running']);
    assert.equal(harness.row('T-1').claim, '');
    let run = harness.runOf('running');
    assert.deepEqual([run.status, run.stopRequest.state], ['running', 'unconfirmed']);
    assert.match(harness.service.getCard('running').blockers.join(' '), /Stop requested, not confirmed/);
    let count = delivered.length;
    for (let turn = 0; turn < 3; turn++) await harness.poll(61_000);
    assert.ok(delivered.length <= count + 1, 'a part that does not come to rest is not ended at every poll');
    assert.match(harness.service.getCard('running').blockers.join(' '), /Stop requested, not confirmed/);
  });

  it('reports a paused part whose worker could not be stopped', async () => {
    let harness = open();
    await tree(harness);
    await harness.service.controlWorkItem({
      cardId: 'running',
      action: 'pause',
      reason: OWNER_PAUSE_REASON,
    }, HUMAN);
    refuseStops(harness);
    await end(harness);
    assert.match(harness.row('T-1').notification, /The end of a paused run is not confirmed: "Part running"\./);
  });

  it('is tried again at a bounded pace with one alert', async () => {
    let harness = open();
    await tree(harness);
    let tries = 0;
    let { retireWorkItem } = harness.service;
    harness.service.retireWorkItem = async () => {
      throw new Error(`refused ${++tries}`);
    };
    await end(harness);
    for (let count = 0; count < 30; count++) await harness.poll(10);
    assert.equal(tries, 3);
    await harness.poll(60_000);
    assert.equal(tries, 4);
    await harness.poll(60_000);
    assert.equal(tries, 4);
    assert.notEqual(harness.row('T-1').claim, '');
    assert.equal(harness.alerts.filter(alert => alert.reason === 'event_failed').length, 1);
    harness.service.retireWorkItem = retireWorkItem;
    await harness.poll(5 * 60_000);
    assertTreeEnded(harness, 'rejected');
  });

  it('looks once below an ended row, not at every poll', async () => {
    let harness = open();
    await tree(harness);
    let looks = { rests: 0, locate: 0 };
    for (let name of Object.keys(looks)) {
      let look = harness.dispatcher[name];
      harness.dispatcher[name] = (...args) => {
        looks[name]++;
        return look(...args);
      };
    }
    await end(harness);
    for (let count = 0; count < 5; count++) await harness.poll();
    assert.deepEqual(looks, {
      rests: 1,
      locate: 1,
    });
  });

  it('starts nothing when it lifts the pauses, also when a worker reports late', async () => {
    let harness = open();
    await tree(harness);
    harness.sg.commit([
      {
        op: 'delete',
        path: 'workflowCards/unrelated',
      },
    ], 'test');
    harness.editRow('T-1', { assignee: 'w2' });
    await harness.poll();
    harness.editRow('T-1', { assignee: 'w1' });
    await end(harness);
    assertTreeEnded(harness, 'rejected');
    assertNothingShown(harness);
    await harness.suspend('running');
    await harness.suspend('paused');
    await assertNothingStarts(harness);
    assertNothingShown(harness);
  });

  it('is over when the owner sets a start status: the task runs again and its parts stay closed', async () => {
    let harness = open({
      autoStatuses: ['ready', 'new'],
    });
    await tree(harness);
    await end(harness);
    await harness.poll();
    let runs = harness.service.getRunsForCard(ROOT).length;
    await end(harness, 'New');
    assert.equal(harness.service.getCard(ROOT).columnId, 'ready');
    assert.equal(harness.service.getRunsForCard(ROOT).length, runs + 1);
    assertTreeEndedExcept(harness, [], 'ready');
    change(harness, 'waiting', { columnId: 'ready' }, { resolution: null });
    await end(harness);
    assertTreeEnded(harness, 'rejected');
  });
});
