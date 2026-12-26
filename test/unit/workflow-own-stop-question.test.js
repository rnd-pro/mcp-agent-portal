import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { readProcessIdentity } from '../../packages/agent-pool-mcp/src/operations/process-identity.js';
import { derivePrincipal } from '../../src/node/server/principal.js';
import { cardStatus } from '../../src/node/tracker-queue/board-progress.js';

const HOUR_MS = 60 * 60 * 1000;
const PASS_MS = 61_000;
const RUNNING_RUN_STATUSES = new Set(['running', 'requested']);

function newTaskIdsOf(run, runs) {
  return runs.flatMap(item => item.taskIds).filter(taskId => !run.taskIds.includes(taskId));
}

describe('owner question for the unproven stop of MAIN\'s own run', () => {
  let harness;
  let children = [];

  afterEach(async () => {
    for (let child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
    }
    children = [];
    await harness.close();
    harness.remove();
  });

  function answerTaskEnd() {
    let requestFromChild = harness.pool.proxy.requestFromChild;
    harness.pool.proxy.requestFromChild = async (server, method, payload, timeout) => {
      if (['finish_task', 'cancel_task'].includes(payload?.name)) {
        return { content: [{ type: 'text', text: '{}' }], structuredContent: { stop: { ended: false, reason: 'no answer', processes: [] } } };
      }
      return requestFromChild(server, method, payload, timeout);
    };
  }

  async function spawnChild() {
    let child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.push(child);
    for (let attempt = 0; attempt < 50 && !readProcessIdentity(child.pid); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(readProcessIdentity(child.pid), 'the child process has a recorded identity');
    return child;
  }

  async function runningMain(cardId) {
    harness.readyCard(cardId, { projectId: undefined, metadata: { mainRequest: true } });
    await harness.service.orchestrateWorkItem({ cardId, force: true });
    let mainCard = { ...harness.sg.get(`workflowCards/${cardId}`) };
    delete mainCard.projectId;
    harness.sg.commit([{
      op: 'set',
      path: `workflowCards/${cardId}`,
      value: { ...mainCard, metadata: { ...mainCard.metadata, mainRequest: true } },
    }]);
    let run = harness.runOf(cardId);
    harness.sg.commit([{
      op: 'set',
      path: `workflowRuns/${run.id}`,
      value: { ...run, routing: { ...run.routing, limits: { ...(run.routing?.limits ?? {}), hardSeconds: 60 } } },
    }]);
    assert.ok(harness.runOf(cardId).taskIds.length > 0, 'the run has a task');
    return harness.runOf(cardId);
  }

  // An execute run of a card that no MAIN card stands above.
  async function runningAlone(cardId) {
    harness.readyCard(cardId);
    await harness.service.orchestrateWorkItem({ cardId, force: true });
    await harness.finish(cardId, 'Plan: do the work.\nNEXT_STAGE: execute');
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    let run = harness.runOf(cardId);
    harness.sg.merge(`workflowRuns/${run.id}`, { routing: { ...run.routing, limits: { ...run.routing?.limits, hardSeconds: 60 } } }, 'test');
    return harness.runOf(cardId);
  }

  async function silentPass(run, pid) {
    let tasks = new Map(run.taskIds.map(taskId => [taskId, { id: taskId, status: 'running', pid }]));
    await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, tasks, { drive: true });
    await harness.service.reconcileWorkflowRecovery({ boardId: harness.board.id });
    await harness.service.drainWorkflowQueue(harness.board.id, {});
  }

  function runsOf(cardId) {
    return Object.values(harness.sg.get('workflowRuns') ?? {}).filter(item => item.cardId === cardId);
  }

  function questionsOf(cardId) {
    return Object.values(harness.sg.get('workflowTransitions') ?? {})
      .filter(event => event.cardId === cardId && event.eventType === 'escalation' && event.sideEffects?.[0]?.kind === 'needs_human')
      .length;
  }

  function newTaskIds(cardId, run) {
    return newTaskIdsOf(run, runsOf(cardId));
  }

  function stoppedRunOf(cardId) {
    return runsOf(cardId).find(item => item.stopRequest) ?? null;
  }

  function cardOf(cardId) {
    return harness.sg.get(`workflowCards/${cardId}`);
  }

  async function passesFor(run, pid, { minutes = 0, hours = 0 }) {
    for (let pass = 0; pass < minutes; pass += 1) {
      harness.clock.value += PASS_MS;
      await silentPass(run, pid);
    }
    for (let pass = 0; pass < hours; pass += 1) {
      harness.clock.value += HOUR_MS;
      await silentPass(run, pid);
    }
  }

  function assertQuestionOpen(cardId, run) {
    let card = cardOf(cardId);
    assert.equal(card.metadata.escalation?.kind, 'needs_human', 'the question stays open');
    assert.equal(card.columnId, 'needs-decision', 'the card stays parked in the decision column');
    assert.equal(questionsOf(cardId), 1, 'exactly one question');
    assert.equal(stoppedRunOf(cardId)?.stopRequest?.state, 'unconfirmed', 'the stop is unconfirmed');
    assert.deepEqual(newTaskIds(cardId, run), [], 'no second process');
    assert.equal(runsOf(cardId).filter(item => item.id !== run.id && RUNNING_RUN_STATUSES.has(item.status)).length, 0, 'no second running run');
  }

  it('asks the owner once while a live process keeps the run unproven, and parks the card', async () => {
    harness = createBoardHarness();
    answerTaskEnd();
    let run = await runningMain('own-stop');
    let child = await spawnChild();
    for (let pass = 0; pass < 4; pass += 1) {
      harness.clock.value += PASS_MS + (pass === 0 ? 10 * HOUR_MS : 0);
      await silentPass(run, child.pid);
    }
    let stop = stoppedRunOf('own-stop').stopRequest;
    assert.equal(stop?.action, 'lost');
    assert.equal(stop?.state, 'unconfirmed');
    assert.equal(stop?.calls, 3);
    let card = cardOf('own-stop');
    assert.equal(card.metadata.escalation?.kind, 'needs_human', 'the owner is asked');
    assert.equal(
      card.metadata.escalation.detail,
      `Run ${run.id} of this task was asked to stop and its end is not confirmed (process ${child.pid}). No second process is started; work goes on by itself once the process has ended. The number can belong to another program by now: end the process on the computer only if it is still the program of this run, then reply here. Or cancel the task.`,
    );
    assert.equal(card.metadata.ownerHoldQuestion.key, `stop:${run.id}:${stop.at}`);
    assert.equal(card.columnId, 'needs-decision', 'the card is parked in the decision column');
    assert.ok(card.recoveryFlags?.includes('blocked'), 'the board blocker is present in the real order of passes');
    let asked = questionsOf('own-stop');
    assert.equal(asked, 1);
    for (let pass = 0; pass < 3; pass += 1) {
      harness.clock.value += PASS_MS;
      await silentPass(run, child.pid);
    }
    assert.equal(questionsOf('own-stop'), 1, 'exactly one question over several passes');
    assert.equal(['running', 'requested'].includes(stoppedRunOf('own-stop').status), true, 'the process is still live');
    assert.equal(stoppedRunOf('own-stop').stopRequest.state, 'unconfirmed');
    assert.deepEqual(newTaskIds('own-stop', run), [], 'no second process: no task beyond the first run');
    assert.equal(runsOf('own-stop').filter(item => item.id !== run.id && RUNNING_RUN_STATUSES.has(item.status)).length, 0, 'no second running run');
    child.kill('SIGKILL');
    await once(child, 'exit');
  });

  it('withdraws the question and resumes at most once after the process has ended', async () => {
    harness = createBoardHarness();
    answerTaskEnd();
    let run = await runningMain('own-ended');
    let child = await spawnChild();
    let runCount = runsOf('own-ended').length;
    for (let pass = 0; pass < 4; pass += 1) {
      harness.clock.value += PASS_MS + (pass === 0 ? 10 * HOUR_MS : 0);
      await silentPass(run, child.pid);
    }
    assert.equal(cardOf('own-ended').metadata.escalation?.kind, 'needs_human');
    assert.equal(questionsOf('own-ended'), 1);
    child.kill('SIGKILL');
    await once(child, 'exit');
    harness.clock.value += PASS_MS;
    await silentPass(run, child.pid);
    await silentPass(run, child.pid);
    let card = cardOf('own-ended');
    assert.equal(card.metadata.escalation?.kind === 'needs_human' && /not confirmed/.test(card.metadata.escalation.detail ?? ''), false, 'the question is withdrawn');
    assert.equal(card.columnId, 'ready', 'the card is back in its column');
    assert.equal(card.blockers?.some(item => /not confirmed/.test(item)) ?? false, false, 'the stop blocker is gone');
    assert.equal(card.recoveryFlags?.includes('blocked') ?? false, false, 'no blocked flag survives the next recovery pass');
    let added = runsOf('own-ended').length - runCount;
    assert.ok(added >= 0 && added <= 1, `at most one resume, got ${added}`);
  });

  it('leaves the flag to the recovery pass when the process ends before anyone is asked', async () => {
    harness = createBoardHarness();
    answerTaskEnd();
    let run = await runningMain('own-early');
    let child = await spawnChild();
    harness.clock.value += PASS_MS + 10 * HOUR_MS;
    await silentPass(run, child.pid);
    assert.equal(questionsOf('own-early'), 0, 'nobody is asked yet');
    assert.ok(cardOf('own-early').blockers.length > 0);
    assert.ok(cardOf('own-early').recoveryFlags.includes('blocked'));
    child.kill('SIGKILL');
    await once(child, 'exit');
    harness.clock.value += PASS_MS;
    let tasks = new Map(run.taskIds.map(taskId => [taskId, { id: taskId, status: 'running', pid: child.pid }]));
    await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, tasks, { drive: false });
    assert.equal(stoppedRunOf('own-early'), null, 'the lost run is settled');
    assert.deepEqual(cardOf('own-early').blockers, []);
    assert.ok(cardOf('own-early').recoveryFlags.includes('blocked'), 'no reply released it');
  });

  it('asks nothing while the owner has paused the card', async () => {
    harness = createBoardHarness();
    answerTaskEnd();
    let run = await runningMain('own-paused');
    let child = await spawnChild();
    harness.clock.value += PASS_MS + 10 * HOUR_MS;
    await silentPass(run, child.pid);
    assert.ok(stoppedRunOf('own-paused'), 'the stop has been requested before the pause');
    await harness.service.controlWorkItem({ cardId: 'own-paused', action: 'pause', reason: 'Paused by the owner.' });
    for (let pass = 0; pass < 3; pass += 1) {
      harness.clock.value += PASS_MS;
      await silentPass(run, child.pid);
    }
    assert.equal(questionsOf('own-paused'), 0, 'no question while paused');
    assert.notEqual(cardOf('own-paused').metadata.escalation?.kind, 'needs_human');
    assert.ok(cardOf('own-paused').recoveryFlags.includes('blocked'), 'the owner pause stays on the card');
    child.kill('SIGKILL');
    await once(child, 'exit');
  });

  it('asks again for a second unproven run on the same card, under its own key', async () => {
    harness = createBoardHarness();
    answerTaskEnd();
    let run = await runningMain('own-second');
    let child = await spawnChild();
    for (let pass = 0; pass < 4; pass += 1) {
      harness.clock.value += PASS_MS + (pass === 0 ? 10 * HOUR_MS : 0);
      await silentPass(run, child.pid);
    }
    let first = cardOf('own-second').metadata.ownerHoldQuestion;
    assert.equal(first?.runId, run.id);
    child.kill('SIGKILL');
    await once(child, 'exit');
    harness.clock.value += PASS_MS;
    await silentPass(run, child.pid);
    let second = await spawnChild();
    let stoppedAt = harness.clock.value;
    let secondRun = { ...harness.runOf('own-second'), id: 'run-own-second-2', status: 'running', stopRequest: {
      action: 'lost',
      at: stoppedAt,
      state: 'unconfirmed',
      taskIds: harness.runOf('own-second').taskIds,
      error: 'Agent Pool could not confirm the end: no answer.',
      processes: [{ pid: second.pid, startedAt: 0, name: 'node', state: 'alive' }],
      calls: 3,
      lastCallAt: stoppedAt,
    } };
    harness.sg.commit([{ op: 'set', path: `workflowRuns/${secondRun.id}`, value: secondRun }]);
    harness.clock.value += 10 * HOUR_MS;
    await silentPass(secondRun, second.pid);
    let card = cardOf('own-second');
    assert.equal(card.metadata.ownerHoldQuestion?.key, `stop:${secondRun.id}:${stoppedAt}`, 'the second run is asked about under its own key');
    assert.equal(questionsOf('own-second'), 2, 'one question per unproven run');
    second.kill('SIGKILL');
    await once(second, 'exit');
  });

  // An interrupted run with no recorded process has no end to wait for. Only a person's answer releases it.
  const NO_PROCESS_TEXT = (runId) => `Run ${runId} of this task was interrupted and no process was recorded for it, so its end cannot be checked. No second process is started. If no process of this run is running on the computer any more, reply here: your reply confirms this and the work goes on. Or cancel the task.`;

  function answerTaskEndWith(answer) {
    let requestFromChild = harness.pool.proxy.requestFromChild;
    harness.pool.proxy.requestFromChild = async (server, method, payload, timeout) => {
      if (['finish_task', 'cancel_task'].includes(payload?.name)) return answer(payload);
      return requestFromChild(server, method, payload, timeout);
    };
  }

  const TASK_NOT_FOUND = () => ({
    isError: true,
    content: [{ type: 'text', text: '❌ Task not found' }],
    structuredContent: { stop: { ended: false, reason: 'task_not_found', processes: [] } },
  });

  async function silentlyLostWithoutProcess(cardId) {
    let run = await runningMain(cardId);
    for (let pass = 0; pass < 4; pass += 1) {
      harness.clock.value += PASS_MS + (pass === 0 ? 10 * HOUR_MS : 0);
      await silentPass(run, null);
    }
    return run;
  }

  it('asks once with the no-process text, releases on the owner reply and resumes exactly once', async () => {
    harness = createBoardHarness();
    answerTaskEnd();
    let run = await silentlyLostWithoutProcess('own-no-process');
    let stop = stoppedRunOf('own-no-process').stopRequest;
    assert.equal(stop.action, 'lost');
    assert.deepEqual(stop.processes, [], 'no process is recorded');
    let card = cardOf('own-no-process');
    assert.equal(card.metadata.escalation?.kind, 'needs_human', 'the owner is asked');
    assert.equal(card.metadata.escalation.detail, NO_PROCESS_TEXT(run.id), 'the no-process text is shown');
    assert.equal(questionsOf('own-no-process'), 1);
    harness.service.replyToCard({ cardId: 'own-no-process', body: 'No process of this run is running any more.' });
    assert.ok(stoppedRunOf('own-no-process').stopRequest.released, 'the owner reply releases the hold');
    for (let pass = 0; pass < 3; pass += 1) {
      harness.clock.value += PASS_MS;
      await silentPass(run, null);
    }
    assert.equal(stoppedRunOf('own-no-process'), null, 'the released request settles through the lost-run path');
    assert.equal(harness.sg.get(`workflowRuns/${run.id}`).lostReason, 'quiet', 'the run ends with its error');
    let started = () => runsOf('own-no-process').filter(item => item.id !== run.id && item.status !== 'recovery_detected');
    let [resumed, ...others] = started();
    assert.equal(resumed?.status, 'running', 'the board starts the resume run by itself');
    assert.deepEqual(others, [], 'exactly one resume run is started');
    let delegated = harness.pool.calls.length;
    await harness.service.orchestrateWorkItem({ cardId: 'own-no-process', force: true }).catch(() => null);
    assert.deepEqual(started().map(item => item.id), [resumed.id], 'a manual start adds no second run');
    assert.equal(harness.pool.calls.length, delegated, 'a manual start adds no second task');
    assert.equal(questionsOf('own-no-process'), 1, 'no second question over the passes that follow');
  });

  let holds = {
    'a pause': cardId => harness.service.controlWorkItem({ cardId, action: 'pause', reason: 'Paused by the owner.' }),
    'another blocker': cardId => {
      harness.sg.merge(`workflowCards/${cardId}`, { blockers: [...cardOf(cardId).blockers, 'Waits for a key.'] }, 'test');
    },
    'a hold of the orchestrator': cardId => {
      harness.sg.merge(`workflowCards/${cardId}`, {
        metadata: { ...cardOf(cardId).metadata, orchestratorBlock: { cause: 'route_stopped', at: harness.clock.value, detail: 'The route stopped.' } },
      }, 'test');
    },
    'a new question': cardId => {
      let question = { kind: 'needs_human', detail: 'Which color?', at: harness.clock.value };
      harness.sg.merge(`workflowCards/${cardId}`, {
        metadata: { ...cardOf(cardId).metadata, escalation: { lastEscalation: question, firstAt: question.at, lastAt: question.at, attemptCount: 0, history: [question] } },
      }, 'test');
    },
  };
  for (let [name, hold] of Object.entries(holds)) {
    it(`keeps a MAIN card held by ${name} after the reply released the lost run`, async () => {
      harness = createBoardHarness();
      answerTaskEnd();
      let run = await silentlyLostWithoutProcess('own-held');
      assert.ok(cardOf('own-held').recoveryFlags.includes('blocked'));
      harness.service.replyToCard({ cardId: 'own-held', body: 'No process of this run is running any more.' });
      assert.ok(stoppedRunOf('own-held').stopRequest.released);
      await hold('own-held');
      let delegated = harness.pool.calls.length;
      for (let pass = 0; pass < 3; pass += 1) {
        harness.clock.value += PASS_MS;
        await silentPass(run, null);
      }
      assert.ok(cardOf('own-held').recoveryFlags.includes('blocked'), 'the flag stays');
      assert.equal(harness.pool.calls.length, delegated, 'no run starts');
    });
  }

  it('asks once for a held card without a MAIN card, and goes on after the reply', async () => {
    harness = createBoardHarness();
    answerTaskEnd();
    let run = await runningAlone('alone');
    for (let pass = 0; pass < 8; pass += 1) {
      harness.clock.value += PASS_MS + (pass === 0 ? 10 * HOUR_MS : 0);
      await silentPass(run, null);
    }
    assert.equal(questionsOf('alone'), 1, 'exactly one question');
    assert.equal(cardOf('alone').columnId, 'needs-decision');
    assert.equal(cardOf('alone').metadata.escalation.detail, NO_PROCESS_TEXT(run.id));
    harness.service.replyToCard({ cardId: 'alone', body: 'No process of this run is running any more.' });
    assert.ok(stoppedRunOf('alone').stopRequest.released, 'the reply releases the hold');
    harness.clock.value += PASS_MS;
    await silentPass(run, null);
    assert.equal(stoppedRunOf('alone'), null);
    assert.equal(cardOf('alone').metadata.escalation?.kind === 'needs_human', false);
    assert.equal(questionsOf('alone'), 1);
    harness.clock.value += PASS_MS;
    await silentPass(run, null);
    assert.equal(harness.runOf('alone').status, 'running', 'the work goes on by itself');
  });

  it('withdraws the question of a card without a MAIN card when the process has ended', async () => {
    harness = createBoardHarness();
    answerTaskEnd();
    let run = await runningAlone('alone-ended');
    let { columnId } = cardOf('alone-ended');
    let child = await spawnChild();
    for (let pass = 0; pass < 6; pass += 1) {
      harness.clock.value += PASS_MS + (pass === 0 ? 10 * HOUR_MS : 0);
      await silentPass(run, child.pid);
    }
    assert.equal(questionsOf('alone-ended'), 1);
    assert.equal(cardOf('alone-ended').columnId, 'needs-decision');
    child.kill('SIGKILL');
    await once(child, 'exit');
    harness.clock.value += PASS_MS;
    await silentPass(run, child.pid);
    await silentPass(run, child.pid);
    let card = cardOf('alone-ended');
    assert.equal(card.metadata.escalation?.kind === 'needs_human', false);
    assert.equal(questionsOf('alone-ended'), 1);
    assert.equal(card.columnId, columnId, 'the card is back in its column');
    assert.equal(harness.runOf('alone-ended').status, 'running', 'the work goes on by itself');
  });

  it('keeps the hold and asks again when a process becomes known after the release', async () => {
    harness = createBoardHarness();
    answerTaskEnd();
    let run = await silentlyLostWithoutProcess('own-late-process');
    harness.service.replyToCard({ cardId: 'own-late-process', body: 'No process of this run is running any more.' });
    let oldKey = cardOf('own-late-process').metadata.ownerHoldQuestion?.key ?? null;
    let released = stoppedRunOf('own-late-process');
    let child = await spawnChild();
    harness.sg.commit([{
      op: 'set',
      path: `workflowRuns/${released.id}`,
      value: { ...released, workerProcesses: [{ pid: child.pid, startedAt: 0, name: 'node', state: 'alive' }] },
    }]);
    let runCount = runsOf('own-late-process').length;
    harness.clock.value += PASS_MS;
    await silentPass(run, child.pid);
    let held = stoppedRunOf('own-late-process');
    assert.ok(held, 'the run stays held');
    assert.equal(held.stopRequest.released, null, 'the release is taken back');
    assert.equal(runsOf('own-late-process').length, runCount, 'no run starts beside the living process');
    let asked = questionsOf('own-late-process');
    for (let pass = 0; pass < 3; pass += 1) {
      harness.clock.value += PASS_MS;
      await silentPass(run, child.pid);
    }
    let again = stoppedRunOf('own-late-process');
    assert.equal(cardOf('own-late-process').metadata.ownerHoldQuestion?.key, `stop:${again.id}:${again.stopRequest.at}`, 'the question carries the new key');
    assert.notEqual(`stop:${again.id}:${again.stopRequest.at}`, oldKey, 'the new key differs from the released one');
    assert.equal(questionsOf('own-late-process'), asked, 'no further question on later passes: one under the new key');
    child.kill('SIGKILL');
    await once(child, 'exit');
  });

  it('keeps a reply from the agent as a comment that releases nothing', async () => {
    harness = createBoardHarness();
    answerTaskEnd();
    let run = await silentlyLostWithoutProcess('own-agent-reply');
    let agent = derivePrincipal({ channel: 'mcp', verifiedSlug: 'agent-reviewer', label: 'agent-reviewer' });
    harness.service.replyToCard({ cardId: 'own-agent-reply', body: 'The process is gone.' }, { principal: agent });
    assert.equal(stoppedRunOf('own-agent-reply').stopRequest.released, null, 'an agent reply releases nothing');
    assert.equal(cardOf('own-agent-reply').metadata.escalation?.kind, 'needs_human', 'the question stays open');
    assert.ok(run.id);
  });

  it('settles a run with no recorded process when the owner cancels and Agent Pool holds no such task', async () => {
    harness = createBoardHarness();
    answerTaskEndWith(TASK_NOT_FOUND);
    await silentlyLostWithoutProcess('own-cancel-settled');
    assert.ok(stoppedRunOf('own-cancel-settled'), 'the run is held before the cancel');
    await harness.service.controlWorkItem({ cardId: 'own-cancel-settled', action: 'cancel', reason: 'Cancelled by the owner.' });
    let settled = runsOf('own-cancel-settled').find(item => item.cardId === 'own-cancel-settled' && item.status === 'cancelled');
    assert.ok(settled, 'the run is cancelled');
    assert.equal(stoppedRunOf('own-cancel-settled'), null, 'no stop request is left open');
    assert.equal(cardOf('own-cancel-settled').blockers?.some(item => /not confirmed/.test(item)) ?? false, false, 'the blocker is gone');
  });

  it('keeps a cancel with Agent Pool unreachable unconfirmed, with the first stamp and no second question', async () => {
    harness = createBoardHarness();
    answerTaskEnd();
    let run = await silentlyLostWithoutProcess('own-unreachable');
    let first = stoppedRunOf('own-unreachable').stopRequest.at;
    assert.equal(questionsOf('own-unreachable'), 1);
    answerTaskEndWith(() => {
      throw new Error('Agent Pool is unreachable.');
    });
    await harness.service.controlWorkItem({ cardId: 'own-unreachable', action: 'cancel', reason: 'Cancelled by the owner.' });
    let request = stoppedRunOf('own-unreachable').stopRequest;
    assert.equal(request.state, 'unconfirmed', 'an unreachable pool leaves the stop unconfirmed');
    assert.equal(request.at, first, 'the first stamp is kept');
    assert.equal(questionsOf('own-unreachable'), 1, 'no second question for the same run');
    await passesFor(run, undefined, { minutes: 30, hours: 24 });
    assertQuestionOpen('own-unreachable', run);
    await harness.service.controlWorkItem({ cardId: 'own-unreachable', action: 'stop', reason: 'Stopped by the owner.' });
    assertQuestionOpen('own-unreachable', run);
    await passesFor(run, undefined, { minutes: 30, hours: 24 });
    assertQuestionOpen('own-unreachable', run);
    harness.service.replyToCard({ cardId: 'own-unreachable', body: 'No process of this run is running any more.' });
    await passesFor(run, undefined, { minutes: 2 });
    assert.equal(stoppedRunOf('own-unreachable'), null, 'the owner reply settles the held run');
    assert.equal(questionsOf('own-unreachable'), 1, 'no second question after the reply');
    assert.equal(runsOf('own-unreachable').filter(item => RUNNING_RUN_STATUSES.has(item.status)).length, 0, 'no run restarts');
  });

  it('keeps one open question through a failed cancel and a failed stop until the living process ends', async () => {
    harness = createBoardHarness();
    answerTaskEnd();
    let run = await runningMain('own-failed-stops');
    let child = await spawnChild();
    for (let pass = 0; pass < 4; pass += 1) {
      harness.clock.value += PASS_MS + (pass === 0 ? 10 * HOUR_MS : 0);
      await silentPass(run, child.pid);
    }
    assertQuestionOpen('own-failed-stops', run);
    harness.clock.value += 3 * 60_000;
    await harness.service.controlWorkItem({ cardId: 'own-failed-stops', action: 'cancel', reason: 'Cancelled by the owner.' });
    assertQuestionOpen('own-failed-stops', run);
    await harness.service.controlWorkItem({ cardId: 'own-failed-stops', action: 'stop', reason: 'Stopped by the owner.' });
    assertQuestionOpen('own-failed-stops', run);
    await passesFor(run, child.pid, { minutes: 30, hours: 24 });
    assertQuestionOpen('own-failed-stops', run);
    let report = cardStatus(harness.service, cardOf('own-failed-stops'), { id: 'needs-decision', title: 'Needs decision' }).report;
    assert.equal(report.kind, 'decision', 'the MAIN report asks the person, not a run error');
    assert.equal(report.reason, cardOf('own-failed-stops').metadata.escalation.detail, 'the report carries the question text');
    child.kill('SIGKILL');
    await once(child, 'exit');
    await passesFor(run, child.pid, { minutes: 2 });
    assert.notEqual(cardOf('own-failed-stops').metadata.escalation?.kind, 'needs_human', 'the question is withdrawn');
    assert.equal(stoppedRunOf('own-failed-stops'), null, 'the stop is settled');
    assert.equal(questionsOf('own-failed-stops'), 1, 'no new question after the process ended');
    assert.equal(runsOf('own-failed-stops').filter(item => RUNNING_RUN_STATUSES.has(item.status)).length, 0, 'no run restarts');
  });

  it('keeps a cancel unconfirmed while only the task record knows the living process', async () => {
    harness = createBoardHarness();
    answerTaskEndWith(TASK_NOT_FOUND);
    let run = await runningMain('own-task-record-pid');
    let child = await spawnChild();
    harness.sg.commit([{
      op: 'set',
      path: `tasks/${run.taskIds[0]}`,
      value: { id: run.taskIds[0], status: 'running', pid: child.pid },
    }]);
    await harness.service.controlWorkItem({ cardId: 'own-task-record-pid', action: 'cancel', reason: 'Cancelled by the owner.' });
    let held = harness.sg.get(`workflowRuns/${run.id}`);
    assert.notEqual(held.status, 'cancelled', 'the run is not cancelled while its process lives');
    assert.equal(held.stopRequest.state, 'unconfirmed', 'the stop is unconfirmed');
    assert.ok(held.workerProcesses.some(item => item.pid === child.pid), 'the task-record pid is kept on the run');
    await passesFor(run, child.pid, { minutes: 3 });
    assert.equal(runsOf('own-task-record-pid').filter(item => RUNNING_RUN_STATUSES.has(item.status) && item.id !== run.id).length, 0, 'no new run on later ticks');
    assert.equal(harness.sg.get(`workflowRuns/${run.id}`).status, held.status, 'the run stays held');
    child.kill('SIGKILL');
    await once(child, 'exit');
    await passesFor(run, undefined, { minutes: 2 });
    assert.equal(harness.sg.get(`workflowRuns/${run.id}`).status, 'cancelled', 'the run is cancelled after the process ended');
  });

  it('keeps a reply released to nothing while a living process is recorded, and starts no run', async () => {
    harness = createBoardHarness();
    answerTaskEnd();
    let run = await runningMain('own-reply-living');
    let child = await spawnChild();
    for (let pass = 0; pass < 4; pass += 1) {
      harness.clock.value += PASS_MS + (pass === 0 ? 10 * HOUR_MS : 0);
      await silentPass(run, child.pid);
    }
    let runCount = runsOf('own-reply-living').length;
    harness.service.replyToCard({ cardId: 'own-reply-living', body: 'It is still running.' });
    assert.equal(stoppedRunOf('own-reply-living').stopRequest.released ?? null, null, 'a reply while a process lives releases nothing');
    harness.clock.value += PASS_MS;
    await silentPass(run, child.pid);
    assert.equal(runsOf('own-reply-living').length, runCount, 'no run starts beside the living process');
    assert.ok(stoppedRunOf('own-reply-living'), 'the run stays held');
    child.kill('SIGKILL');
    await once(child, 'exit');
    harness.clock.value += PASS_MS;
    await silentPass(run, child.pid);
    await silentPass(run, child.pid);
    assert.equal(stoppedRunOf('own-reply-living'), null, 'the process ended and the stop is settled');
    await harness.service.orchestrateWorkItem({ cardId: 'own-reply-living', force: true });
    assert.equal(runsOf('own-reply-living').length - runCount, 1, 'after its end, exactly one resume');
  });

  it('keeps a task_not_found answer unconfirmed while a process is recorded for the run', async () => {
    harness = createBoardHarness();
    answerTaskEnd();
    let run = await runningMain('own-live-child');
    let child = await spawnChild();
    for (let pass = 0; pass < 4; pass += 1) {
      harness.clock.value += PASS_MS + (pass === 0 ? 10 * HOUR_MS : 0);
      await silentPass(run, child.pid);
    }
    assert.ok(stoppedRunOf('own-live-child'), 'the run is held with its process recorded');
    answerTaskEndWith(TASK_NOT_FOUND);
    await harness.service.controlWorkItem({ cardId: 'own-live-child', action: 'cancel', reason: 'Cancelled by the owner.' });
    let request = stoppedRunOf('own-live-child').stopRequest;
    assert.equal(request.state, 'unconfirmed', 'a living recorded process keeps the stop unconfirmed');
    assert.ok(request.processes.some(item => item.pid === child.pid), 'the living process stays recorded');
    assert.equal(harness.sg.get(`workflowRuns/${run.id}`).status, 'running', 'the run is not settled as cancelled');
    assert.equal(questionsOf('own-live-child'), 1, 'no second question for the same run');
    child.kill('SIGKILL');
    await once(child, 'exit');
  });
});
