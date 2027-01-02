// A pause of a tracker row holds every card below its card, on every route that creates or starts work.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createTrackerHarness, useMainCoordinator } from './fixtures/tracker-main-board.js';
import { OWNER_PAUSE_REASON, TRACKER_PAUSE_REASON } from '../../src/node/orchestration/card-pause.js';
import { agentPrincipal } from '../../src/node/server/principal.js';
import { createWriteCheck } from '../../src/node/tracker-queue/row-check.js';
import { WriteUnconfirmedError } from '../../src/node/tracker-queue/task-sources.js';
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

// The status of a claimed row whose owner sets a start status while the task is held by this installation.
describe('a start status on a claimed row', () => {
  let options = {
    autoStatuses: ['new'],
    contextFields: ['notes'],
    stageField: 'stage',
    queueOptions: {
      eligibleStatuses: ['New'],
      donePatch: {
        status: 'Ready for Review',
      },
    },
  };

  function statusOf(harness) {
    return harness.row('T-1').status;
  }

  function watchStatusWrites(harness) {
    let writes = [];
    let { updateRow } = harness.source;
    harness.source.updateRow = (rowKey, patch, ...rest) => {
      if (patch.status !== undefined) writes.push(patch);
      return updateRow(rowKey, patch, ...rest);
    };
    return writes;
  }

  // Replaces the next write of the claimed status: `act` gets the write itself and its arguments.
  function interceptClaimedStatus(harness, act) {
    let { updateRow } = harness.source;
    harness.source.updateRow = async (rowKey, patch, guard, identity) => {
      if (patch.status !== 'In progress') return updateRow(rowKey, patch, guard, identity);
      harness.source.updateRow = updateRow;
      return act(() => updateRow(rowKey, patch, guard, identity), {
        rowKey,
        patch,
        guard,
        identity,
      });
    };
  }

  function journalFile(harness) {
    let dir = path.join(harness.dir, 'queue');
    return fs.readdirSync(dir)
      .map(name => path.join(dir, name))
      .find(file => file.endsWith('.json') && JSON.parse(fs.readFileSync(file, 'utf8')).tasks?.['T-1']);
  }

  function entryOf(harness) {
    return JSON.parse(fs.readFileSync(journalFile(harness), 'utf8')).tasks['T-1'];
  }

  async function runningRow() {
    let harness = harnessOn({
      ...options,
      rows: [
        {
          id: 'T-1',
          title: 'Feature',
          description: 'Build it.',
          status: 'New',
          notes: '',
          stage: '',
        },
      ],
    });
    await harness.poll();
    assert.deepEqual(harness.statuses(ROOT), ['running']);
    assert.equal(statusOf(harness), 'In progress');
    return harness;
  }

  async function setStatus(harness, status, patch = {}) {
    harness.editRow('T-1', {
      status,
      ...patch,
    });
    return harness.poll();
  }

  function kindsOf(...polls) {
    return polls.flatMap(result => result.events.map(event => event.kind));
  }

  it('becomes the claimed status each time the owner resumes the task, without a second start', async () => {
    let harness = await runningRow();
    for (let round = 0; round < 3; round++) {
      let paused = await setStatus(harness, 'Paused');
      assert.equal(statusOf(harness), 'Paused');
      let resumed = await setStatus(harness, 'New');
      let quiet = await harness.poll();
      assert.deepEqual(kindsOf(paused, resumed, quiet), ['pause', 'resume']);
      await harness.tick();
      await harness.poll();
      assert.equal(statusOf(harness), 'In progress', `round ${round}`);
    }
    assert.equal(harness.statuses(ROOT).filter(status => status === 'running').length, 1);
    assert.equal(entryOf(harness).revision, 1);
  });

  it('becomes the claimed status after a resume that came with an edit', async () => {
    let harness = await runningRow();
    await setStatus(harness, 'Paused');
    let resumed = await setStatus(harness, 'New', {
      notes: 'Use the short form.',
    });
    let settled = await harness.poll(2_000);
    await harness.tick();
    await harness.poll();
    assert.deepEqual(kindsOf(resumed, settled), ['resume', 'requirement_change']);
    assert.equal(statusOf(harness), 'In progress');
    assert.equal(entryOf(harness).revision, 2);
  });

  it('becomes the claimed status on a task that runs already, in one write and without an event', async () => {
    let harness = await runningRow();
    let writes = watchStatusWrites(harness);
    let polls = [await setStatus(harness, 'New')];
    for (let poll = 0; poll < 3; poll++) polls.push(await harness.poll());
    assert.equal(statusOf(harness), 'In progress');
    assert.equal(writes.length, 1);
    assert.deepEqual(kindsOf(...polls), []);
    assert.deepEqual(harness.statuses(ROOT), ['running']);
  });

  it('is repaired by the first poll after an update, when an older build left it', async () => {
    let harness = await runningRow();
    await setStatus(harness, 'Paused');
    await setStatus(harness, 'New');
    await harness.tick();
    await harness.poll();
    harness.editRow('T-1', { status: 'New' });
    let file = journalFile(harness);
    let journal = JSON.parse(fs.readFileSync(file, 'utf8'));
    let note = 'Input revision 1 received; the orchestrator answers when the running stage ends.';
    Object.assign(journal.tasks['T-1'], {
      state: 'running',
      reported: 'running',
      paused: false,
      claimedStatus: 'New',
      lastStatus: 'New',
      writtenStatus: 'In progress',
      note,
      answerText: note,
      answeredKey: 'receipt-1',
    });
    fs.writeFileSync(file, JSON.stringify(journal));
    harness.editRow('T-1', { notification: note });
    let runs = harness.statuses(ROOT);
    await harness.close();
    harnesses = [];
    let updated = harnessOn({
      ...options,
      rows: [],
      dir: harness.dir,
    });
    let writes = watchStatusWrites(updated);
    let polls = [await updated.poll(), await updated.poll()];
    assert.equal(statusOf(updated), 'In progress');
    assert.equal(updated.row('T-1').notification, note);
    assert.equal(writes.length, 1);
    assert.deepEqual(kindsOf(...polls), []);
    assert.deepEqual(updated.statuses(ROOT), runs);
    assert.equal(updated.pool.calls.length, 0);
    assert.equal(entryOf(updated).revision, 1);
  });

  it('is the only status that gives way: any other one of the owner stays', async () => {
    for (let status of ['Paused', 'Cancelled', 'Done', 'Draft', 'Waiting for user', 'On hold']) {
      let harness = await runningRow();
      await setStatus(harness, status);
      await harness.poll();
      assert.equal(statusOf(harness), status);
    }
  });

  it('loses to a status the owner sets between the read and the write', async () => {
    let harness = await runningRow();
    interceptClaimedStatus(harness, async write => {
      harness.editRow('T-1', { status: 'Paused' });
      return write();
    });
    let raced = await setStatus(harness, 'New');
    assert.equal(statusOf(harness), 'Paused');
    assert.deepEqual(raced.skipped.map(item => item.reason), ['row_changed']);
    assert.deepEqual(kindsOf(await harness.poll(), await harness.poll()), ['pause']);
    assert.equal(statusOf(harness), 'Paused');
  });

  it('stays while the resumed task waits for capacity, until it runs', async () => {
    let harness = await runningRow();
    await setStatus(harness, 'Paused');
    let { status } = harness.dispatcher;
    harness.dispatcher.status = async () => ({
      state: 'waiting',
      kind: 'capacity',
      reason: 'capacity',
      stage: 'Waiting: capacity',
    });
    let writes = watchStatusWrites(harness);
    await setStatus(harness, 'New');
    await harness.poll();
    assert.equal(statusOf(harness), 'New');
    assert.equal(harness.row('T-1').stage, 'Waiting: capacity');
    assert.deepEqual(writes, []);
    harness.dispatcher.status = status;
    await harness.tick();
    await harness.poll();
    assert.equal(statusOf(harness), 'In progress');
  });

  it('stays while the board is paused and no run works, until one does', async () => {
    let harness = await runningRow();
    let setMode = mode => harness.service.updateWorkflowBoard({
      patch: {
        mode,
      },
      actor: 'test',
      reason: 'test',
    });
    let { mode } = harness.service.ensureBoard(harness.board.id);
    setMode('paused');
    await harness.service.decomposeWorkItem({
      cardId: ROOT,
      childColumnId: 'ready',
      childItems: [child('kid')],
    }, AGENT);
    await harness.finish(ROOT, 'WAIT_FOR: kid | the child\nWORKFLOW_RESULT: completed');
    await setStatus(harness, 'Paused');
    await setStatus(harness, 'New');
    await harness.tick();
    await harness.poll();
    assert.deepEqual([...harness.statuses(ROOT), ...harness.statuses('kid')], ['completed']);
    assert.equal(statusOf(harness), 'New');
    setMode(mode);
    await harness.service.orchestrateWorkItem({
      cardId: 'kid',
      force: true,
    });
    await harness.poll();
    assert.deepEqual(harness.statuses('kid'), ['running']);
    assert.equal(statusOf(harness), 'In progress');
  });

  // The card of the row waits for its own next turn while one of its children works.
  async function rootWaitsBesideWork(refusal) {
    let harness = await runningRow();
    await harness.service.decomposeWorkItem({
      cardId: ROOT,
      childColumnId: 'ready',
      childItems: [child('a'), child('b')],
    }, AGENT);
    await harness.finish(ROOT, 'WAIT_FOR: a, b | the children\nWORKFLOW_RESULT: completed');
    await harness.tick();
    let send = harness.pool.proxy.requestFromChild;
    // Only a turn of MAIN has all projects in its prompt.
    let isMainTurn = payload => payload?.name === 'delegate_task' && /snapshot at .*, all projects\./.test(payload.arguments.prompt);
    harness.pool.proxy.requestFromChild = async (server, method, payload) => isMainTurn(payload) ? {
      isError: true,
      content: [
        {
          type: 'text',
          text: refusal.message,
        },
      ],
      structuredContent: {
        admission: {
          notStarted: true,
          ...refusal,
        },
      },
    } : send(server, method, payload);
    await harness.finish('a', 'ESCALATION_KIND: needs_human\nESCALATION_DETAIL: Which template?\nWORKFLOW_RESULT: needs_human');
    await harness.tick();
    assert.deepEqual(harness.statuses('b'), ['running']);
    return harness;
  }

  let rootWaits = {
    'the group is full': {
      reason: 'group_capacity',
      message: 'The group runs its limit of agents.',
    },
    'the provider is at its limit': {
      reason: 'quota',
      message: 'Codex quota window exhausted',
    },
  };
  for (let [name, refusal] of Object.entries(rootWaits)) {
    it(`becomes the claimed status while a child works, although ${name}`, async () => {
      let harness = await rootWaitsBesideWork(refusal);
      await harness.poll();
      await setStatus(harness, 'Paused');
      for (let round = 0; round < 2; round++) {
        await setStatus(harness, 'New');
        await harness.poll();
        let report = await harness.dispatcher.status(ROOT);
        assert.equal(report.state, 'waiting', JSON.stringify(report));
        assert.notEqual(report.kind, 'decision');
        assert.ok(harness.statuses('b').includes('running'));
        assert.equal(statusOf(harness), 'In progress');
        assert.match(harness.row('T-1').stage, /^(?:Waiting|.*waiting for)/);
      }
      let writes = watchStatusWrites(harness);
      await harness.poll();
      assert.deepEqual(writes, []);
    });
  }

  it('follows the working run beside any wait but an open question', async () => {
    for (let kind of ['capacity', 'dependency', 'backoff', 'run_error', 'decision']) {
      for (let working of [true, false]) {
        let harness = await runningRow();
        harness.dispatcher.status = async () => ({
          state: 'waiting',
          kind,
          reason: 'a wait',
          working,
        });
        await setStatus(harness, 'New');
        await harness.poll();
        let expected = kind === 'decision' ? 'Waiting for user' : working ? 'In progress' : 'New';
        assert.equal(statusOf(harness), expected, `${kind}, working: ${working}`);
      }
    }
  });

  it('stays during a handoff, where it belongs to the recipient', async () => {
    let harness = await runningRow();
    await harness.service.decomposeWorkItem({
      cardId: ROOT,
      childColumnId: 'ready',
      childItems: [child('kid')],
    }, AGENT);
    await harness.finish(ROOT, 'WAIT_FOR: kid | the child\nWORKFLOW_RESULT: completed');
    await harness.tick();
    await setStatus(harness, 'New', { assignee: 'w2' });
    await harness.poll();
    assert.equal(statusOf(harness), 'New');
    assert.match(harness.row('T-1').stage, /handoff to w2/);
    assert.ok(harness.row('T-1').claim);
    await harness.suspend('kid');
    await harness.poll();
    assert.equal(statusOf(harness), 'New');
    assert.equal(harness.row('T-1').claim, '');
  });

  it('is known in any letter case and with blanks around it', async () => {
    for (let status of ['new', 'NEW', '  New ']) {
      let harness = await runningRow();
      await setStatus(harness, status);
      await harness.poll();
      assert.equal(statusOf(harness), 'In progress', JSON.stringify(status));
    }
  });

  it('stays while the card cannot be read', async () => {
    let harness = await runningRow();
    let { getCard } = harness.service;
    harness.service.getCard = () => {
      throw new Error('state not readable');
    };
    await setStatus(harness, 'New');
    assert.equal(statusOf(harness), 'New');
    harness.service.getCard = getCard;
    await harness.poll();
    assert.equal(statusOf(harness), 'In progress');
  });

  it('stays while the card holds only the result of an earlier input', async () => {
    let harness = await runningRow();
    harness.dispatcher.status = async () => ({
      state: 'done',
      revision: 0,
    });
    await setStatus(harness, 'New');
    assert.equal(statusOf(harness), 'New');
    assert.ok(harness.alerts.some(alert => alert.reason === 'stale_result'));
  });

  it('gives way to the waiting status when the same question is still open', async () => {
    let harness = await runningRow();
    let question = {
      state: 'waiting',
      kind: 'decision',
      reason: 'Which template?',
      questions: [
        {
          key: 'template',
          text: 'Which template?',
        },
      ],
    };
    harness.dispatcher.status = async () => question;
    await harness.poll();
    assert.equal(statusOf(harness), 'Waiting for user');
    let writes = watchStatusWrites(harness);
    await setStatus(harness, 'New');
    await harness.poll();
    assert.equal(statusOf(harness), 'Waiting for user');
    assert.match(harness.row('T-1').notification, /Which template\?/);
    assert.equal(writes.length, 1);
    assert.equal(harness.alerts.filter(alert => alert.reason === 'task_needs_decision').length, 1);
  });

  for (let [status, kinds] of [[null, []], ['Paused', ['pause']], ['New', []]]) {
    it(`${status ? `keeps "${status}" of the owner` : 'raises no event'} after a stop between the write and the journal`, async () => {
      let harness = await runningRow();
      interceptClaimedStatus(harness, async write => {
        await write();
        throw new Error('stopped');
      });
      harness.editRow('T-1', { status: 'New' });
      await assert.rejects(harness.poll(), /stopped/);
      assert.equal(statusOf(harness), 'In progress');
      assert.equal(entryOf(harness).lastStatus, 'New');
      if (status) harness.editRow('T-1', { status });
      assert.deepEqual(kindsOf(await harness.poll(), await harness.poll()), kinds);
      assert.equal(statusOf(harness), status === 'Paused' ? 'Paused' : 'In progress');
      assert.deepEqual(kindsOf(await setStatus(harness, status === 'Paused' ? 'New' : 'Paused')), [status === 'Paused' ? 'resume' : 'pause']);
    });
  }

  it('is tried once per poll while the sheet refuses the write, and repeated after an unconfirmed one', async () => {
    let harness = await runningRow();
    let tries = 0;
    let { updateRow } = harness.source;
    harness.source.updateRow = async (rowKey, patch, ...rest) => {
      if (patch.status === undefined) return updateRow(rowKey, patch, ...rest);
      tries++;
      throw Object.assign(new Error('refused'), { code: 'row_changed' });
    };
    let polls = [await setStatus(harness, 'New'), await harness.poll()];
    assert.equal(tries, 2);
    assert.deepEqual(kindsOf(...polls), []);
    assert.equal(entryOf(harness).lastStatus, 'New');

    harness.source.updateRow = updateRow;
    interceptClaimedStatus(harness, async (write, call) => {
      throw new WriteUnconfirmedError(createWriteCheck({
        ...call,
        rows: await harness.source.listRows(),
      }));
    });
    await harness.poll();
    assert.equal(statusOf(harness), 'New');
    let writes = watchStatusWrites(harness);
    await harness.poll();
    await harness.poll();
    assert.equal(statusOf(harness), 'In progress');
    assert.equal(writes.length, 1);
  });
});
