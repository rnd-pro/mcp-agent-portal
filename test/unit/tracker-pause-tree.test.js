// A pause of a tracker row holds every card below its card, on every route that creates or starts work.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createTrackerHarness, useMainCoordinator } from './fixtures/tracker-main-board.js';
import { OWNER_PAUSE_REASON, TRACKER_PAUSE_REASON } from '../../src/node/orchestration/card-pause.js';
import { agentPrincipal } from '../../src/node/server/principal.js';
import { handleWorkflowBoardTool } from '../../src/node/proxy/workflow-board-tools.js';

const AGENT = {
  principal: agentPrincipal({
    slug: 'orchestrator',
  }),
};
const ROOT = 'tracker-t-1';

let harnesses = [];

afterEach(async () => {
  let dirs = new Set(harnesses);
  harnesses = [];
  for (let harness of dirs) {
    await harness.close();
    harness.remove();
  }
});

function child(id, extra = {}) {
  return {
    id,
    title: `Child ${id}`,
    projectId: 'shop',
    owner: 'orchestrator',
    acceptanceCriteria: ['Done'],
    ...extra,
  };
}

// Suspension requests the board sends to Agent Pool.
function watchSuspensions(harness) {
  let requests = [];
  let send = harness.pool.proxy.requestFromChild;
  harness.pool.proxy.requestFromChild = async (server, method, payload) => {
    if (payload?.name === 'suspend_task') requests.push(payload.arguments);
    return send(server, method, payload);
  };
  return requests;
}

function harnessOn(options) {
  let harness = createTrackerHarness(options);
  harnesses.push(harness);
  let { service } = harness;
  useMainCoordinator(harness, 'shop');
  return {
    ...harness,
    suspensions: watchSuspensions(harness),
    statuses: id => service.getRunsForCard(id).map(run => run.status),
    async tick() {
      await service.reconcileWorkflowEscalations({ boardId: harness.board.id });
      await service.drainWorkflowQueue(harness.board.id, {});
    },
  };
}

// A claimed row whose card has a running child and a grandchild waiting below it.
async function runningTree(project = '') {
  let harness = harnessOn({
    rows: [
      {
        id: 'T-1',
        title: 'Feature',
        description: 'Build it.',
        project,
      },
    ],
  });
  await harness.poll();
  await harness.service.decomposeWorkItem({
    cardId: ROOT,
    childColumnId: 'ready',
    childItems: [child('kid')],
  }, AGENT);
  await harness.finish(ROOT, 'WAIT_FOR: kid | the child\nWORKFLOW_RESULT: completed');
  await harness.tick();
  assert.deepEqual(harness.statuses('kid'), ['running']);
  await harness.service.createWorkItem({
    ...child('grandkid'),
    parentCardId: 'kid',
    columnId: 'backlog',
  }, AGENT);
  return harness;
}

