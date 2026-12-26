import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { createTrackerHarness } from './fixtures/tracker-main-board.js';
import { cardEvidence } from '../../src/iso/workflow-card-facts.js';
import { registerAmendment, unregisterAmendment } from '../../src/node/tracker-queue/amendments.js';
import { previewPolicy } from '../../src/node/resource-policy/policy-editor.js';
import { LAUNCH_PATHS } from '../../src/node/resource-policy/run-limit-map.js';

const SONNET = 'claude-sonnet-5-5';
const HAIKU = 'claude-haiku-5-5';
const OPUS = 'claude-opus-5-5';

// Run controls of the owner decisions after R6-8, on the TEST path (board harness and an Agent Pool stub):
// an unauthorized model parks the card for a decision, a pause suspends the running stage at a safe
// checkpoint and a resume continues it, a tracker scope amendment goes through the source row, and the
// editor maps the run limits of every launch path.
describe('workflow run controls', () => {
  let configDir;
  let previousConfigPath;
  let harness;
  let poolCalls;

  before(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-controls-config-'));
    previousConfigPath = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_CONFIG_PATH = path.join(configDir, 'agent-portal.json');
  });

  after(() => {
    if (previousConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = previousConfigPath;
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  // Agent Pool answers suspend_task as it does for a running task, and every control call is recorded.
  function recordPoolControls(target) {
    poolCalls = [];
    let requestFromChild = target.pool.proxy.requestFromChild;
    target.pool.proxy.requestFromChild = async (server, method, payload, timeout) => {
      if (['suspend_task', 'finish_task'].includes(payload?.name)) poolCalls.push(payload);
      if (payload?.name === 'suspend_task') {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                taskId: payload.arguments.task_id,
                requested: payload.arguments.release !== true,
              }),
            },
          ],
        };
      }
      return requestFromChild(server, method, payload, timeout);
    };
  }

  async function executing(cardId) {
    harness.readyCard(cardId);
    await harness.service.orchestrateWorkItem({ cardId, force: true });
    await harness.finish(cardId, 'Plan: do the work.\nNEXT_STAGE: execute');
    // The planned card waits in the execute stage's queue; the admission drain starts it.
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    let run = harness.runOf(cardId);
    assert.equal(run.routing.stage, 'execute');
    return run;
  }

  function settleTasks(run, task) {
    return harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, new Map(run.taskIds.map(taskId => [taskId, {
      id: taskId,
      completedAt: harness.clock.value,
      ...task,
    }])));
  }

  it('returns a card whose run Agent Pool stopped on an unauthorized model to the orchestrator, without a retry, and records requested and actual', async () => {
    harness = createBoardHarness();
    let run = await executing('u1');
    let callsBefore = harness.pool.calls.length;
    await settleTasks(run, {
      status: 'error',
      error: 'not authorized',
      routeCheck: {
        checked: true,
        requested: SONNET,
        actual: [OPUS],
        deviations: [],
        unauthorized: [OPUS],
        action: 'stop',
      },
    });
    let card = harness.service.getCard('u1');
    let settled = harness.sg.get(`workflowRuns/${run.id}`);
    assert.equal(settled.status, 'error');
    assert.deepEqual([settled.routeCheck.requested, settled.routeCheck.actual, settled.routeCheck.action], [SONNET, [OPUS], 'stop']);
    assert.equal(card.metadata.escalation.kind, 'rework');
    assert.equal(card.columnId, 'in-progress', 'returned to the orchestrator, which picks another route; the card stays put');
    assert.equal(card.metadata.orchestratorReturns.cause, 'route_stopped');
    assert.equal(Object.values(harness.sg.get('workflowTransitions')).some(event => event.cardId === 'u1'
      && event.sideEffects?.some(effect => effect.channel === 'human_escalated')), false, 'the owner is not asked below the cap');
    assert.match(card.metadata.escalation.lastEscalation.detail, /claude-opus-5-5 where its route requested claude-sonnet-5-5/);
    assert.equal(card.recoveryFlags.includes('needs_resume'), false, 'not resumed like an interruption');
    assert.equal(card.recoveryFlags.includes('needs_audit'), false, 'not audited as finished work');
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    assert.equal(harness.pool.calls.length, callsBefore, 'no retry or rework run');
    let evidence = cardEvidence({
      ...card,
      runs: [settled],
    }).find(item => item.kind === 'routeCheck');
    assert.equal(evidence.ref, `${SONNET} -> ${OPUS}`);
    assert.match(evidence.detail, /stopped, unauthorized/);
  });

  it('records an allowed deviation and lets the card go on', async () => {
    harness = createBoardHarness();
    let run = await executing('d1');
    await settleTasks(run, {
      status: 'completed',
      events: [
        {
          text: 'Done.\nWORKFLOW_RESULT: completed',
        },
      ],
      routeCheck: {
        checked: true,
        requested: SONNET,
        actual: [HAIKU],
        deviations: [HAIKU],
        unauthorized: [],
        action: 'alert',
      },
    });
    let settled = harness.sg.get(`workflowRuns/${run.id}`);
    assert.equal(settled.status, 'completed');
    assert.deepEqual([settled.routeCheck.requested, settled.routeCheck.actual, settled.routeCheck.action], [SONNET, [HAIKU], 'alert']);
    assert.equal(harness.service.getCard('d1').columnId, 'in-progress');
  });

  it('stops new work on pause, suspends the running stage at its checkpoint and continues the session on resume', async t => {
    harness = createBoardHarness();
    recordPoolControls(harness);
    let run = await executing('p1');
    let chatId = harness.service.getCard('p1').entityRefs.chatId;
    let paused = await harness.service.controlWorkItem({ cardId: 'p1', action: 'pause', reason: 'Paused by the owner.' });
    assert.deepEqual(paused.sideEffects.map(effect => [effect.type, effect.status, effect.taskId]), run.taskIds.map(taskId => ['suspend_task', 'requested', taskId]));
    assert.equal(poolCalls.some(call => call.name === 'finish_task'), false, 'a pause does not cut the running tool call off');
    let pausedRun = harness.sg.get(`workflowRuns/${run.id}`);
    assert.equal(pausedRun.status, 'paused');
    assert.equal(pausedRun.suspension.reason, 'Paused by the owner.');
    assert.equal(pausedRun.suspension.reachedAt, null);
    let callsBefore = harness.pool.calls.length;
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    assert.equal(harness.pool.calls.length, callsBefore, 'no new work while paused');
    let pending = cardEvidence({
      runs: [pausedRun],
    }).find(item => item.kind === 'suspension');
    assert.match(pending.detail, /not reached yet/);

    // The run reaches its checkpoint: Agent Pool ends the task with the suspension and its session.
    harness.sg.updateChatSession(chatId, 'session-p1');
    let suspendedTask = {
      status: 'completed',
      events: [
        {
          text: 'Suspended at a safe checkpoint.',
        },
      ],
      suspended: {
        at: harness.clock.value,
        reason: 'Paused by the owner.',
        sessionId: 'session-p1',
      },
    };
    await settleTasks(run, suspendedTask);
    let reached = harness.sg.get(`workflowRuns/${run.id}`);
    assert.equal(reached.status, 'paused', 'the card stays paused until the owner resumes it');
    assert.equal(reached.suspension.sessionId, 'session-p1');
    assert.ok(reached.suspension.reachedAt);
    assert.match(cardEvidence({ runs: [reached] }).find(item => item.kind === 'suspension').detail, /suspended at a safe checkpoint, session session-p1/);
    assert.equal(harness.service.getCard('p1').columnId, 'in-progress', 'a suspended run does not advance the card');

    harness.sg.set(`tasks/${run.taskIds[0]}`, suspendedTask, 'test:checkpoint');
    let scheduler = harness.service.reconcileTick;
    let wake = t.mock.method(scheduler, 'requestTick');
    scheduler.start();
    try {
      assert.equal(wake.mock.callCount(), 0, 'a paused run stays parked across startup');
      let args = { cardId: 'p1', reason: 'Paused by the owner.' };
      harness.service.resumeWorkItem(args);
      harness.service.resumeWorkItem(args);
      assert.equal(wake.mock.callCount(), 1, 'only the first resume needs a reconcile pass');
      scheduler.stop();
      scheduler.start();
      scheduler.start();
      assert.equal(wake.mock.callCount(), 2, 'restart picks up an active checkpoint once');
    } finally {
      scheduler.stop();
    }
    assert.equal(poolCalls.filter(call => call.arguments.release).length, 0, 'a reached checkpoint has nothing to withdraw');
    await settleTasks(run, suspendedTask);
    let stopped = harness.sg.get(`workflowRuns/${run.id}`);
    assert.equal(stopped.status, 'stopped');
    assert.equal(harness.service.getCard('p1').columnId, 'in-progress');
    assert.equal(harness.service.getCard('p1').recoveryFlags.includes('needs_audit'), false);
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    let resumed = harness.pool.calls.at(-1);
    assert.equal(harness.pool.calls.length, callsBefore + 1, 'the stage runs once more');
    assert.equal(resumed.stage, 'execute');
    assert.equal(resumed.chat_id, chatId);
    assert.equal(resumed.session_id, 'session-p1', 'the same session continues');
    assert.match(resumed.prompt, /RESUMING after an owner pause/);
    // R6-11 live: a resumed session read its own earlier "Stop here" refusal as still in force.
    assert.match(resumed.prompt, /the pause is over\. The earlier "Suspended at a safe checkpoint \.\.\. Stop here" refusal in this session no longer applies/);
  });

  // R6-11 live: the pause also paused the card's recovery record, the resume made it a running run and the
  // resumed stage never started.
  it('leaves the recovery record out of a pause, so the resumed stage starts again', async t => {
    harness = createBoardHarness();
    recordPoolControls(harness);
    let run = await executing('p4');
    await harness.service.reconcileWorkflowRecovery({ boardId: harness.board.id, force: true });
    let record = harness.sg.get('workflowRuns/recovery-p4');
    assert.ok(record, 'the recovery reconcile keeps a record of the card');
    await harness.service.controlWorkItem({ cardId: 'p4', action: 'pause', reason: 'Paused by the owner.' });
    assert.equal(harness.sg.get('workflowRuns/recovery-p4').status, record.status);

    let suspendedTask = {
      status: 'completed',
      events: [
        {
          text: 'Suspended at a safe checkpoint.',
        },
      ],
      suspended: {
        at: harness.clock.value,
        reason: 'Paused by the owner.',
        sessionId: 'session-p4',
      },
    };
    await settleTasks(run, suspendedTask);
    let wake = t.mock.method(harness.service.reconcileTick, 'requestTick');
    harness.service.resumeWorkItem({ cardId: 'p4', reason: 'Paused by the owner.' });
    assert.equal(wake.mock.callCount(), 0, 'manual scheduling stays manual');
    assert.equal(harness.sg.get('workflowRuns/recovery-p4').status, record.status);
    await settleTasks(run, suspendedTask);
    let callsBefore = harness.pool.calls.length;
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    assert.equal(harness.pool.calls.length, callsBefore + 1, 'the resumed stage starts');
    assert.equal(harness.pool.calls.at(-1).stage, 'execute');
    assert.match(harness.pool.calls.at(-1).prompt, /RESUMING after an owner pause/, 'the recovery record is not the last attempt');
  });

  it('withdraws a suspension the run has not reached when the owner resumes, and the run goes on', async () => {
    harness = createBoardHarness();
    recordPoolControls(harness);
    let run = await executing('p2');
    await harness.service.controlWorkItem({ cardId: 'p2', action: 'pause', reason: 'Paused by the owner.' });
    harness.service.resumeWorkItem({ cardId: 'p2', reason: 'Paused by the owner.' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(poolCalls.filter(call => call.arguments.release).map(call => call.arguments.task_id), run.taskIds);
    assert.equal(harness.sg.get(`workflowRuns/${run.id}`).status, 'running');
    await settleTasks(run, {
      status: 'completed',
      events: [
        {
          text: 'Done.\nWORKFLOW_RESULT: completed',
        },
      ],
    });
    assert.equal(harness.sg.get(`workflowRuns/${run.id}`).status, 'completed', 'a run that finished without the checkpoint settles as usual');
    assert.equal(harness.service.getCard('p2').columnId, 'in-progress');
  });

  it('amends the scope of a tracker task through its row, holds the stale result for the orchestrator and refuses a stale revision', async () => {
    harness = createTrackerHarness({
      rows: [
        {
          id: 'T-1',
          title: 'Write the page',
          description: 'One page.',
          acceptance: 'The page exists',
        },
      ],
    });
    recordPoolControls(harness);
    let { service } = harness;
    let cardId = 'tracker-t-1';
    await harness.poll();
    await harness.finish(cardId, 'Plan: write one page.\nNEXT_STAGE: execute');
    await service.orchestrateWorkItem({ cardId, force: true });
    let executeRun = harness.runOf(cardId);
    assert.equal(executeRun.inputRevision, 1);
    let controls = service.ownerControls;
    let amend = list => list.actions.find(item => item.action === 'amend_scope');
    assert.equal(amend(controls.list({ cardId }, {})).reason, 'tracker_row_unreachable', 'without its queue the row cannot be amended here');

    registerAmendment(harness.source.id, args => harness.queue.amendInput(args));
    try {
      let preview = await controls.preview({ cardId, action: 'amend_scope', params: { body: 'Two pages.' } }, {});
      assert.equal(preview.available, true);
      assert.equal(preview.effect, 'new_revision');
      assert.deepEqual([preview.source.taskId, preview.source.revision, preview.source.nextRevision], ['T-1', 1, 2]);
      let applied = await controls.apply({
        cardId,
        action: 'amend_scope',
        commandId: 'amend-1',
        expectedVersion: service.getCard(cardId).version,
        params: { body: 'Two pages.' },
        reason: 'owner amendment',
      }, {});
      assert.equal(applied.status, 'row_amended');
      assert.equal(harness.row('T-1').description, 'Two pages.');
      assert.equal(service.getCard(cardId).body, 'One page.', 'the card changes only through the revision path');

      let settled = await harness.settle();
      assert.deepEqual(settled.events, [{ taskId: 'T-1', kind: 'requirement_change', revision: 2 }]);
      let card = service.getCard(cardId);
      assert.equal(card.body, 'Two pages.');
      assert.equal(card.metadata.tracker.revision, 2);
      assert.equal(harness.sg.get(`workflowRuns/${executeRun.id}`).status, 'running', 'the running stage of the old scope is kept for the orchestrator');
      assert.deepEqual(executeRun.taskIds.filter(taskId => poolCalls.some(call => call.name === 'finish_task' && call.arguments.task_id === taskId)), [], 'the board stops no task');

      // A late result of the old revision changes nothing.
      await service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, new Map(executeRun.taskIds.map(taskId => [taskId, {
        id: taskId,
        status: 'completed',
        completedAt: harness.clock.value,
        events: [{ text: 'Wrote one page.\nWORKFLOW_RESULT: completed' }],
      }])));
      let held = service.getCard(cardId);
      assert.notEqual(held.metadata.plan?.runId, executeRun.id, 'no hand-off of the stale result');
      assert.equal(held.columnId, 'in-progress', 'the card stays put');
      assert.ok(held.metadata.orchestratorTurn, 'the orchestrator decides on the stale result');
      let ended = held.metadata.returns.find(item => item.runId === executeRun.id);
      assert.match(ended.detail, /input revision 1; the task is now at revision 2/, 'the return names both revisions');

      // A person edits the row after the preview: the amendment based on the older input is refused.
      harness.editRow('T-1', { acceptance: 'Two pages exist' });
      let stale = await controls.apply({
        cardId,
        action: 'amend_scope',
        commandId: 'amend-2',
        expectedVersion: service.getCard(cardId).version,
        params: { body: 'Three pages.' },
        reason: 'owner amendment',
      }, {});
      assert.equal(stale.status, 'stale_revision');
      assert.equal(harness.row('T-1').description, 'Two pages.', 'nothing was written');
    } finally {
      unregisterAmendment(harness.source.id);
    }
  });

  it('maps the run limits of every launch path, from the process start', () => {
    harness = createBoardHarness();
    let preview = previewPolicy({}, {
      providers: null,
      modelRouting: {
        limits: {
          stages: {
            execute: {
              softSeconds: 900,
              hardSeconds: 1800,
            },
          },
        },
      },
    });
    assert.deepEqual(preview.runLimits.map(row => row.path), LAUNCH_PATHS.map(item => item.path));
    let byPath = Object.fromEntries(preview.runLimits.map(row => [
      row.path,
      row,
    ]));
    assert.deepEqual([byPath.board_execute.softSeconds, byPath.board_execute.hardSeconds, byPath.board_execute.source], [900, 1800, 'stage']);
    for (let path of ['project_orchestrator_turn', 'peer_consultation', 'schedule', 'pipeline_step', 'chat_delegation']) {
      assert.deepEqual([byPath[path].softSeconds, byPath[path].hardSeconds, byPath[path].source], [600, 1200, 'global'], path);
    }
    assert.ok(preview.runLimits.every(row => row.countsFrom === 'process_start'), 'queue waits are not part of a limit');
  });
});

