// A wait of an orchestrator turn beside a run whose stop is not confirmed: the wait ends with the reason, once.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createTrackerHarness, useMainCoordinator } from './fixtures/tracker-main-board.js';
import { agentPrincipal } from '../../src/node/server/principal.js';
import { OWNER_PAUSE_REASON } from '../../src/node/orchestration/card-pause.js';

const MAIN = 'tracker-t-1';
const HOUR = 3_600_000;
const DONE = 'WORKFLOW_RESULT: completed';
const STOP_BLOCKER = 'Stop requested, not confirmed by Agent Pool: lost';

describe('a wait for work whose stop is not confirmed', () => {
  let harness;

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  async function open() {
    harness = createTrackerHarness({
      rows: [
        {
          id: 'T-1',
          title: 'Layout',
          status: 'New',
        },
      ],
      autoStatuses: ['new'],
      stageField: 'stage',
      queueOptions: {
        eligibleStatuses: ['New'],
      },
    });
    useMainCoordinator(harness, 'shop');
    harness.service.updateWorkflowBoard({
      patch: {
        mode: 'autonomous',
      },
      actor: 'test',
      reason: 'test',
    });
    await harness.poll();
    harness.readyCard('upstream', {
      projectId: 'shop',
      columnId: 'in-progress',
      owner: 'backend-engineer',
    });
    await harness.service.orchestrateWorkItem({
      cardId: 'upstream',
      force: true,
    });
    return harness.runOf('upstream');
  }

  // The end calls are used up and nothing proves that the run has ended.
  function holdRun(run) {
    let at = harness.clock.value;
    harness.sg.merge(`workflowRuns/${run.id}`, {
      stopRequest: {
        action: 'lost',
        at,
        state: 'unconfirmed',
        taskIds: run.taskIds,
        error: 'lost',
        processes: [],
        calls: 3,
        lastCallAt: at,
      },
    }, 'test');
    harness.clock.value += HOUR;
  }

  async function tick(count = 1) {
    let filter = {
      boardId: harness.board.id,
    };
    for (let pass = 0; pass < count; pass++) {
      await harness.service.reconcileWorkflowRuntimeTasks(filter, new Map(), {
        drive: true,
      });
      await harness.service.reconcileWorkflowEscalations(filter);
      await harness.service.drainWorkflowQueue(harness.board.id, {});
    }
    await harness.poll();
  }

  let turns = () => harness.service.getRunsForCard(MAIN).length;
  let main = () => harness.service.getCard(MAIN);

  it('wakes the waiting orchestrator once with the reason, and takes no second wait for the held run', async () => {
    let run = await open();
    await harness.finish(MAIN, `WAIT_FOR: ${run.id} | Review the artifact\n${DONE}`);
    assert.equal(main().metadata.orchestratorWait.operation.id, run.id);
    holdRun(run);
    await tick(3);
    assert.equal(turns(), 2);
    assert.match(harness.pool.calls.at(-1).prompt, new RegExp(`${run.id} is held\\. .*\\n.*its end cannot be checked`));
    assert.equal(main().metadata.orchestratorWait, undefined);

    await harness.finish(MAIN, `WAIT_FOR: ${run.id} | Review the artifact\n${DONE}`);
    await tick(3);
    assert.equal(turns(), 2, 'the same hold starts no further turn');
    assert.match(main().metadata.orchestratorBlock.detail, /its end cannot be checked/);
  });

  for (let recoveryFlags of [[], ['blocked']]) {
    it(`waits for the card of a held run ${recoveryFlags.length ? 'after' : 'before'} the recovery pass has marked it`, async () => {
      let run = await open();
      holdRun(run);
      harness.sg.merge('workflowCards/upstream', {
        blockers: [STOP_BLOCKER],
        recoveryFlags,
      }, 'test');
      await harness.finish(MAIN, `WAIT_FOR: upstream | Review the artifact\n${DONE}`);
      assert.equal(main().metadata.orchestratorBlock, undefined);
      assert.deepEqual(main().dependsOn.map(edge => edge.cardId), ['upstream']);
    });
  }

  it('wakes MAIN for a lost check while a child card is open, instead of a stop that hides the news of the child', async () => {
    await open();
    await harness.service.decomposeWorkItem({
      cardId: MAIN,
      childColumnId: 'ready',
      childItems: [
        {
          id: 'part',
          title: 'Part',
          projectId: 'shop',
          owner: 'orchestrator',
          acceptanceCriteria: ['Done'],
        },
      ],
    }, {
      principal: agentPrincipal({
        slug: 'orchestrator',
      }),
    });
    let [delegatedBy] = harness.runOf(MAIN).taskIds;
    harness.sg.set('tasks/check', {
      delegatedBy,
      status: 'running',
    });
    await harness.finish(MAIN, `WAIT_FOR: check | Measure the page\n${DONE}`);
    assert.equal(main().metadata.orchestratorWait.operation.id, 'check');
    harness.sg.merge('tasks/check', {
      status: 'done',
      suspended: {
        at: 1,
      },
    }, 'test');
    await tick(3);
    assert.equal(main().metadata.orchestratorBlock, undefined);
    assert.equal(turns(), 2);
    let [prompt] = harness.pool.calls.map(call => call.prompt).filter(text => text.includes('Worker suspended'));
    assert.match(prompt, /Worker suspended at its checkpoint\. Measure the page\. Reconcile task check/);
  });

  it('refuses a wait for a card a person paused beside the open stop, and names the pause', async () => {
    let run = await open();
    holdRun(run);
    harness.sg.merge('workflowCards/upstream', {
      blockers: [
        STOP_BLOCKER,
        OWNER_PAUSE_REASON,
      ],
    }, 'test');
    await harness.finish(MAIN, `WAIT_FOR: upstream | Review the artifact\n${DONE}`);
    assert.deepEqual(main().dependsOn, []);
    assert.ok(main().metadata.orchestratorBlock.detail.includes(OWNER_PAUSE_REASON));
  });
});