describe('pause of a tracker row', () => {
  it('returns a changed assignment to MAIN without releasing a worker from the former project', async () => {
    let harness = await runningTree('shop');
    let { service } = harness;
    harness.sg.addProject({ name: 'Docs', path: harness.dir + '/docs' });
    harness.editRow('T-1', { status: 'Paused' });
    await harness.poll();
    harness.editRow('T-1', { project: 'Docs', status: 'In progress' });
    await harness.settle();
    assert.ok(!harness.suspensions.some(item => item.release));
    let [id] = harness.runOf('kid').taskIds;
    let tasks = new Map([[id, { id, status: 'completed', suspended: { reachedAt: harness.clock.value } }]]);
    await service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, tasks, { drive: true });
    await harness.tick();
    await harness.tick();
    assert.deepEqual(harness.statuses('kid'), ['stopped']);
    assert.deepEqual(harness.statuses('grandkid'), []);
    assert.deepEqual(harness.statuses(ROOT), ['completed', 'running']);
    assert.match(harness.pool.calls.at(-1).prompt, /Requested project: "Docs"/);
    assert.match(harness.pool.calls.at(-1).prompt, /kid/);
    assert.ok(!service.getCard('kid').blockers.includes(TRACKER_PAUSE_REASON));
    let main = harness.runOf(ROOT);
    let ordered = await handleWorkflowBoardTool(
      { ...harness.pool.proxy, workflowBoardService: service }, 'workflow_board',
      { action: 'transition', cardId: 'kid', toColumnId: 'ready', runId: main.id }, 'mcp',
      { context: { verifiedSlug: main.roleRouting.agent, verifiedTaskId: main.taskIds[0] } },
    );
    assert.equal(JSON.parse(ordered.content[0].text).result.ok, true);
    await harness.tick();
    assert.deepEqual(harness.statuses('kid'), ['stopped', 'running']);
    assert.deepEqual(harness.statuses('grandkid'), []);
  });

  it('suspends running descendants and refuses new work below the row on every route', async () => {
    let harness = await runningTree();
    let { service } = harness;
    harness.editRow('T-1', { status: 'Paused' });
    await harness.poll();

    assert.deepEqual(harness.statuses('kid'), ['paused']);
    assert.deepEqual(harness.suspensions.map(item => item.task_id), harness.runOf('kid').taskIds);
    for (let id of [ROOT, 'kid', 'grandkid']) {
      assert.ok(service.getCard(id).blockers.includes(TRACKER_PAUSE_REASON), id);
    }

    for (let parent of [ROOT, 'kid', 'grandkid']) {
      await assert.rejects(service.decomposeWorkItem({
        cardId: parent,
        childColumnId: 'ready',
        childItems: [child(`below-${parent}`)],
      }, AGENT), /is paused \(Paused in the tracker\.\)/);
      let created = await service.createWorkItem({
        ...child(`created-${parent}`),
        parentCardId: parent,
        columnId: 'ready',
      }, AGENT);
      assert.equal(created.ok, false);
      assert.equal(created.failures[0].gate, 'paused_parent');
    }

    let calls = harness.pool.calls.length;
    let moved = await service.requestTransition({
      cardId: 'grandkid',
      toColumnId: 'ready',
      actor: 'test',
    });
    assert.equal(moved.status, 'accepted', JSON.stringify(moved.gateResult));
    await assert.rejects(service.orchestrateWorkItem({
      cardId: 'grandkid',
      force: true,
    }), /active blocker/);
    harness.clock.value += 3 * 3_600_000;
    await harness.tick();
    await harness.poll();
    assert.equal(harness.pool.calls.length, calls);
    assert.deepEqual(harness.statuses('grandkid'), []);
  });

  it('holds a card moved below a paused row and a released dependency until the row resumes', async () => {
    let harness = await runningTree();
    let { service } = harness;
    harness.readyCard('upstream', { columnId: 'ideas' });
    service.linkDependency({
      cardId: 'grandkid',
      dependsOn: [
        {
          cardId: 'upstream',
        },
      ],
    }, AGENT);
    await service.requestTransition({
      cardId: 'grandkid',
      toColumnId: 'ready',
      actor: 'test',
    });
    harness.readyCard('stray', { columnId: 'ideas' });
    harness.editRow('T-1', { status: 'Paused' });
    await harness.poll();
    let moved = service.updateWorkItem({
      cardId: 'stray',
      patch: {
        parentCardId: ROOT,
      },
    }, AGENT);
    assert.equal(moved.ok, false);
    harness.moveCard('upstream', 'done');
    await harness.tick();
    assert.deepEqual(harness.statuses('grandkid'), []);

    harness.editRow('T-1', { status: 'In progress' });
    await harness.poll();
    await harness.finish('kid', 'Done.\nWORKFLOW_RESULT: completed');
    await harness.tick();
    assert.equal(harness.statuses('grandkid').length, 1);
  });

  it('lifts only its own pause: a child the owner paused separately stays paused', async () => {
    let harness = await runningTree();
    let { service } = harness;
    await service.controlWorkItem({
      cardId: 'kid',
      action: 'pause',
      reason: OWNER_PAUSE_REASON,
    });
    harness.editRow('T-1', { status: 'Paused' });
    await harness.poll();
    harness.editRow('T-1', { status: 'In progress' });
    await harness.poll();

    assert.deepEqual(service.getCard(ROOT).blockers, []);
    assert.deepEqual(service.getCard('kid').blockers, [OWNER_PAUSE_REASON]);
    assert.deepEqual(harness.statuses('kid'), ['paused']);
    await assert.rejects(service.decomposeWorkItem({
      cardId: 'kid',
      childItems: [child('late')],
    }, AGENT), /Paused by the owner/);

    service.resumeWorkItem({
      cardId: 'kid',
      reason: OWNER_PAUSE_REASON,
    });
    assert.deepEqual(harness.statuses('kid'), ['running']);
  });

  it('keeps the row paused when the child is resumed first, or when an agent edits the blockers away', async () => {
    let harness = await runningTree();
    let { service } = harness;
    await service.controlWorkItem({
      cardId: 'kid',
      action: 'pause',
      reason: OWNER_PAUSE_REASON,
    });
    harness.editRow('T-1', { status: 'Paused' });
    await harness.poll();
    service.resumeWorkItem({
      cardId: 'kid',
      reason: OWNER_PAUSE_REASON,
    });
    service.updateWorkItem({
      cardId: 'kid',
      patch: {
        blockers: [],
      },
    }, AGENT);
    await service.controlWorkflowBoard({
      action: 'resume',
    });
    assert.deepEqual(service.getCard('kid').blockers, [TRACKER_PAUSE_REASON]);
    assert.deepEqual(harness.statuses('kid'), ['paused']);

    harness.editRow('T-1', { status: 'In progress' });
    await harness.poll();
    assert.deepEqual(harness.statuses('kid'), ['running']);
  });

  it('starts nothing after a restart while the row stays paused', async () => {
    let harness = await runningTree();
    harness.editRow('T-1', { status: 'Paused' });
    await harness.poll();
    let version = harness.service.getCard('kid').version;
    await harness.close();
    harnesses = [];
    let restarted = harnessOn({
      rows: [],
      dir: harness.dir,
    });
    await restarted.service.reconcileWorkflowRecovery({ boardId: restarted.board.id });
    restarted.clock.value += 3 * 3_600_000;
    for (let round = 0; round < 3; round++) {
      await restarted.poll();
      await restarted.tick();
    }
    assert.equal(restarted.pool.calls.length, 0);
    assert.deepEqual(restarted.statuses('kid'), ['paused']);
    assert.deepEqual(restarted.service.getCard('kid').blockers, [TRACKER_PAUSE_REASON]);
    assert.ok(restarted.service.getCard('kid').version <= version + 1, 'the pause is not applied again');
  });

  it('suspends a stage whose delegation was in flight when the pause landed', async () => {
    let harness = harnessOn({
      rows: [
        {
          id: 'T-1',
          title: 'Feature',
          description: 'Build it.',
        },
      ],
    });
    let { service, pool } = harness;
    let send = pool.proxy.requestFromChild;
    pool.proxy.requestFromChild = async (server, method, payload) => {
      if (payload?.name === 'delegate_task') {
        await service.controlWorkItem({
          cardId: ROOT,
          action: 'pause',
          reason: TRACKER_PAUSE_REASON,
        });
      }
      return send(server, method, payload);
    };
    await harness.poll();
    let run = harness.runOf(ROOT);
    assert.equal(run.status, 'paused');
    assert.deepEqual(run.suspension.taskIds, run.taskIds);
    assert.deepEqual(harness.suspensions.map(item => item.task_id), run.taskIds);
  });
});