describe('critical run stops', () => {
  let runControls;

  before(async () => {
    runControls = await import('../../src/node/workflow-run-controls.js');
  });

  function runWith(tasks) {
    let run = { taskIds: tasks.map((_, index) => `task-${index}`) };
    return { run, runtimeTasks: new Map(tasks.map((task, index) => [`task-${index}`, task])) };
  }

  it('reads each critical reason from the violation the task record keeps', () => {
    for (let reason of ['auth_mode', 'paid_credits']) {
      let { run, runtimeTasks } = runWith([{ routeViolation: { reason, message: 'Login stop.' } }]);
      let stop = runControls.runtimeCriticalStop(run, runtimeTasks);
      assert.equal(stop.reason, reason);
      assert.equal(stop.message, 'Login stop.');
      assert.equal(stop.check, null);
      let detail = runControls.criticalStopDetail('card-1', stop);
      assert.match(detail, /Agent Pool ended the process of card-1/);
      assert.match(detail, /Login stop\./);
      assert.match(detail, /The process was ended and the run is not retried\. Agents cannot approve this\./);
    }
  });

  it('keeps the model stop text and reads it as a critical stop', () => {
    let check = { checked: true, action: 'stop', requested: 'opus', unauthorized: ['haiku'] };
    let { run, runtimeTasks } = runWith([{ routeCheck: check }]);
    let stop = runControls.runtimeCriticalStop(run, runtimeTasks);
    assert.equal(stop.reason, 'model_unauthorized');
    assert.equal(runControls.criticalStopDetail('card-2', stop), runControls.routeStopDetail('card-2', check));
  });

  it('gives no critical stop to a usage limit, a missing capacity or an ordinary failure', () => {
    let limits = [
      { routeViolation: { reason: 'quota', message: 'Quota used up.' } },
      { routeViolation: { reason: 'cooldown', message: 'Cooldown.' } },
      { error: 'The run failed.', status: 'error' },
      { routeCheck: { checked: true, action: 'continue' } },
    ];
    for (let task of limits) {
      let { run, runtimeTasks } = runWith([task]);
      assert.equal(runControls.runtimeCriticalStop(run, runtimeTasks), null);
    }
  });

  it('reads the last critical violation of a run whose earlier attempt had only a limit', () => {
    let { run, runtimeTasks } = runWith([
      { routeViolation: { reason: 'quota', message: 'Quota used up.' } },
      { routeViolation: { reason: 'paid_credits', message: 'Extra usage.' } },
    ]);
    assert.equal(runControls.runtimeCriticalStop(run, runtimeTasks).reason, 'paid_credits');
  });
});
