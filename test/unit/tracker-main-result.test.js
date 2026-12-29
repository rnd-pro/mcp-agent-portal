// The result of a tracker task that MAIN split into child cards: when it reaches the row, who closes the card, and
// which events wake MAIN meanwhile.
import { processHistory } from '../../src/node/orchestration/process-history.js';
import { processFrame } from '../../web/services/graph-time-window.js';
import { buildHistoryGraph } from '../../web/services/agent-process-graph.js';
import { nodeDetailLines } from '../../web/services/graph-node-details.js';
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { createGroup } from '../../packages/agent-pool-mcp/src/tools/groups.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';
import { handleWorkflowBoardTool } from '../../src/node/proxy/workflow-board-tools.js';
import { createTrackerHarness, useMainCoordinator } from './fixtures/tracker-main-board.js';
import { appendChatMessage, createChat, deleteChat, flushChatWrites } from '../../src/node/config-store.js';
import { scopeRevision } from '../../src/node/owner-controls/independent-audit.js';
import { agentPrincipal, callerRefusal, humanPrincipal } from '../../src/node/server/principal.js';
import { callerFromTaskSecret } from '../../src/node/server/agent-identity-resolver.js';
import { createWriteCheck } from '../../src/node/tracker-queue/row-check.js';
import { WriteUnconfirmedError } from '../../src/node/tracker-queue/task-sources.js';
import { normalizeWorkflowBoardPayload } from '../../web/services/workflow-board.js';
import { pauseTree, resumeTree, WORKFLOW_PAUSE_REASON } from '../../src/node/orchestration/card-pause.js';
import { hasActiveEscalation } from '../../src/iso/workflow-board.js';

const AGENT = {
  principal: agentPrincipal({
    slug: 'orchestrator',
  }),
};
const HUMAN = {
  principal: humanPrincipal({
    transport: {
      channel: 'loopback',
    },
    label: 'local-human',
  }),
};
const MAIN = 'tracker-t-1';
const REPORT = 'Both parts are in place.\nWORKFLOW_RESULT: completed';
const DAY = 86_400_000;
const HOUR = 3_600_000;
const QUEUE = {
  eligibleStatuses: ['New'],
  donePatch: {
    status: 'Ready for Review',
  },
};

const LAYOUT = {
  'id': 'T-1',
  'title': 'Layout',
  'status': 'New',
  'Task #': '1',
};
const THEME = {
  'id': 'T-2',
  'title': 'Theme',
  'status': 'New',
  'Task #': '2',
};

let harnesses = [];

afterEach(async () => {
  let open = harnesses;
  harnesses = [];
  for (let harness of open) {
    await harness.close();
    harness.remove();
  }
});

function open(options = {}) {
  let harness = createTrackerHarness({
    rows: [LAYOUT],
    autoStatuses: ['new'],
    stageField: 'stage',
    queueOptions: QUEUE,
    ...options,
  });
  harnesses.push(harness);
  useMainCoordinator(harness, 'shop');
  if (options.projectBoard) {
    harness.service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { coordinator: null } } });
  }
  harness.service.updateWorkflowBoard({
    patch: {
      mode: options.mode ?? 'autonomous',
      ...(options.projectBoard && !options.dir ? { automation: { publishMode: 'after_audit' } } : {}),
    },
    actor: 'test',
    reason: 'test',
  });
  let turns = (cardId = MAIN) => harness.service.getRunsForCard(cardId);
  return {
    ...harness,
    turns,
    card: (id = MAIN) => harness.service.getCard(id),
    // One pass of the board loop, repeated until nothing new starts.
    async tick() {
      for (let pass = 0; pass < 3; pass++) {
        let runtimeTasks = new Map(Object.values(harness.sg.get('workflowRuns') ?? {})
          .filter(run => run.status === 'running')
          .flatMap(run => run.taskIds.map(id => [id, {
            id,
            status: 'running',
            events: [],
          }])));
        await harness.service.reconcileWorkflowRuntimeTasks({
          boardId: harness.board.id,
        }, runtimeTasks, {
          drive: true,
        });
        await harness.service.reconcileWorkflowEscalations({ boardId: harness.board.id });
        await harness.service.drainWorkflowQueue(harness.board.id, {});
      }
    },
    async split(ids, owner = MAIN) {
      await harness.service.decomposeWorkItem({
        cardId: owner,
        childColumnId: 'backlog',
        childItems: ids.map(id => ({
          id,
          title: `Part ${id}`,
          projectId: 'shop',
          owner: 'orchestrator',
          acceptanceCriteria: ['Done'],
        })),
      }, AGENT);
    },
    // A child whose audit passed and whose card closed, unless the options say otherwise.
    closeChild(id, { column = 'done', audit = 'passed' } = {}) {
      let card = harness.service.getCard(id);
      let at = harness.clock.value++;
      harness.sg.commit([
        {
          op: 'set',
          path: `workflowCards/${id}`,
          value: {
            ...card,
            columnId: column,
            lifecycle: 'idle',
            metadata: {
              ...card.metadata,
              enteredColumn: column,
              enteredColumnAt: at,
            },
            version: card.version + 1,
          },
        },
        ...(audit ? [
          {
            op: 'set',
            path: `workflowChecks/${id}`,
            value: {
              cardId: id,
              checks: {
                audit: {
                  status: audit,
                },
              },
            },
          },
        ] : []),
      ], 'test');
    },
    patchCard(id, metadata, extra = {}) {
      let card = harness.service.getCard(id);
      harness.sg.commit([
        {
          op: 'set',
          path: `workflowCards/${id}`,
          value: {
            ...card,
            ...extra,
            metadata: {
              ...card.metadata,
              ...metadata,
            },
            version: card.version + 1,
          },
        },
      ], 'test');
    },
  };
}

async function failedAttempt(item, error = 'no rollout for original', signal = true) {
  let run = item.runOf(MAIN);
  let sessionId = 'original-session';
  let tasks = new Map(run.taskIds.map(id => [id, {
    id, sessionId, status: 'error', error, completedAt: item.clock.value, events: [],
    ...(signal ? { resumeFailure: { provider: run.routing?.provider ?? 'codex', sessionId, evidence: 'missing_reported' } } : {}),
  }]));
  await item.service.reconcileWorkflowRuntimeTasks({ boardId: item.board.id }, tasks, { drive: true });
  return tasks;
}

function decide(run, action = 'new_session') {
  return 'RECOVERY_DECISION: ' + JSON.stringify({
    runId: run.id, action, cause: 'Transcript was removed', evidence: 'Checked original transcript and change abc123',
    completed: 'Installer already built', brief: 'Verify the existing build without repeating setup.',
  });
}

async function recoveringProject() {
  let h = open({ rows: [{ ...LAYOUT, project: 'shop' }], projectBoard: true });
  await h.poll();
  await h.tick();
  return h;
}

it('recovery decision follows the failed worker across restart and never repeats the fresh session', async () => {
  let h = await recoveringProject();
  await h.finish(MAIN, 'Make installer.\nNEXT_STAGE: execute');
  await h.tick();
  let worker = h.runOf(MAIN);
  assert.equal(worker.roleRouting.stage, 'execute');
  let claim = h.readRows()[0].claim;
  let stale = await failedAttempt(h);
  await h.tick();
  let diagnosis = h.runOf(MAIN);
  assert.equal(diagnosis.recoveryFor, worker.id, JSON.stringify(h.card().metadata.runRecovery));
  assert.equal(diagnosis.roleRouting.stage, 'orchestrate');
  assert.notEqual(diagnosis.projectOrchestrator, 'main');
  assert.match(h.pool.calls.at(-1).prompt, /missing_reported/);
  assert.equal(h.pool.calls.at(-1).read_only, true);
  await h.close();
  harnesses.pop();
  let again = open({ dir: h.dir, projectBoard: true });
  await again.tick();
  assert.equal(again.runOf(MAIN).id, diagnosis.id);
  await again.finish(MAIN, decide(worker));
  await again.tick();
  let resumed = again.runOf(MAIN);
  assert.equal(resumed.recoveryDecision, diagnosis.id, JSON.stringify(again.card().metadata.orchestratorBlock));
  assert.equal(resumed.roleRouting.stage, 'execute');
  assert.equal(resumed.sessionChatId, worker.sessionChatId);
  let call = again.pool.calls.at(-1);
  assert.equal(call.session_id, undefined);
  assert.match(call.prompt, /Installer already built/);
  assert.match(call.prompt, /Verify the existing build without repeating setup/);
  await again.service.reconcileWorkflowRuntimeTasks({ boardId: again.board.id }, stale, { drive: true });
  assert.equal(again.runOf(MAIN).id, resumed.id);
  await failedAttempt(again);
  await again.tick();
  await again.poll();
  assert.equal(again.card().metadata.orchestratorBlock?.cause, 'run_recovery');
  assert.equal(again.turns().length, 4);
  assert.equal(again.readRows()[0].claim, claim);
});

it('keeps the launch cause from the tracker through admission, journal and process graph', async () => {
  let h = await recoveringProject();
  let project = h.runOf(MAIN);
  await h.finish(MAIN, 'Build.\nNEXT_STAGE: execute');
  await h.tick();
  let worker = h.runOf(MAIN);
  assert.equal(worker.launch.trigger, 'stage');
  assert.equal(worker.launch.runId, project.id);
  assert.ok(worker.admissionId);
  let event = h.sg.get('workflowTransitions/' + worker.transitionId);
  assert.ok(event.sideEffects.some(effect => effect.runId === worker.id));
  let history = processHistory(h.sg, { projectId: 'shop' });
  let graph = buildHistoryGraph(history, processFrame(history, { live: true }), { level: 'task', live: true });
  let node = graph.nodes.find(item => item.id === worker.id);
  let details = nodeDetailLines(node);
  assert.ok(details.includes('Trigger: Stage decision'));
  assert.ok(details.includes('Source run: ' + project.id));
  assert.ok(details.includes('Journal: ' + event.id));
  assert.ok(graph.edges.some(edge => edge.source.nodeId === project.id && edge.target.nodeId === worker.id));
});

it('recovery decision for a project orchestrator is made by MAIN on that card', async () => {
  let h = await recoveringProject();
  let project = h.runOf(MAIN);
  await failedAttempt(h, 'Transcript temporarily inaccessible', false);
  await h.tick();
  let main = h.runOf(MAIN);
  assert.equal(main.projectOrchestrator, 'main', JSON.stringify(h.card().metadata.runRecovery));
  assert.notEqual(main.sessionChatId, project.sessionChatId);
  await h.finish(MAIN, decide(project, 'retry_same'));
  await h.tick();
  let retry = h.runOf(MAIN);
  assert.equal(retry.projectOrchestrator, project.projectOrchestrator, JSON.stringify(h.card().metadata.orchestratorBlock));
  assert.equal(retry.status, 'running', JSON.stringify([retry.error, h.card().metadata.orchestratorBlock]));
  assert.equal(h.pool.calls.at(-1).session_id, 'original-session');
  await h.finish(MAIN, 'Restored.\nNEXT_STAGE: execute');
  await h.tick();
  assert.equal(h.runOf(MAIN).roleRouting.stage, 'execute');
  assert.equal(h.card().metadata.runRecovery, undefined);
});

async function interruptedMain(h, code = 1, pid = null) {
  let run = h.runOf(MAIN);
  let [taskId] = run.taskIds;
  let sessionId = 'same-main-session';
  h.sg.updateChatSession(run.sessionChatId, sessionId);
  let router = new TaskRouter({ stateGraph: h.sg, broadcastMonitor() {} });
  let result = { sessionId, taskId, outcome: { process: { code, signal: null, timeout: false } } };
  router.route({ params: {
    taskId, type: 'error', data: { meta: { pid, completedAt: h.clock.value }, error: 'Interrupted response', result },
  } });
  let failed = h.sg.get('tasks/' + taskId);
  await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, undefined, { drive: true });
  return new Map([[taskId, { ...failed, id: taskId }]]);
}

it('recovers a direct MAIN turn through read-only self-diagnosis before acting', async () => {
  let h = open();
  let canRestart = run => {
    let store = { resolve: () => ({ taskId: run.taskIds[0], serverAssignedSlug: 'orchestrator' }) };
    return !callerRefusal(callerFromTaskSecret('fixture', { store }), 'process.restart');
  };
  await h.poll();
  await h.tick();
  let initial = h.runOf(MAIN);
  assert.ok(canRestart(initial));
  await interruptedMain(h);
  await h.tick();
  let diagnosis = h.runOf(MAIN);
  assert.ok(!canRestart(initial));
  assert.ok(!canRestart(diagnosis));
  assert.equal(diagnosis.recoveryFor, initial.id);
  assert.equal(diagnosis.projectOrchestrator, 'main');
  assert.equal(h.pool.calls.at(-1).read_only, true);
  await h.finish(MAIN, decide(initial, 'retry_same'));
  await h.tick();
  assert.equal(h.runOf(MAIN).recoveryDecision, diagnosis.id);
  assert.ok(canRestart(h.runOf(MAIN)));
  assert.equal(h.pool.calls.at(-1).session_id, 'same-main-session');
  assert.equal(h.turns().length, 3);
});

it('keeps the actual context refusal and the original MAIN history when diagnosis cannot start', async () => {
  let h = open();
  await h.poll();
  await h.tick();
  let { sessionChatId } = h.runOf(MAIN);
  h.sg.appendChatMessage(sessionChatId, { role: 'user', text: 'x'.repeat(600_000) });
  await interruptedMain(h);
  let count = () => h.sg.readWorkingChat(sessionChatId).messages.filter(message => message.role === 'user').length;
  let before = count();
  await h.tick();
  let rejected = h.runOf(MAIN);
  assert.equal(rejected.routing.reason, 'context_budget_exceeded');
  assert.match(rejected.error, /context budget/);
  assert.equal(rejected.taskIds.length, 0);
  assert.equal(count(), before);
  assert.equal(h.sg.readWorkingChat(sessionChatId).sessionId, 'same-main-session');
  await h.tick();
  assert.equal(h.runOf(MAIN).id, rejected.id);
  assert.equal(h.pool.calls.length, 1);
});

it('restores a MAIN diagnosis once on the same conversation across restart and a late callback', async () => {
  let h = await recoveringProject();
  let project = h.runOf(MAIN);
  await failedAttempt(h);
  await h.tick();
  let first = h.runOf(MAIN);
  let [id] = first.taskIds;
  let summary = new Map([[id, { id, runtimeSource: 'agent_pool', status: 'error' }]]);
  await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, summary);
  assert.equal(h.runOf(MAIN).status, 'running');
  let stale = await interruptedMain(h);
  await h.tick();
  let second = h.runOf(MAIN);
  assert.notEqual(second.id, first.id);
  assert.equal(second.recoveryFor, project.id);
  assert.equal(second.sessionChatId, first.sessionChatId);
  let call = h.pool.calls.at(-1);
  assert.equal(call.session_id, 'same-main-session');
  assert.equal(call.read_only, true);
  assert.ok(call.prompt.includes(first.id));
  let record = call.prompt.split('\n').find(line => line.startsWith('{"cardId":'));
  let { snapshot } = JSON.parse(record);
  assert.deepEqual(snapshot.recentRuns.map(item => item.id), [first.id, project.id]);
  assert.equal(snapshot.activeCount, 0);
  assert.equal(snapshot.requestedStage, null);
  await h.close();
  harnesses.pop();
  let again = open({ dir: h.dir, projectBoard: true });
  await again.service.reconcileWorkflowRuntimeTasks({ boardId: again.board.id }, stale, { drive: true });
  await again.tick();
  assert.equal(again.runOf(MAIN).id, second.id);
  await again.finish(MAIN, decide(project, 'retry_same'));
  await again.tick();
  assert.equal(again.runOf(MAIN).recoveryDecision, second.id, JSON.stringify([again.card().metadata.orchestratorBlock,again.turns().map(r=>[r.id,r.status,r.recoveryFor,r.recoveryDecision])]));
  assert.equal(again.runOf(MAIN).projectOrchestrator, project.projectOrchestrator);
  assert.equal(again.turns().length, 4);
});

it('diagnoses an uncertain MAIN failure despite a stale list, without accepting its old answer', async () => {
  let h = await recoveringProject();
  let project = h.runOf(MAIN);
  await failedAttempt(h);
  await h.tick();
  let first = h.runOf(MAIN);
  let [taskId] = first.taskIds;
  let sessionId = 'same-main-session';
  h.sg.updateChatSession(first.sessionChatId, sessionId);
  h.sg.merge('workflowRuns/' + first.id, { requestedSessionId: sessionId }, 'test');
  let summary = new Map([[taskId, { id: taskId, status: 'error', runtimeSource: 'agent_pool' }]]);
  let router = new TaskRouter({ stateGraph: h.sg, broadcastMonitor() {} });
  let result = {
    sessionId,
    resumeFailure: { sessionId, provider: first.routing.provider, evidence: 'uncertain' },
    outcome: { process: { code: 0 }, turn: { status: 'completed', finalAnswer: decide(project) } },
  };
  router.route({ params: { taskId, type: 'error', data: { meta: { completedAt: h.clock.value }, result } } });
  await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, summary);
  assert.equal(h.runOf(MAIN).status, 'running');
  await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, undefined, { drive: true });
  await h.tick();
  assert.equal(h.runOf(MAIN).recoveryFor, project.id);
  assert.equal(h.runOf(MAIN).projectOrchestrator, 'main');
  assert.equal(h.turns().length, 3);
  assert.equal(h.pool.calls.at(-1).read_only, true);
  assert.equal(h.pool.calls.at(-1).session_id, sessionId);
});

it('rejects a MAIN recovery decision from a different conversation', async () => {
  let h = await recoveringProject();
  let project = h.runOf(MAIN);
  await failedAttempt(h);
  await h.tick();
  await interruptedMain(h);
  await h.tick();
  let [id] = h.runOf(MAIN).taskIds;
  let tasks = new Map([[id, { id, sessionId: 'other-session', status: 'done', recoveryFinal: decide(project) }]]);
  await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, tasks, { drive: true });
  await h.tick();
  assert.match(h.card().metadata.orchestratorBlock.detail, /conversation changed/);
  assert.equal(h.turns().length, 3);
});

it('stops a MAIN diagnosis on a live process, unknown exit or repeated interruption', async () => {
  for (let [code, pid] of [[1, process.pid], [null, null], [1, null]]) {
    let h = await recoveringProject();
    await failedAttempt(h);
    await h.tick();
    await interruptedMain(h, code, pid);
    await h.tick();
    if (code && !pid) {
      assert.equal(h.turns().length, 3);
      await interruptedMain(h);
      await h.tick();
    }
    assert.equal(h.card().metadata.orchestratorBlock?.cause, 'run_recovery');
    assert.equal(h.turns().length, code && !pid ? 3 : 2);
  }
});

it('recovery decision stops on MAIN failure and rejects a mismatched decision', async () => {
  for (let action of ['error', 'stale']) {
    let h = await recoveringProject();
    await failedAttempt(h);
    await h.tick();
    if (action === 'error') await failedAttempt(h);
    else await h.finish(MAIN, decide({ id: 'other' }));
    h.clock.value += DAY;
    await h.tick();
    assert.equal(h.turns().length, 2);
    assert.equal(h.card().metadata.orchestratorBlock?.cause, 'run_recovery');
  }
});

it('consumes only the final answer through task notifications and resumes once after a lost admission edge', async () => {
  let h = await recoveringProject();
  await h.finish(MAIN, 'Build.\nNEXT_STAGE: execute');
  await h.tick();
  let worker = h.runOf(MAIN);
  let router = new TaskRouter({ stateGraph: h.sg, broadcastMonitor() {} });
  let notify = (run, type, data) => router.route({ params: { taskId: run.taskIds[0], type, data } });
  let resumeFailure = { provider: worker.routing.provider, sessionId: 'original-session', evidence: 'missing_reported' };
  notify(worker, 'error', { error: 'Missing conversation', result: { resumeFailure } });
  await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id });
  await h.tick();
  let diagnosis = h.runOf(MAIN);
  assert.equal(h.service.isDiagnosticTask(diagnosis.taskIds[0]), true);
  assert.equal(h.card().metadata.runRecovery.evidence, 'missing_reported');
  notify(diagnosis, 'event', { type: 'tool_result', text: decide(worker, 'blocked') });
  notify(diagnosis, 'done', { response: decide(worker), exitCode: 0 });
  notify(diagnosis, 'error', { error: 'late callback' });
  assert.equal(h.sg.get('tasks/' + diagnosis.taskIds[0]).recoveryFinal, decide(worker));
  let commit = h.sg.commitCAS.bind(h.sg);
  h.sg.commitCAS = (path, epoch, ops, ...rest) => ops.some(op => op.op === 'set' && op.path.startsWith('workflowQueueEntries/'))
    ? { ok: false } : commit(path, epoch, ops, ...rest);
  await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id });
  assert.equal(h.card().metadata.runRecovery.phase, 'approved');
  assert.equal(h.card().lifecycle, 'idle');
  await pauseTree(h.service, MAIN, WORKFLOW_PAUSE_REASON, HUMAN);
  await h.close();
  harnesses.pop();
  let again = open({ dir: h.dir, projectBoard: true, mode: 'armed' });
  await again.tick();
  assert.equal(again.pool.calls.length, 0);
  assert.ok(again.service.isDiagnosticTask(diagnosis.taskIds[0]));
  resumeTree(again.service, MAIN, WORKFLOW_PAUSE_REASON, HUMAN);
  await again.tick();
  await again.tick();
  assert.equal(again.pool.calls.length, 1, JSON.stringify(again.card().metadata.orchestratorBlock));
  let resumed = again.runOf(MAIN);
  assert.equal(resumed.recoveryDecision, diagnosis.id);
  assert.equal(again.pool.calls[0].recovery_attempt, true);
  assert.equal(again.pool.calls[0].session_id, undefined);
  assert.equal(resumed.sessionChatId, worker.sessionChatId);
  await again.finish(MAIN, 'Installer verified.\nWORKFLOW_RESULT: completed');
  assert.equal(again.card().metadata.runRecovery, undefined);
  assert.equal(again.service.getRunsForCard(MAIN).filter(run => run.recoveryDecision === diagnosis.id).length, 1);
});

it('a tool or partial stream cannot approve recovery, even with the right run id', async () => {
  let h = await recoveringProject();
  let project = h.runOf(MAIN);
  await failedAttempt(h);
  await h.tick();
  let [id] = h.runOf(MAIN).taskIds;
  let tasks = new Map([[id, { id, status: 'done', events: [{ text: decide(project) }] }]]);
  await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, tasks, { drive: true });
  await h.tick();
  assert.equal(h.card().metadata.orchestratorBlock?.cause, 'run_recovery');
  assert.equal(h.turns().length, 2);
});

it('blocks a failed MAIN itself through repeated tracker passes and an agent reply', async () => {
  let h = open();
  await h.poll();
  await h.tick();
  assert.equal(h.runOf(MAIN).projectOrchestrator, 'main');
  await failedAttempt(h, 'Temporary access failure', false);
  await h.tick();
  await h.poll();
  assert.equal(h.card().metadata.orchestratorBlock?.cause, 'run_recovery');
  assert.match(h.card().metadata.orchestratorBlock.detail, /Temporary access failure/);
  assert.match(h.readRows()[0].stage, /Temporary access failure/);
  let history = processHistory(h.sg, { cardWaiting: h.service.cardWaiting });
  assert.equal(history.cards.find(item => item.id === MAIN).waiting.owner, 'Portal operator');
  await h.service.replyToCard({ cardId: MAIN, body: 'Try again' }, AGENT);
  await h.tick();
  assert.equal(h.turns().length, 1);
  assert.equal(h.card().metadata.orchestratorBlock?.cause, 'run_recovery');
});

for (let stopped of [false, true]) it('failed child diagnosis never wakes MAIN twice, route stop ' + stopped, async () => {
  let h = await started(['a']);
  let parent = h.turns().length;
  let fail = async (routeStop = false) => {
    let [id] = h.runOf('a').taskIds;
    let tasks = new Map([[id, {
      id, status: 'error', error: 'Failed to read the project conversation',
      ...(routeStop ? { routeCheck: {
        checked: true, requested: 'selected', actual: ['other'], unauthorized: ['other'], action: 'stop',
      } } : {}),
    }]]);
    await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, tasks, { drive: true });
    await h.tick();
  };
  assert.notEqual(h.runOf('a').projectOrchestrator, 'main');
  await fail();
  assert.equal(h.runOf('a').projectOrchestrator, 'main');
  await fail(stopped);
  if (stopped) assert.equal(h.card('a').metadata.orchestratorBlock?.code, 'route_stopped');
  await h.poll();
  await h.tick();
  assert.equal(h.turns().length, parent);
  assert.equal(h.turns('a').length, 2);
  assert.equal(h.card('a').metadata.orchestratorBlock?.cause, 'run_recovery');
});

for (let action of ['stop', 'cancel']) it('controls a late recovery task after ' + action, async () => {
  let h = await recoveringProject();
  let project = h.runOf(MAIN);
  await failedAttempt(h);
  await h.tick();
  await h.finish(MAIN, decide(project));
  let original = h.pool.proxy.requestFromChild;
  let controlled = [];
  let lateTask;
  h.pool.proxy.requestFromChild = async (...args) => {
    let payload = args[2];
    let response = await original(...args);
    if (payload?.name === 'delegate_task' && !lateTask) {
      lateTask = response.structuredContent.taskId;
      await h.service.controlWorkItem({ cardId: MAIN, action, reason: 'Owner control' }, HUMAN);
    }
    if (['cancel_task', 'finish_task'].includes(payload?.name)) controlled.push([payload.name, payload.arguments.task_id]);
    return response;
  };
  await h.tick();
  assert.ok(lateTask);
  assert.deepEqual(controlled.filter(([, id]) => id === lateTask), [[action === 'stop' ? 'finish_task' : 'cancel_task', lateTask]]);
  assert.notEqual(h.sg.readWorkingChat(project.sessionChatId).pendingTaskId, lateTask);
  assert.equal(h.card().metadata.runRecovery, undefined);
  assert.equal(h.turns().length, 3);
});

for (let interrupt of [false, true]) {
  it(`restores only the project diagnosis after ${interrupt ? 'interrupted' : 'ordinary'} MAIN review`, async () => {
    let h = await recoveringProject();
    await h.finish(MAIN, 'Build.\nNEXT_STAGE: execute');
    await h.tick();
    let worker = h.runOf(MAIN);
    await failedAttempt(h);
    await h.tick();
    let diagnosis = h.runOf(MAIN);
    await failedAttempt(h);
    await h.tick();
    assert.equal(h.runOf(MAIN).projectOrchestrator, 'main');
    if (interrupt) {
      await interruptedMain(h);
      await h.tick();
      assert.equal(h.runOf(MAIN).recoveryFor, diagnosis.id);
      assert.equal(h.pool.calls.at(-1).session_id, 'same-main-session');
    }
    await h.finish(MAIN, decide(diagnosis));
    await h.tick();
    assert.equal(h.runOf(MAIN).projectOrchestrator, diagnosis.projectOrchestrator);
    assert.equal(h.runOf(MAIN).status, 'running');
    assert.equal(h.pool.calls.at(-1).read_only, true);
    assert.ok(h.pool.calls.at(-1).prompt.includes(worker.id));
    await h.finish(MAIN, decide(worker, 'blocked'));
    await h.tick();
    assert.equal(h.card().metadata.orchestratorBlock?.cause, 'run_recovery');
    assert.equal(h.turns().length, interrupt ? 6 : 5);
  });
}

it('resumes a paused MAIN diagnosis at its checkpoint with only the original question', async () => {
  let h = await recoveringProject();
  let project = h.runOf(MAIN);
  await failedAttempt(h);
  await h.tick();
  let diagnostic = h.runOf(MAIN);
  await pauseTree(h.service, MAIN, WORKFLOW_PAUSE_REASON, HUMAN);
  let [id] = diagnostic.taskIds;
  let sessionId = 'suspended-main-diagnosis';
  h.sg.updateChatSession(diagnostic.sessionChatId, sessionId);
  let tasks = new Map([[id, { id, status: 'done', suspended: { sessionId, at: h.clock.value } }]]);
  await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, tasks);
  resumeTree(h.service, MAIN, WORKFLOW_PAUSE_REASON, HUMAN);
  await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, tasks);
  await h.tick();
  assert.equal(h.pool.calls.at(-1).session_id, sessionId);
  assert.equal(h.pool.calls.at(-1).read_only, true);
  assert.match(h.pool.calls.at(-1).prompt, /RECOVERY_DECISION/);
  await h.finish(MAIN, decide(project, 'blocked'));
  await h.tick();
  assert.equal(h.turns().length, 3);
  assert.equal(h.card().metadata.orchestratorBlock?.cause, 'run_recovery');
});

it('an approved new session resumes from its own checkpoint and cannot restart after cancellation', async () => {
  let h = await recoveringProject();
  let project = h.runOf(MAIN);
  await failedAttempt(h);
  await h.tick();
  await h.finish(MAIN, decide(project));
  await h.tick();
  let retry = h.runOf(MAIN);
  assert.ok(retry.recoveryDecision);
  await pauseTree(h.service, MAIN, WORKFLOW_PAUSE_REASON, HUMAN);
  let [id] = retry.taskIds;
  let sessionId = 'session-after-recovery';
  h.sg.updateChatSession(retry.sessionChatId, sessionId);
  let tasks = new Map([[id, { id, status: 'done', suspended: { sessionId, at: h.clock.value } }]]);
  await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, tasks);
  resumeTree(h.service, MAIN, WORKFLOW_PAUSE_REASON, HUMAN);
  await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, tasks);
  await h.tick();
  assert.equal(h.pool.calls.length, 4, JSON.stringify(h.card().metadata.orchestratorBlock));
  assert.equal(h.pool.calls.at(-1).session_id, sessionId);
  await h.service.controlWorkItem({ action: 'cancel', cardId: MAIN, reason: 'Cancelled by owner.' }, HUMAN);
  await h.tick();
  assert.equal(h.card().metadata.runRecovery, undefined);
  assert.equal(h.turns().length, 4);
});

it('restores an existing project diagnostic session through a rotating resource group', async () => {
  let h = await recoveringProject();
  let project = h.runOf(MAIN);
  let sessionId = 'project-diagnostic-session';
  h.sg.updateChatSession(project.sessionChatId, sessionId);
  await h.finish(MAIN, 'Build.\nNEXT_STAGE: execute');
  await h.tick();
  let { provider, model } = project.routing;
  let group = 'diagnostic-rotation';
  createGroup(h.dir, {
    name: group,
    roles: {
      orchestrate: {
        rotation_mode: 'round_robin',
        profiles: [{ provider, model: 'claude-haiku-5-5' }, { provider, model }],
      },
    },
  });
  h.patchCard(MAIN, {}, { resourceGroup: group });
  // Another card's preflight failed on the shared chat after the last actual turn.
  h.sg.set('workflowRuns/unstarted', {
    id: 'unstarted', cardId: 'neighbor', status: 'failed', taskIds: [],
    sessionChatId: project.sessionChatId, startedAt: project.startedAt + 1,
    routing: { refused: true, kind: 'context', reason: 'context_budget_exceeded' },
  }, 'test');
  await failedAttempt(h);
  await h.tick();
  let call = h.pool.calls.at(-1);
  assert.equal(call.session_id, sessionId, JSON.stringify(h.card().metadata.orchestratorBlock));
  assert.equal(call.resource_group, group);
  assert.equal(call.read_only, true);
  assert.equal(call.resource_group_routes.length, 1);
  assert.equal(call.resource_group_routes[0].route.model, model);
  assert.match(call.prompt, /RECOVERY_DECISION/);
});

async function projectSplit() {
  let h = open({ rows: [{ ...LAYOUT, project: 'shop' }], projectBoard: true });
  let cwd = path.join(h.dir, 'shop');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'base'], { cwd });
  await h.poll();
  await h.tick();
  let run = h.runOf(MAIN);
  assert.equal(h.card().projectId, 'shop');
  let ids = ['provision', 'routing', 'acceptance'];
  let response = await handleWorkflowBoardTool(
    { ...h.pool.proxy, workflowBoardService: h.service },
    'workflow_board',
    {
      action: 'decompose',
      cardId: MAIN,
      childItems: ids.map((id, index) => ({
        id,
        title: 'Step ' + id,
        body: 'Work on ' + id,
        owner: ['tooling-engineer', 'backend-engineer', 'qa-engineer'][index],
        acceptanceCriteria: ['Verified'],
        dependsOn: index ? [ids[index - 1]] : [],
      })),
    },
    'mcp',
    { context: { verifiedSlug: run.roleRouting.agent, verifiedTaskId: run.taskIds[0] } },
  );
  let result = JSON.parse(response.content[0].text).result;
  assert.ok(result?.ok, response.content[0].text.slice(0, 400));
  return { h, result, ids };
}

function displayedParent(harness, expected) {
  let projection = harness.service.getWorkspaceBoard({ boardId: harness.board.id, projectId: 'shop' });
  let board = normalizeWorkflowBoardPayload({ projection });
  let columns = board.columns.filter(column => column.cards.some(card => card.id === MAIN));
  assert.deepEqual(columns.map(column => column.id), [expected]);
  return board.cards.find(card => card.id === MAIN);
}

it('keeps the coordinating task in progress while a branch pause masks the wait', async () => {
  let { h } = await projectSplit();
  await h.finish(MAIN, 'Split into steps.\nWORKFLOW_RESULT: needs_follow_up');
  await pauseTree(h.service, MAIN, WORKFLOW_PAUSE_REASON, HUMAN);
  assert.equal(displayedParent(h, 'in-progress').waiting.reason, 'paused');
  resumeTree(h.service, MAIN, WORKFLOW_PAUSE_REASON, HUMAN);
  await h.tick();
  assert.equal(displayedParent(h, 'in-progress').waiting.cause, 'child_cards');
  assert.equal(h.turns().length, 1);
  assert.equal(h.turns(MAIN).length, 1);
});

it('runs a project tracker split in dependency order and keeps the same claim through restart', async () => {
  let { h, result, ids } = await projectSplit();
  assert.deepEqual([result.parentClosed, ...ids.map(id => h.card(id).columnId)], [false, 'ready', 'ready', 'ready']);
  await h.finish(MAIN, 'Split into steps.\nWORKFLOW_RESULT: needs_follow_up');
  await h.tick();
  await h.poll();
  assert.equal(displayedParent(h, 'in-progress').waiting.cause, 'child_cards');
  assert.deepEqual(ids.map(id => h.turns(id).length), [1, 0, 0]);
  for (let id of ids.slice(1)) assert.equal(h.service.cardWaiting(id)?.reason, 'dependency');
  let version = h.sg.version;
  let history = processHistory(h.sg, { projectId: 'shop', cardWaiting: h.service.cardWaiting });
  let graph = buildHistoryGraph(history, processFrame(history, { live: true }), { level: 'project', live: true });
  let links = graph.edges.filter(edge => edge.label === 'dependency').map(edge => [edge.source.nodeId, edge.target.nodeId]);
  assert.deepEqual(links, [['provision', 'routing'], ['routing', 'acceptance']]);
  let detailsOf = id => nodeDetailLines(graph.nodes.find(node => node.id === id));
  assert.ok(detailsOf(MAIN).includes('Waiting: child_cards'));
  assert.ok(detailsOf('routing').includes('Waiting: dependency'));
  assert.ok(!detailsOf('provision').some(line => line.startsWith('Waiting:')));
  assert.equal(h.sg.version, version);
  let row = h.readRows()[0];
  assert.equal(row.status, 'In progress');
  assert.match(row.stage, /Step provision/);
  let denied = await h.service.completeCard({ cardId: MAIN, reason: 'Too early' }, HUMAN);
  assert.equal(denied.error, 'execution_delivery');
  let early = h.service.createOrUpdateCard({ id: MAIN, checks: { audit: { status: 'passed' } } }, HUMAN.principal);
  assert.equal(early.ok, false);
  assert.equal(h.service.createOrUpdateCard({ id: MAIN, columnId: 'done' }, HUMAN.principal).ok, false);
  await h.close();
  harnesses.pop();
  let again = open({ dir: h.dir, projectBoard: true });
  await again.tick();
  await again.poll();
  assert.equal(again.readRows()[0].claim, row.claim);
  assert.equal(displayedParent(again, 'in-progress').waiting.cause, 'child_cards');
  assert.deepEqual([MAIN, ...ids].map(id => again.turns(id).length), [1, 1, 0, 0]);

  async function deliver(id) {
    await again.finish(id, 'Implement the step.\nNEXT_STAGE: execute');
    await again.tick();
    assert.equal(again.runOf(id).roleRouting.stage, 'execute', JSON.stringify(again.card(id).metadata.orchestratorBlock));
    await again.finish(id, 'Done.\nWORKFLOW_RESULT: completed');
    again.clock.value += HOUR;
    await again.tick();
    await again.finish(id, 'Verify the result.\nNEXT_STAGE: audit');
    await again.tick();
    assert.equal(again.runOf(id).roleRouting.stage, 'audit');
    await again.finish(id, 'Verified.\nCOMPLETION_PROOF: PASS');
    let auditRun = again.runOf(id);
    let tasks = new Map(auditRun.taskIds.map(taskId => [taskId, {
      id: taskId, status: 'completed', completedAt: again.clock.value, events: [{ text: 'Verified.\nCOMPLETION_PROOF: PASS' }],
    }]));
    await again.service.reconcileWorkflowRuntimeTasks({ boardId: again.board.id }, tasks, { drive: true });
    let decision = await again.service.completeCard({ cardId: id, reason: 'Verified' }, AGENT);
    assert.ok(decision.ok, JSON.stringify(decision).slice(0, 200));
    await again.tick();
    await again.poll();
    assert.equal(again.card(id).columnId, 'done');
  }

  for (let [index, id] of ids.entries()) {
    assert.equal(again.runOf(id).status, 'running');
    await deliver(id);
    let parent = displayedParent(again, 'in-progress');
    if (index < 2) {
      assert.equal(parent.waiting.cause, 'child_cards');
      assert.equal(parent.raw.lease, null);
    }
    assert.equal(again.readRows()[0].status, 'In progress');
    assert.equal(again.turns().length, index === 2 ? 2 : 1);
    if (index === 0) {
      let other = again.runOf('routing');
      let extra = await again.service.decomposeWorkItem({
        cardId: id, childItems: [{ title: 'Duplicate', owner: 'orchestrator', acceptanceCriteria: ['Done'] }],
      }, { ...AGENT, verifiedTaskId: other.taskIds[0] });
      assert.equal(extra.reason, 'terminal_card');
    }
    if (index < 2) assert.match(again.readRows()[0].stage, new RegExp(ids[index + 1]));
  }
  assert.equal(again.runOf(MAIN).roleRouting.stage, 'orchestrate');
  assert.equal(again.card().columnId, 'ready');
  let unaudited = await again.service.completeCard({ cardId: MAIN, reason: 'Too early' }, HUMAN);
  assert.equal(unaudited.error, 'execution_delivery');
  assert.match(unaudited.reason, /passing audit/);
  await deliver(MAIN);
  assert.equal(displayedParent(again, 'done').displayColumnId, undefined);
  assert.equal(again.readRows()[0].status, 'Ready for Review');
});

// A pre-fix persisted wave. Its event, version, caller and original creation times identify the work.
function retiredSplit(h) {
  let boardId = h.board.id;
  let caller = { type: 'agent_run', runId: 'old', taskId: 'old-task', name: 'orchestrator', at: 500 };
  let metadata = { tracker: { taskId: 'T-1', revision: 1 }, decomposeWaveSeq: 1 };
  let parent = { ...h.readyCard(MAIN, { projectId: 'shop', columnId: 'done' }), metadata, createdAt: 100, updatedAt: 500 };
  let ids = ['first', 'next'];
  let children = ids.map((id, index) => ({
    ...h.readyCard(id, { projectId: 'shop', columnId: 'backlog', parentCardId: MAIN }),
    createdAt: 500,
    updatedAt: 500,
    dependsOn: index ? [{ cardId: 'first', releaseWhen: 'card_done', onUpstreamFailure: 'block_and_escalate' }] : [],
    metadata: { waveSeq: 1, rootCardId: MAIN, callerStamps: { createdBy: caller } },
  }));
  let event = {
    id: 'old-split', boardId, eventType: 'decomposition', status: 'accepted', createdAt: 500,
    cardId: MAIN, cardVersion: parent.version, fromColumnId: 'ready', toColumnId: 'done',
    sideEffects: [
      { type: 'decomposition_caller', createdBy: caller },
      ...ids.map(cardId => ({
        type: 'child_card_created', cardId, parentCardId: MAIN, parentCreatedAt: 100, projectId: 'shop', columnId: 'backlog',
      })),
      { type: 'parent_closed', cardId: MAIN, toColumnId: 'done' },
    ],
  };
  h.sg.commit([
    ...[parent, ...children].map(value => ({ op: 'set', path: 'workflowCards/' + value.id, value })),
    { op: 'set', path: 'workflowTransitions/old-split', value: event },
    { op: 'set', path: 'workflowRuns/old', value: {
      id: 'old', cardId: MAIN, boardId, status: 'completed', startedAt: 200, completedAt: 500, inputRevision: 1,
      taskIds: ['old-task'], roleRouting: { stage: 'orchestrate', agent: 'orchestrator' },
    } },
  ], 'fixture');
  return { cardId: MAIN, recoverEventId: event.id, expectedVersion: parent.version, childCardIds: ids };
}

it('recovers only an untouched retired split and replays a lost armed on-enter once', async () => {
  let options = { projectBoard: true, mode: 'armed' };
  let h = open(options);
  h.readyCard('manual', { projectId: 'shop', columnId: 'backlog' });
  let args = retiredSplit(h);
  assert.equal((await h.service.decomposeWorkItem(args, AGENT)).error, 'human_required');
  assert.equal((await h.service.decomposeWorkItem({ ...args, expectedVersion: 8 }, HUMAN)).ok, false);
  assert.equal((await h.service.decomposeWorkItem({ ...args, childCardIds: ['manual'] }, HUMAN)).ok, false);
  assert.equal((await h.service.decomposeWorkItem({ cardId: MAIN, childItems: [{ title: 'Extra' }] }, HUMAN)).reason, 'terminal_card');
  assert.equal(h.card().columnId, 'done');
  let commit = h.sg.commit.bind(h.sg);
  h.sg.commit = (ops, source) => {
    let result = commit(ops, source);
    if (ops.some(op => op.value?.eventType === 'decomposition_recovered')) throw new Error('crash after durable write');
    return result;
  };
  await assert.rejects(h.service.decomposeWorkItem(args, HUMAN), /crash after durable write/);
  h.sg.commit = commit;
  assert.equal(h.turns('first').length, 0);
  await h.close();
  harnesses.pop();
  let restarted = open({ ...options, dir: h.dir });
  await restarted.tick();
  let replay = await restarted.service.decomposeWorkItem(args, HUMAN);
  assert.equal(replay.alreadyRecovered, true);
  await restarted.tick();
  assert.equal(restarted.card().columnId, 'ready');
  assert.equal(restarted.service.cardWaiting(MAIN)?.cause, 'child_cards');
  assert.equal(restarted.service.cardWaiting('next')?.reason, 'dependency');
  assert.equal(restarted.card('manual').columnId, 'backlog');
  assert.deepEqual([MAIN, 'first', 'next', 'manual'].map(id => restarted.turns(id).length), [1, 1, 0, 0]);
  assert.equal(restarted.records('children_resumed').length, 1);
});

it('refuses the entire retired split if even one child has been edited', async () => {
  let h = open({ projectBoard: true, mode: 'armed' });
  let args = retiredSplit(h);
  h.service.createOrUpdateCard({ id: 'next', title: 'Changed' });
  let result = await h.service.decomposeWorkItem(args, HUMAN);
  assert.equal(result.ok, false);
  assert.match(result.reason, /Child next/);
  assert.equal(h.card().columnId, 'done');
  assert.equal(h.card('first').columnId, 'backlog');
  assert.equal(h.records('children_resumed').length, 0);
});

// The task is claimed, split into child cards, and MAIN waits for them.
async function started(ids = ['a', 'b'], options = {}, prepare = () => {}) {
  let harness = open(options);
  await harness.poll();
  await harness.split(ids);
  prepare(harness);
  await harness.finish(MAIN, `WAIT_FOR: ${ids.join(', ')} | the parts\nWORKFLOW_RESULT: completed`);
  await harness.tick();
  return harness;
}

async function delivered(options = {}) {
  let harness = await started(['a'], options);
  harness.closeChild('a');
  await harness.tick();
  await harness.finish(MAIN, REPORT);
  await harness.tick();
  await harness.poll();
  return harness;
}

function reviewedResult(h, id, commits) {
  h.closeChild(id);
  let artifactRevision = 'reviewed';
  let proof = {
    runId: 'review-' + id,
    artifactRevision,
    scopeRevision: scopeRevision(h.card(id)),
    at: h.clock.value++,
  };
  h.sg.set('workflowChecks/' + id, {
    cardId: id,
    checks: {
      audit: {
        ...proof,
        status: 'passed',
        source: 'review_run',
        signedBy: 'code-reviewer',
      },
    },
  });
  h.patchCard(id, {
    commitDecision: {
      ...proof,
      decision: commits.length ? 'committed' : 'no_commit',
      reason: 'Accepted the verified result.',
      commits,
    },
    releasedArtifactRevision: artifactRevision,
    publication: { commits: commits.map(sha => ({ sha })) },
    ...(commits.length ? { commitApproval: { artifactRevision, committedSha: commits.at(-1) } } : {}),
  });
}

describe('the result of a MAIN task on its row', () => {
  it('reports reviewed commits once and omits only the unused route rejected by the orchestrator', async () => {
    let h = await started(['a', 'b', 'c'], {
      rows: [{ ...LAYOUT, 'Git commit ID': '' }],
    });
    let first = 'a'.repeat(40);
    let second = 'b'.repeat(40);
    reviewedResult(h, 'a', [first, first, second]);
    for (let [id, stages] of [['b', ['orchestrate']], ['c', ['execute', 'orchestrate']]]) {
      for (let stage of stages) {
        let runId = stage + '-' + id;
        h.sg.set('workflowRuns/' + runId, {
          id: runId,
          boardId: h.board.id,
          cardId: id,
          status: 'completed',
          roleRouting: { stage },
          startedAt: h.clock.value++,
          completedAt: h.clock.value++,
        });
      }
      h.closeChild(id, { column: 'rejected', audit: null });
      h.patchCard(id, {
        resolution: { status: 'rejected', by: 'daemon', at: h.runOf(id).completedAt },
      });
    }
    await h.tick();
    await h.finish(MAIN, REPORT);
    await h.tick();
    await h.poll();
    let row = h.row('T-1');
    assert.equal(row.status, 'Ready for Review');
    assert.equal(row['Git commit ID'], first + ', ' + second);
    assert.doesNotMatch(row.output, /Part b/);
    assert.match(row.output, /"Part c"\.\s+Both parts are in place\./);
    assert.equal(h.card('b').metadata.resolution.status, 'rejected');
    assert.equal(h.service.cardWaiting(MAIN).reason, 'acceptance');
    assert.deepEqual((await h.poll()).finished, []);
  });

  it('distinguishes an explicit no-commit delivery from missing commit evidence on the row', async () => {
    for (let explicit of [true, false]) {
      let h = await started(['a'], {
        rows: [{ ...LAYOUT, 'Git commit ID': 'previous' }],
      });
      if (explicit) reviewedResult(h, 'a', []);
      else h.closeChild('a');
      await h.tick();
      await h.finish(MAIN, REPORT);
      await h.tick();
      await h.poll();
      assert.equal(h.row('T-1').status, 'Ready for Review');
      assert.equal(h.row('T-1')['Git commit ID'], explicit ? '' : 'previous');
    }
  });

  it('uses the accepted decision instead of a stale follow-up and keeps a normal executor answer', async t => {
    let { id } = createChat();
    t.after(async () => {
      deleteChat(id);
      await flushChatWrites();
    });
    for (let [marker, expected] of [
      ['needs_follow_up', 'Accepted the verified result.'],
      ['completed', 'Current executor report.'],
    ]) {
      let h = open({ projectBoard: true, autoStatuses: [] });
      await h.poll();
      appendChatMessage(id, { role: 'agent', text: 'Current executor report.\nWORKFLOW_RESULT: ' + marker });
      h.sg.set('workflowRuns/execute', {
        id: 'execute',
        boardId: h.board.id,
        cardId: MAIN,
        status: 'completed',
        chatId: id,
        roleRouting: { stage: 'execute' },
        startedAt: h.clock.value++,
        completedAt: h.clock.value++,
      });
      reviewedResult(h, MAIN, ['c'.repeat(40)]);
      await h.poll();
      let row = h.row('T-1');
      assert.equal(row.status, 'Ready for Review');
      assert.equal(row.output.split('\n\n').at(-1), expected);
    }
  });

  it('writes the done status with MAIN\'s report and keeps the card open for the owner', async () => {
    let harness = await delivered();
    let row = harness.row('T-1');
    assert.equal(row.status, 'Ready for Review');
    assert.match(row.output, /Both parts are in place\./);
    assert.doesNotMatch(row.output, /WORKFLOW_RESULT/);
    assert.equal(harness.card().columnId, 'ready');
    assert.equal(harness.card().metadata.orchestratorBlock, undefined);
    let turns = harness.turns().length;
    await harness.tick();
    await harness.poll();
    assert.equal(harness.turns().length, turns);
    assert.equal(harness.card().columnId, 'ready');
  });

  it('closes the card and releases a dependent only on the owner\'s Done, also after a restart', async () => {
    let harness = await started(['a'], {
      rows: [LAYOUT, THEME],
    });
    await harness.finish('tracker-t-2', `WAIT_FOR: ${MAIN} | the layout\nWORKFLOW_RESULT: completed`);
    harness.closeChild('a');
    await harness.tick();
    await harness.finish(MAIN, REPORT);
    await harness.tick();
    await harness.poll();
    assert.equal(harness.row('T-1').status, 'Ready for Review');
    assert.equal(harness.row('T-2').stage,
      'Waiting: dependency on #1 — the layout. Board resumes Tasks on upstream release.');
    let waited = harness.turns('tracker-t-2').length;
    await harness.close();
    harnesses = [];

    let restarted = open({
      rows: [],
      dir: harness.dir,
    });
    await restarted.tick();
    await restarted.poll();
    assert.equal(restarted.turns('tracker-t-2').length, waited);
    restarted.editRow('T-1', { status: 'Done' });
    await restarted.poll();
    assert.equal(restarted.card().columnId, 'done');
    assert.equal(restarted.row('T-1').status, 'Done');
    await restarted.tick();
    assert.equal(restarted.turns('tracker-t-2').length, waited + 1);
    let events = restarted.events().length;
    await restarted.poll();
    assert.equal(restarted.events().length, events);
  });

  it('drops the card when the owner cancels the finished task', async () => {
    let harness = await delivered();
    harness.editRow('T-1', { status: 'Cancelled' });
    await harness.poll();
    assert.equal(harness.card().columnId, 'rejected');
  });

  for (let [name, patch] of [
    ['a start status alone', {}],
    ['a start status with new text', { description: 'Use wider margins.' }],
  ]) {
    it(`reopens the same card on ${name} and reports a second time`, async () => {
      let harness = await delivered();
      let turns = harness.turns().length;
      harness.editRow('T-1', {
        status: 'New',
        ...patch,
      });
      await harness.poll();
      await harness.tick();
      assert.equal(harness.row('T-1').status, 'In progress');
      assert.equal(harness.turns().length, turns + 1);
      assert.equal(harness.turns().at(-1).status, 'running');
      assert.equal(Object.keys(harness.sg.get('workflowCards')).filter(id => id.startsWith('tracker-')).length, 1);
      await harness.split(['again']);
      await harness.finish(MAIN, 'WAIT_FOR: again | the rework\nWORKFLOW_RESULT: completed');
      await harness.tick();
      await harness.poll();
      assert.equal(harness.row('T-1').status, 'In progress');
      harness.closeChild('again');
      await harness.tick();
      await harness.finish(MAIN, 'Reworked.\nWORKFLOW_RESULT: completed');
      await harness.poll();
      assert.equal(harness.row('T-1').status, 'Ready for Review');
      assert.match(harness.row('T-1').output, /Reworked\./);
    });
  }

  for (let [name, close] of [
    ['was closed without an audit', { audit: null }],
    ['failed its audit', { audit: 'failed' }],
  ]) {
    it(`does not finish when a child ${name}`, async () => {
      let harness = await started();
      harness.closeChild('a');
      harness.closeChild('b', close);
      await harness.tick();
      await harness.finish(MAIN, REPORT);
      await harness.tick();
      await harness.poll();
      assert.equal(harness.card().metadata.awaitingAcceptance, undefined);
      assert.equal(harness.row('T-1').status, 'In progress');
      assert.match(harness.row('T-1').stage, /Child card b closed without a delivered result/);
    });
  }

  it('waits for the owner when a rejected child stands beside a delivered one, and names it', async () => {
    let harness = await started(['a', 'b'], {
      rows: [LAYOUT, THEME],
    });
    await harness.finish('tracker-t-2', `WAIT_FOR: ${MAIN} | the layout\nWORKFLOW_RESULT: completed`);
    harness.closeChild('a');
    await harness.service.retireWorkItem({
      cardId: 'b',
      reason: 'Replaced by part a.',
    }, HUMAN);
    await harness.tick();
    await harness.finish(MAIN, REPORT);
    await harness.tick();
    await harness.poll();
    assert.equal(harness.card().metadata.orchestratorBlock, undefined);
    assert.equal(harness.card().columnId, 'ready');
    assert.equal(harness.service.cardWaiting(MAIN).reason, 'acceptance');
    assert.equal(harness.row('T-1').status, 'Ready for Review');
    assert.match(harness.row('T-1').output, /Closed as rejected, not delivered: "Part b"\.\s+Both parts are in place\./);
    assert.equal(harness.row('T-2').stage,
      'Waiting: dependency on #1 — the layout. Board resumes Tasks on upstream release.');
    let waited = harness.turns('tracker-t-2').length;

    harness.editRow('T-1', { status: 'Done' });
    await harness.poll();
    assert.equal(harness.card().columnId, 'done');
    await harness.tick();
    await harness.poll();
    assert.equal(harness.row('T-1').status, 'Done');
    assert.equal(harness.turns('tracker-t-2').length, waited + 1);
  });

  it('does not finish when a rejected child stands beside an unaudited one or an open one', async () => {
    let harness = await started(['a', 'b', 'c']);
    harness.closeChild('a');
    harness.closeChild('b', { column: 'rejected' });
    await harness.tick();
    await harness.finish(MAIN, REPORT);
    assert.equal(harness.card().metadata.awaitingAcceptance, undefined);
    assert.equal(harness.service.cardWaiting(MAIN).cause, 'child_cards');
    harness.closeChild('c', { audit: null });
    await harness.tick();
    await harness.finish(MAIN, REPORT);
    await harness.poll();
    assert.equal(harness.card().metadata.awaitingAcceptance, undefined);
    assert.match(harness.row('T-1').stage, /Child card c closed without a delivered result/);
  });

  it('reads a rejection that came during its turn in a new turn before it finishes', async () => {
    for (let split of [false, true]) {
      let harness = await started();
      if (split) {
        await harness.split(['b1'], 'b');
        harness.closeChild('b1');
      }
      harness.closeChild('a');
      await harness.tick();
      let turns = harness.turns().length;
      assert.equal(harness.turns().at(-1).status, 'running');
      harness.closeChild('b', {
        column: 'rejected',
        audit: null,
      });
      await harness.finish(MAIN, REPORT);
      assert.equal(harness.card().metadata.awaitingAcceptance, undefined);
      assert.equal(harness.card().metadata.orchestratorBlock, undefined);
      await harness.tick();
      assert.equal(harness.turns().length, turns + 1);
      await harness.finish(MAIN, REPORT);
      await harness.poll();
      assert.equal(harness.row('T-1').status, 'Ready for Review');
    }
  });

  it('finishes after a reply to a card that stopped on a child without a delivered result', async () => {
    let harness = await started();
    harness.closeChild('a');
    harness.closeChild('b', { audit: null });
    await harness.tick();
    await harness.finish(MAIN, REPORT);
    assert.match(harness.card().metadata.orchestratorBlock.detail, /Child card b closed without a delivered result/);
    harness.closeChild('b', { column: 'rejected' });
    await harness.service.replyToCard({
      cardId: MAIN,
      message: 'Part a replaced part b.',
    }, HUMAN);
    await harness.tick();
    await harness.finish(MAIN, REPORT);
    await harness.poll();
    assert.equal(harness.card().metadata.orchestratorBlock, undefined);
    assert.equal(harness.row('T-1').status, 'Ready for Review');
  });

  it('does not finish when a child was cancelled', async () => {
    let harness = await started(['a']);
    await harness.service.retireWorkItem({
      cardId: 'a',
      reason: 'Cancelled.',
    }, HUMAN);
    await harness.tick();
    await harness.finish(MAIN, REPORT);
    await harness.poll();
    assert.equal(harness.row('T-1').status, 'In progress');
    assert.match(harness.row('T-1').stage, /Child card a closed without a delivered result/);
  });

  it('does not finish while a child is open or a card below a split child is', async () => {
    let harness = await started();
    harness.closeChild('a');
    await harness.tick();
    await harness.finish(MAIN, REPORT);
    await harness.poll();
    assert.equal(harness.row('T-1').status, 'In progress');
    assert.equal(harness.card().metadata.orchestratorBlock, undefined);

    let nested = await started(['a']);
    await nested.split(['a1'], 'a');
    nested.closeChild('a', { audit: null });
    await nested.tick();
    if (nested.turns().at(-1).status === 'running') await nested.finish(MAIN, REPORT);
    await nested.poll();
    assert.equal(nested.row('T-1').status, 'In progress');
    nested.closeChild('a1');
    await nested.tick();
    await nested.finish(MAIN, REPORT);
    await nested.poll();
    assert.equal(nested.row('T-1').status, 'Ready for Review');
  });

  it('does not take a turn that ends in a wait, a question or without a result line for a finished task', async () => {
    for (let answer of [
      'WAIT_FOR: a | its result\nWORKFLOW_RESULT: completed',
      'ESCALATION_DETAIL: Which margin?\nWORKFLOW_RESULT: needs_human',
      'All parts are in place.',
    ]) {
      let harness = await started(['a']);
      harness.closeChild('a');
      await harness.tick();
      await harness.finish(MAIN, answer);
      await harness.tick();
      await harness.poll();
      assert.notEqual(harness.row('T-1').status, 'Ready for Review', answer);
      assert.equal(harness.card().metadata.awaitingAcceptance, undefined, answer);
    }
  });

  it('does not finish with an open dependency, a pause or an open audit', async () => {
    let holds = {
      dependency(harness) {
        harness.readyCard('upstream', { columnId: 'backlog' });
        harness.service.linkDependency({
          cardId: MAIN,
          dependsOn: [
            {
              cardId: 'upstream',
            },
          ],
        }, HUMAN);
      },
      pause(harness) {
        harness.patchCard(MAIN, {}, {
          blockers: [WORKFLOW_PAUSE_REASON],
        });
      },
      audit(harness) {
        harness.patchCard(MAIN, {
          independentAudit: {
            status: 'pending',
          },
        });
      },
    };
    for (let [name, hold] of Object.entries(holds)) {
      let harness = await started(['a']);
      harness.closeChild('a');
      await harness.tick();
      hold(harness);
      await harness.finish(MAIN, REPORT);
      await harness.poll();
      assert.notEqual(harness.row('T-1').status, 'Ready for Review', name);
      assert.equal(harness.card().metadata.awaitingAcceptance, undefined, name);
    }
  });

  it('does not finish on a child outcome the turn could not read, and reads it next', async () => {
    let harness = await started();
    harness.closeChild('a');
    await harness.tick();
    harness.closeChild('b');
    let turns = harness.turns().length;
    await harness.finish(MAIN, REPORT);
    assert.equal(harness.card().metadata.awaitingAcceptance, undefined);
    await harness.tick();
    assert.equal(harness.turns().length, turns + 1);
    await harness.finish(MAIN, REPORT);
    await harness.poll();
    assert.equal(harness.row('T-1').status, 'Ready for Review');
  });
});

function stall(harness) {
  harness.clock.value += DAY;
  return {
    frozen: harness.service.auditBoardLiveness(harness.board.id).frozen.map(item => item.cardId),
    escalated: harness.service.escalateStaleCards(harness.board.id).escalated.map(item => item.cardId),
  };
}

// With recovery on, an escalation starts a turn.
function recoverAlone(harness) {
  harness.service.updateWorkflowBoard({
    patch: {
      automation: {
        recovery: 'auto',
      },
    },
    actor: 'test',
    reason: 'test',
  });
}

async function assertRests(harness, turns, [reason, waitClass, owner]) {
  let waiting = harness.service.cardWaiting(MAIN);
  assert.deepEqual([waiting?.reason, waiting?.waitClass, waiting?.owner], [reason, waitClass, owner]);
  let { frozen, escalated } = stall(harness);
  assert.equal(frozen.includes(MAIN), false);
  assert.equal(escalated.includes(MAIN), false);
  for (let day = 0; day < 2; day++) {
    harness.clock.value += DAY;
    await harness.tick();
  }
  await harness.poll();
  assert.equal(harness.turns().length, turns);
  assert.equal(hasActiveEscalation(harness.card()), false);
}

describe('a delivered MAIN card that waits for the owner', () => {
  const ACCEPTANCE = ['acceptance', 'approval', 'owner'];

  it('is not a stall, also after a restart, and its row keeps the review status and notification', async () => {
    let harness = await delivered();
    recoverAlone(harness);
    let turns = harness.turns().length;
    let { status, notification } = harness.row('T-1');
    assert.equal(status, 'Ready for Review');
    await assertRests(harness, turns, ACCEPTANCE);
    assert.deepEqual([harness.row('T-1').status, harness.row('T-1').notification], [status, notification]);
    await harness.close();
    harnesses = [];

    let restarted = open({
      rows: [],
      dir: harness.dir,
    });
    await assertRests(restarted, turns, ACCEPTANCE);
    assert.deepEqual([restarted.row('T-1').status, restarted.row('T-1').notification], [status, notification]);
  });

  it('runs again for a new revision and for a reply of the owner after a long wait', async () => {
    let wakes = {
      revision: harness => harness.editRow('T-1', {
        status: 'New',
        description: 'Use wider margins.',
      }),
      reply: harness => harness.service.replyToCard({
        cardId: MAIN,
        message: 'Use wider margins.',
      }, HUMAN),
    };
    for (let [name, wake] of Object.entries(wakes)) {
      let harness = await delivered();
      let turns = harness.turns().length;
      stall(harness);
      await wake(harness);
      await harness.poll();
      await harness.tick();
      assert.equal(harness.turns().length, turns + 1, name);
      assert.notEqual(harness.service.cardWaiting(MAIN)?.reason, 'acceptance', name);
    }
  });

  it('is still reported when the result is missing or of an older revision or turn', async () => {
    let changes = {
      missing: harness => harness.patchCard(MAIN, { awaitingAcceptance: undefined }),
      'older revision': harness => harness.patchCard(MAIN, {
        tracker: {
          ...harness.card().metadata.tracker,
          workRevision: harness.card().metadata.tracker.revision + 1,
        },
      }),
      'older turn': harness => harness.patchCard(MAIN, {
        awaitingAcceptance: {
          ...harness.card().metadata.awaitingAcceptance,
          runId: 'an-earlier-run',
        },
      }),
      'child without an audit': harness => harness.sg.commit([
        {
          op: 'delete',
          path: 'workflowChecks/a',
        },
      ], 'test'),
    };
    for (let [name, change] of Object.entries(changes)) {
      let harness = await delivered();
      await change(harness);
      let { frozen, escalated } = stall(harness);
      assert.ok(frozen.includes(MAIN), name);
      assert.ok(escalated.includes(MAIN), name);
    }
  });

  it('waits for its child cards instead when one is added or reopened', async () => {
    let changes = {
      added: harness => harness.split(['late']),
      reopened: harness => harness.patchCard('a', {}, { columnId: 'in-progress' }),
    };
    for (let [name, change] of Object.entries(changes)) {
      let harness = await delivered();
      await change(harness);
      assert.equal(harness.service.cardWaiting(MAIN)?.cause, 'child_cards', name);
    }
  });

  it('ends the result when a child is rejected later or a rejected one is reopened, until a new turn has read it', async () => {
    let harness = await started();
    harness.closeChild('a');
    harness.closeChild('b', { column: 'rejected' });
    await harness.tick();
    await harness.finish(MAIN, REPORT);
    let accepts = () => harness.service.cardWaiting(MAIN)?.reason === 'acceptance';
    assert.equal(accepts(), true);
    harness.patchCard('b', {}, { columnId: 'in-progress' });
    assert.equal(accepts(), false);
    harness.closeChild('b', { column: 'rejected' });
    assert.equal(accepts(), false);
    await harness.tick();
    await harness.finish(MAIN, REPORT);
    assert.equal(accepts(), true);
  });

  it('shows an independent audit of the card before the acceptance', async () => {
    let harness = await delivered();
    harness.patchCard(MAIN, {
      independentAudit: {
        status: 'pending',
        requestedAt: 1,
      },
    });
    assert.equal(harness.service.cardWaiting(MAIN).reason, 'audit_hold');
  });
});

describe('a MAIN card that waits for its open child cards', () => {
  const CHILDREN = ['dependency', 'dependency', 'upstream'];

  it('is not a stall while a child is open, but a stuck child is', async () => {
    let harness = await started();
    recoverAlone(harness);
    let turns = harness.turns().length;
    await harness.poll();
    let { status, stage } = harness.row('T-1');
    harness.patchCard('a', {}, { columnId: 'ready' });
    await harness.finish('a', 'Plan: build it.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute');
    await harness.tick();
    assert.equal(harness.runOf('a').status, 'running');
    await assertRests(harness, turns, CHILDREN);
    assert.equal(status, 'In progress');
    assert.equal(harness.row('T-1').status, status);
    assert.doesNotMatch(`${stage} ${harness.row('T-1').stage}`, /dependency|Waiting/, 'the row names the work of the child cards');

    let stuck = await started(['a']);
    stuck.sg.commit([
      {
        op: 'set',
        path: `workflowRuns/${stuck.runOf('a').id}`,
        value: {
          ...stuck.runOf('a'),
          status: 'completed',
          completedAt: stuck.clock.value++,
        },
      },
    ], 'test');
    stuck.patchCard('a', {
      orchestratorTurn: undefined,
    }, {
      lifecycle: 'idle',
      columnId: 'ready',
    });
    let { frozen, escalated } = stall(stuck);
    assert.deepEqual([frozen, escalated], [[MAIN, 'a'], ['a']], 'the child goes back to its orchestrator first');
  });

  it('waits for child cards that wait for a person or are paused', async () => {
    let harness = await started();
    recoverAlone(harness);
    harness.patchCard('b', {}, {
      blockers: [WORKFLOW_PAUSE_REASON],
    });
    await harness.finish('a', 'ESCALATION_DETAIL: Which margin?\nWORKFLOW_RESULT: needs_human');
    await harness.tick();
    let turns = harness.turns().length;
    assert.equal(harness.turns().at(-1).status, 'running', 'MAIN reads the question');
    await harness.finish(MAIN, 'WAIT_FOR: a, b | the parts\nWORKFLOW_RESULT: completed');
    await harness.tick();
    await assertRests(harness, turns, CHILDREN);
  });

  // Passes of the board loop, an hour apart.
  async function hours(harness, count) {
    for (let hour = 0; hour < count; hour++) {
      harness.clock.value += DAY / 24;
      await harness.tick();
    }
    await harness.poll();
  }

  function stopChild(harness, id, cause, detail) {
    let run = harness.runOf(id);
    if (run.status === 'running') {
      harness.sg.commit([
        {
          op: 'set',
          path: `workflowRuns/${run.id}`,
          value: {
            ...run,
            status: 'completed',
            completedAt: harness.clock.value++,
          },
        },
      ], 'test');
    }
    harness.patchCard(id, {
      orchestratorTurn: undefined,
      orchestratorBlock: {
        cause,
        detail,
        at: harness.clock.value++,
      },
    }, {
      columnId: 'backlog',
      lifecycle: 'idle',
    });
  }

  // MAIN reads the news of a stopped child in one turn and waits again.
  async function readNews(harness, turns) {
    await harness.tick();
    assert.equal(harness.turns().length, turns + 1, 'one turn for the news');
    await harness.finish(MAIN, 'WAIT_FOR: a | the part\nWORKFLOW_RESULT: completed');
    await harness.tick();
  }

  let block = (harness, blockers) => harness.patchCard('a', {}, { blockers });

  let asked = harness => harness.alerts.filter(alert => alert.reason === 'task_needs_decision');

  function assertAsked(harness, pattern) {
    let row = harness.row('T-1');
    assert.equal(row.status, 'Waiting for user');
    assert.match(row.notification, pattern);
    assert.equal(asked(harness).length, 1, 'the owner is asked once');
    assert.equal(harness.service.cardWaiting(MAIN).reason, 'human');
  }

  it('does not turn a technical stop with a remedy into an owner question after an hour', async () => {
    let harness = await started(['a']);
    let turns = harness.turns().length;
    await harness.finish('a', 'WAIT_FOR: a | Browser permission denied\nWORKFLOW_RESULT: completed');
    await readNews(harness, turns);
    await hours(harness, 3);
    assert.equal(asked(harness).length, 0);
    assert.equal(harness.row('T-1').status, 'In progress');
    assert.match(harness.row('T-1').notification, /Project orchestrator.*Browser permission denied/);
    assert.equal(harness.turns().length, turns + 1);
  });

  it('asks the owner once about a child that nothing starts again, without more turns', async () => {
    let stops = {
      undecided: [62, 'It ended twice without a next step.'],
      return_cap: [96, 'It keeps returning.'],
    };
    for (let [cause, [duration, detail]] of Object.entries(stops)) {
      let harness = await started(['a']);
      recoverAlone(harness);
      let turns = harness.turns().length;
      stopChild(harness, 'a', cause, detail);
      await readNews(harness, turns);
      assert.equal(harness.service.cardWaiting(MAIN).cause, 'child_cards', 'a short gap is no stop');
      harness.clock.value += DAY / 24;
      assert.ok(harness.service.auditBoardLiveness(harness.board.id).frozen.some(item => item.cardId === MAIN), cause);
      await hours(harness, duration);
      assert.equal(harness.turns().length, turns + 1, cause);
      assertAsked(harness, new RegExp(`"Part a": ${detail}`));
      await harness.close();
      harnesses = harnesses.filter(item => item.dir !== harness.dir);

      let restarted = open({
        rows: [],
        dir: harness.dir,
      });
      await hours(restarted, 24);
      assert.equal(restarted.turns().length, turns + 1, `${cause}, after a restart`);
      assert.equal(restarted.row('T-1').status, 'Waiting for user');
      assert.equal(asked(restarted).length, 0);

      restarted.service.replyToCard({
        cardId: MAIN,
        body: 'Try the other way.',
      }, HUMAN);
      await restarted.tick();
      assert.equal(restarted.turns().length, turns + 2, `${cause}, the answer wakes MAIN`);
    }
  });

  it('asks the owner about a new child that is blocked by more than a pause', async () => {
    let harness = await started(['a'], {}, item => block(item, ['No access to the design files.']));
    recoverAlone(harness);
    let turns = harness.turns().length;
    await hours(harness, 62);
    assert.equal(harness.turns('a').length, 0);
    assert.equal(harness.turns().length, turns);
    assertAsked(harness, /"Part a": No access to the design files\./);
  });

  it('names the stopped card below a split child', async () => {
    let harness = await started(['a']);
    recoverAlone(harness);
    let turns = harness.turns().length;
    await harness.split(['c'], 'a');
    await harness.tick();
    stopChild(harness, 'c', 'undecided', 'It ended twice without a next step.');
    await readNews(harness, turns);
    await hours(harness, 3);
    assert.equal(harness.turns().length, turns + 1);
    assertAsked(harness, /"Part c": It ended twice/);
  });

  it('withdraws the question when the child goes on, and wakes once when it closes', async () => {
    let harness = await started(['a'], {}, item => block(item, ['No access to the design files.']));
    recoverAlone(harness);
    let turns = harness.turns().length;
    let { columnId } = harness.card();
    await hours(harness, 3);
    assertAsked(harness, /No access/);
    block(harness, []);
    await hours(harness, 2);
    assert.equal(harness.card().columnId, columnId);
    assert.equal(harness.service.cardWaiting(MAIN).cause, 'child_cards');
    assert.equal(harness.row('T-1').status, 'In progress');
    assert.equal(harness.turns().length, turns);
    harness.closeChild('a');
    await hours(harness, 1);
    assert.equal(harness.turns().length, turns + 1);
  });

  it('waits while another child or a card below a stopped child still works', async () => {
    let mixes = {
      'a working child': [['a', 'b'], 'b', () => {}],
      'a working grandchild': [['a'], 'c', harness => harness.split(['c'], 'a')],
    };
    for (let [name, [ids, working, mix]] of Object.entries(mixes)) {
      let harness = await started(ids);
      recoverAlone(harness);
      let turns = harness.turns().length;
      await mix(harness);
      stopChild(harness, 'a', 'undecided', 'It ended twice without a next step.');
      await readNews(harness, turns);
      assert.equal(harness.runOf(working).status, 'running', name);
      await assertRests(harness, turns + 1, CHILDREN);
    }
  });

  const NOBODY = 'No agent is working on it and nothing is queued\\.';
  let dependOn = (harness, id, upstream) => harness.patchCard(id, {
    dependencyBlock: {
      blockedAt: harness.clock.value,
    },
  }, {
    lifecycle: 'blocked',
    dependsOn: [
      {
        cardId: upstream,
      },
    ],
  });

  // Without a proof that a child goes on, the owner is asked. No case here is known to the code by its name.
  let unproven = {
    'has an open commit decision that its last turn left': {
      text: 'Its audit passed, but nobody decided on the commit\\.',
      prepare: harness => harness.patchCard('a', {
        commitDecisionPending: {
          runId: 'run-audit',
          at: 1,
          owner: 'orchestrator',
        },
      }, { columnId: 'quality-audit' }),
    },
    'depends on MAIN': {
      text: 'It waits for "Layout" in a circle of cards that wait for each other\\.',
      prepare: harness => dependOn(harness, 'a', MAIN),
    },
    'was created in a column no intake starts': {
      text: NOBODY,
      prepare: harness => harness.patchCard('a', {}, { columnId: 'in-progress' }),
    },
    'is new on an armed board': {
      text: NOBODY,
      prepare: harness => harness.service.updateWorkflowBoard({
        patch: {
          mode: 'armed',
        },
        actor: 'test',
        reason: 'test',
      }),
    },
    'waits in a state nobody has thought of': {
      text: NOBODY,
      prepare: harness => harness.patchCard('a', {
        independentAudit: {
          status: 'awaiting_moonrise',
          requestedAt: 1,
        },
        moonrise: {
          expected: true,
        },
      }, { columnId: 'quality-audit' }),
    },
  };
  for (let [name, { text, prepare }] of Object.entries(unproven)) {
    it(`asks the owner once about a child that ${name}`, async () => {
      let harness = await started(['a'], {}, prepare);
      recoverAlone(harness);
      let turns = harness.turns().length;
      await hours(harness, 72);
      assert.equal(harness.turns().length, turns);
      assertAsked(harness, new RegExp(`"Part a": ${text}`));
    });
  }

  it('shows an approval of a child on the row, with its name and what to approve', async () => {
    for (let [columnId, title] of [['quality-audit', 'Quality Audit'], ['commit-publish', 'Commit / Publish']]) {
      let harness = await started(['a'], {}, item => item.patchCard('a', {
        awaitingHuman: {
          stage: columnId,
          action: 'audit',
          at: 1,
        },
      }, { columnId }));
      recoverAlone(harness);
      let turns = harness.turns().length;
      await hours(harness, 72);
      let row = harness.row('T-1');
      assert.equal(row.status, 'Waiting for user', columnId);
      assert.ok(row.notification.includes(`Part a: Approve the finished work in "${title}"`), row.notification);
      assert.equal(asked(harness).length, 1);
      assert.equal(harness.turns().length, turns);
      assert.equal(harness.service.cardWaiting(MAIN).cause, 'child_cards', 'MAIN itself asks nothing');
    }
  });

  it('rests on a paused child, one that waits for it and one that asks, but names a silent one beside them', async () => {
    let harness = await started(['a', 'b', 'c'], {}, item => {
      item.patchCard('a', {}, { blockers: [WORKFLOW_PAUSE_REASON] });
      dependOn(item, 'b', 'a');
      item.closeChild('c', {
        column: 'needs-decision',
        audit: null,
      });
    });
    recoverAlone(harness);
    await harness.finish(MAIN, 'WAIT_FOR: a, b, c | the parts\nWORKFLOW_RESULT: completed');
    await harness.tick();
    let turns = harness.turns().length;
    await hours(harness, 3);
    assert.equal(harness.service.cardWaiting(MAIN).cause, 'child_cards');
    assert.equal(hasActiveEscalation(harness.card()), false);
    assert.equal(asked(harness).length, 1, 'the question of the child');
    harness.patchCard('b', { dependencyBlock: undefined }, {
      lifecycle: 'idle',
      dependsOn: [],
      columnId: 'in-progress',
    });
    await hours(harness, 3);
    assert.match(harness.row('T-1').notification, new RegExp(`"Part b": ${NOBODY}`));
    assert.doesNotMatch(harness.card().metadata.escalation.detail, /Part a|Part c/);
    assert.equal(harness.turns().length, turns);
  });

  it('keeps the question when a stopped child only changes', async () => {
    let harness = await started(['a'], {}, item => block(item, ['No access to the design files.']));
    recoverAlone(harness);
    await hours(harness, 3);
    harness.patchCard('a', {}, { updatedAt: harness.clock.value });
    await harness.tick();
    await harness.poll();
    assertAsked(harness, /No access/);
  });

  it('keeps a turn of MAIN that waits in the queue, and the reply it carries', async () => {
    let harness = await started(['a'], {}, item => block(item, ['No access to the design files.']));
    recoverAlone(harness);
    let turns = harness.turns().length;
    await hours(harness, 3);
    harness.service.updateWorkflowBoard({
      patch: {
        automation: {
          globalParallelLimit: 1,
        },
      },
      actor: 'test',
      reason: 'test',
    });
    harness.readyCard('other', { columnId: 'ready' });
    await harness.tick();
    assert.equal(harness.runOf('other').status, 'running');
    harness.service.replyToCard({
      cardId: MAIN,
      body: 'Use the archive.',
    }, HUMAN);
    // The other card works on; its lease is renewed, so only MAIN waits.
    for (let pass = 0; pass < 5; pass++) {
      harness.clock.value += DAY / 48;
      harness.sg.merge('workflowLeases/other', { leaseExpiresAt: harness.clock.value + DAY }, 'test');
      harness.sg.merge(`workflowRuns/${harness.runOf('other').id}`, { updatedAt: harness.clock.value }, 'test');
      await harness.tick();
      // Also before the host has named the reason of the wait.
      let [entry] = harness.service.listQueueEntries(harness.board.id).filter(item => item.cardId === MAIN);
      harness.sg.merge(`workflowQueueEntries/${entry.admissionId}`, { capacityWait: null }, 'test');
      harness.service.escalateStaleCards(harness.board.id);
      assert.equal(harness.card().columnId, 'ready', `pass ${pass}`);
      assert.equal(hasActiveEscalation(harness.card()), false);
    }
    assert.equal(harness.turns().length, turns);
    await harness.finish('other', 'WORKFLOW_RESULT: rejected');
    await harness.tick();
    assert.equal(harness.turns().length, turns + 1, 'the reply gets its turn');
  });

  it('asks about a child that waits for a stopped one, also in a circle', async () => {
    let harness = await started(['a', 'b'], {}, item => {
      for (let [id, upstream] of [['a', 'b'], ['b', 'a']]) {
        item.patchCard(id, {
          dependencyBlock: {
            blockedAt: item.clock.value,
          },
        }, {
          lifecycle: 'blocked',
          dependsOn: [
            {
              cardId: upstream,
            },
          ],
        });
      }
    });
    recoverAlone(harness);
    let turns = harness.turns().length;
    await hours(harness, 3);
    assert.equal(harness.turns().length, turns);
    assertAsked(harness, /"Part a": It waits for "Part b" in a circle of cards that wait for each other\./);
  });

  it('keeps the board working when a child is on a board that no longer exists', async () => {
    let harness = await started(['a'], {}, item => item.patchCard('a', {}, { boardId: 'gone' }));
    recoverAlone(harness);
    harness.readyCard('other', { columnId: 'backlog' });
    let turns = harness.turns().length;
    assert.equal(harness.service.cardWaiting(MAIN), null);
    assert.equal(harness.service.cardWaiting('a'), null);
    assert.ok(harness.service.auditBoardLiveness(harness.board.id).frozen.some(item => item.cardId === MAIN));
    assert.ok(harness.service.getBoardProjection({ boardId: harness.board.id }).cards.some(card => card.id === 'other'));
    await hours(harness, 3);
    assert.equal(harness.turns().length, turns);
    assert.ok(harness.turns('other').length, 'other cards go on');
    assertAsked(harness, /"Part a": Its board no longer exists\./);

    harness.service.replyToCard({
      cardId: MAIN,
      body: 'Go on without it.',
    }, HUMAN);
    await harness.tick();
    assert.equal(harness.turns().at(-1).status, 'running', 'MAIN can read the answer');
    await harness.finish(MAIN, 'WAIT_FOR: a | the part\nWORKFLOW_RESULT: completed');
    for (let minute = 0; minute < 20; minute++) {
      harness.clock.value += 60_000;
      await harness.tick();
    }
    assert.equal(harness.turns().length, turns + 1, 'one turn for the answer');
    await hours(harness, 24);
    assert.equal(harness.turns().length, turns + 1);
    assert.equal(harness.row('T-1').status, 'Waiting for user', 'the owner is asked again');
  });

  it('wakes once for a closed child after a long wait and a restart', async () => {
    let harness = await started(['a']);
    recoverAlone(harness);
    let turns = harness.turns().length;
    await assertRests(harness, turns, CHILDREN);
    await harness.close();
    harnesses = [];

    let restarted = open({
      rows: [],
      dir: harness.dir,
    });
    await assertRests(restarted, turns, CHILDREN);
    restarted.closeChild('a');
    assert.notEqual(restarted.service.cardWaiting(MAIN)?.cause, 'child_cards');
    await restarted.tick();
    await restarted.tick();
    assert.equal(restarted.turns().length, turns + 1);
  });

  it('is reported when its last turn does not match the card or no child is open', async () => {
    let changes = {
      'older revision': harness => harness.patchCard(MAIN, {
        tracker: {
          ...harness.card().metadata.tracker,
          workRevision: harness.card().metadata.tracker.revision + 1,
        },
      }),
      'closed children': harness => harness.closeChild('a'),
    };
    for (let [name, change] of Object.entries(changes)) {
      let harness = await started(['a']);
      await change(harness);
      let { frozen, escalated } = stall(harness);
      assert.ok(frozen.includes(MAIN), name);
      assert.ok(escalated.includes(MAIN), name);
    }
  });

  // The task text fails as long as `failures` lasts: by default that of MAIN, or where `caller` reads the state.
  function breakPrompt(harness, failures, caller = 'waitingBelowBlock') {
    let { get } = harness.sg;
    let left = failures;
    harness.sg.get = function (path) {
      if (left && new Error().stack.includes(caller)) {
        left--;
        throw new Error('EBUSY: resource busy.');
      }
      return get.call(this, path);
    };
    return () => {
      harness.sg.get = get;
    };
  }

  it('builds the task text of MAIN again after a passing error, with the reply of the owner', async () => {
    let harness = await started(['a'], {}, item => block(item, ['No access to the design files.']));
    recoverAlone(harness);
    let turns = harness.turns().length;
    let restore = breakPrompt(harness, 1);
    harness.service.replyToCard({
      cardId: MAIN,
      body: 'Use the archive.',
    }, HUMAN);
    await hours(harness, 2);
    restore();
    assert.equal(harness.turns().length, turns + 1);
    assert.equal(harness.turns().at(-1).status, 'running');
    assert.match(harness.pool.calls.at(-1).prompt, /Use the archive\./);
    assert.equal(harness.card().metadata.orchestratorBlock, undefined);
  });

  it('asks the owner once when the task text of MAIN cannot be built, and keeps every reply for the next turn', async () => {
    let harness = await started(['a'], {}, item => block(item, ['No access to the design files.']));
    recoverAlone(harness);
    let turns = harness.turns().length;
    let restore = breakPrompt(harness, Infinity);
    harness.service.replyToCard({
      cardId: MAIN,
      body: 'Use the archive.',
    }, HUMAN);
    await hours(harness, 34);
    restore();
    assert.equal(harness.turns().length, turns + 1, 'one failed run after the retries');
    assertAsked(harness, /task text could not be built \(EBUSY: resource busy\.\)/);
    let calls = harness.pool.calls.length;
    harness.service.replyToCard({
      cardId: MAIN,
      body: 'Corrected.',
    }, HUMAN);
    await hours(harness, 1);
    assert.equal(harness.turns().length, turns + 2);
    assert.equal(harness.pool.calls.length, calls + 1);
    assert.match(harness.pool.calls.at(-1).prompt, /Use the archive\.[^]*Corrected\./);
  });

  // The pool refuses the delegations of a card as long as `fails` says so, or throws `error`.
  function refuseStarts(harness, cardId, fails, error) {
    let { proxy } = harness.pool;
    let { requestFromChild } = proxy;
    let attempts = 0;
    proxy.requestFromChild = async (server, method, payload, ...rest) => {
      if (payload?.name !== 'delegate_task' || !payload.arguments.prompt.includes(`Workflow card id: ${cardId}\n`)) {
        return requestFromChild(server, method, payload, ...rest);
      }
      attempts++;
      if (!fails(attempts)) return requestFromChild(server, method, payload, ...rest);
      if (error) throw error;
      return {
        content: [{ type: 'text', text: 'Agent \'x\' could not be resolved.' }],
        isError: true,
      };
    };
    return () => attempts;
  }

  // The real board loop every ten minutes. MAIN ends each of its turns with a wait.
  async function loop(harness, hourCount, tickMs = DAY / 144, inTurn = () => {}) {
    for (let pass = 0; pass < hourCount * HOUR / tickMs; pass++) {
      harness.clock.value += tickMs;
      await harness.service.reconcileTick.tickOnce();
      if (harness.runOf(MAIN).status === 'running') {
        inTurn();
        await harness.finish(MAIN, 'WAIT_FOR: a | the part\nWORKFLOW_RESULT: completed');
      }
    }
    await harness.poll();
  }

  it('stops a child that can never start, wakes MAIN with the reason and asks the owner once', async () => {
    let attempts;
    let harness = await started(['a'], {}, item => {
      attempts = refuseStarts(item, 'a', () => true);
      item.patchCard('a', {}, { columnId: 'ready' });
    });
    let turns = harness.turns().length;
    await loop(harness, 12);
    assert.equal(attempts(), 6);
    assert.match(harness.card('a').metadata.orchestratorBlock.detail, /did not start 6 times in a row.*Agent 'x' could not be resolved\./);
    assert.equal(harness.turns().length, turns + 1, 'MAIN reads the stop once');
    assert.match(harness.pool.calls.at(-1).prompt, /Agent 'x' could not be resolved\./);
    assertAsked(harness, /"Part a": .*did not start 6 times in a row.*Agent 'x' could not be resolved\./);

    harness.service.createOrUpdateCard({
      ...harness.card('a'),
      body: 'With another agent.',
      actor: 'test',
    });
    await loop(harness, 2);
    assert.equal(attempts(), 12, 'a changed card tries again, up to the cap');
    harness.service.addCardComment({
      cardId: 'a',
      body: 'Seen.',
    }, HUMAN);
    harness.service.createOrUpdateCard({
      ...harness.card('a'),
      metadata: {
        ...harness.card('a').metadata,
        note: 'Seen.',
      },
      actor: 'test',
    });
    await loop(harness, 2);
    assert.equal(attempts(), 12, 'a comment or a note changes nothing');
    harness.service.replyToCard({
      cardId: 'a',
      body: 'Try again.',
    }, HUMAN);
    await loop(harness, 2);
    assert.equal(attempts(), 18, 'so does a reply');
  });

  it('starts a child and MAIN again by itself after an outage of the pool, whatever the tick', async () => {
    let outages = {
      'an error as any other': [
        new Error('Server not running'),
        8,
      ],
      'no process of the pool': [
        Object.assign(new Error('Server not running: "agent-pool".'), {
          code: 'server_not_running',
          server: 'agent-pool',
        }),
        90,
      ],
    };
    for (let [name, [error, minutes]] of Object.entries(outages)) {
      for (let cardId of ['a', MAIN]) {
        for (let tickMs of minutes > 60 ? [60_000] : [1_000, 60_000]) {
          let label = `${name}, ${cardId}, ${tickMs}`;
          let harness = await started(['a'], {}, item => item.patchCard('a', {}, { columnId: cardId === 'a' ? 'ready' : 'backlog' }));
          let ends = Infinity;
          let attempts = refuseStarts(harness, cardId, () => harness.clock.value < ends, error);
          harness.service.replyToCard({
            cardId,
            body: 'Use the archive.',
          }, HUMAN);
          if (cardId === 'a') await harness.finish('a', 'WORKFLOW_RESULT: completed');
          ends = harness.clock.value + minutes * 60_000 + 30_000;
          await loop(harness, 60_000 / HOUR, tickMs);
          await loop(harness, (minutes - 1) / 60, 60_000);
          assert.ok(attempts() >= 1 && attempts() <= (minutes > 60 ? minutes : 2), `${label}: ${attempts()} attempts`);
          let waiting = harness.service.cardWaiting(cardId);
          assert.deepEqual([waiting.reason, waiting.cause], ['capacity', minutes > 60 ? 'server_not_running' : 'start_failed'], label);
          assert.match(waiting.message, /Server not running/);
          assert.match(harness.row('T-1').stage, /Server not running.* Next try /, label);
          await loop(harness, 0.5, 60_000);
          assert.ok(harness.turns(cardId).at(-1).taskIds.length, label);
          assert.match(harness.pool.calls.findLast(call => call.prompt.includes(`Workflow card id: ${cardId}\n`)).prompt, /Use the archive\./, label);
          assert.equal(harness.card(cardId).metadata.orchestratorBlock, undefined, label);
          assert.equal(asked(harness).length, 0, label);
        }
      }
    }
  });

  it('asks about a child that stops after MAIN had passing start errors', async () => {
    let harness = await started(['a'], {}, item => item.patchCard('a', {}, { columnId: 'in-progress' }));
    refuseStarts(harness, MAIN, attempt => attempt <= 3);
    harness.service.replyToCard({
      cardId: MAIN,
      body: 'Go on.',
    }, HUMAN);
    await loop(harness, 1);
    assert.equal(harness.turns().at(-1).status, 'completed');
    assert.equal(harness.card().recoveryFlags.includes('needs_audit'), false);
    block(harness, ['No access to the design files.']);
    await loop(harness, 5);
    assertAsked(harness, /"Part a": No access to the design files\./);
  });

  it('finds a stalled MAIN behind an error flag without a driver', async () => {
    let harness = await started(['a'], {}, item => block(item, ['No access to the design files.']));
    harness.patchCard(MAIN, {}, { recoveryFlags: ['needs_audit'] });
    harness.clock.value += 2 * HOUR;
    assert.equal(harness.service.auditBoardLiveness(harness.board.id).frozen.some(item => item.cardId === MAIN), true);
    await loop(harness, 3);
    assertAsked(harness, /"Part a": No access to the design files\./);
  });

  it('lets MAIN order a child that cannot start once more, then asks the owner', async () => {
    let attempts;
    let harness = await started(['a'], {}, item => {
      attempts = refuseStarts(item, 'a', () => true);
      item.patchCard('a', {}, { columnId: 'ready' });
    });
    let turns = harness.turns().length;
    let order = () => harness.service.replyToCard({
      cardId: 'a',
      body: 'Try again.',
    }, AGENT);
    await loop(harness, 24, undefined, order);
    assert.equal(attempts(), 12);
    assert.equal(harness.turns().length, turns + 2);
    assertAsked(harness, /Agent 'x' could not be resolved\./);
    harness.service.replyToCard({
      cardId: MAIN,
      body: 'The agent is back.',
    }, HUMAN);
    await loop(harness, 3, undefined, order);
    assert.equal(attempts(), 18, 'the answer of the owner allows another order');
  });

  it('starts a child after a few passing errors without a question', async () => {
    let harness = await started(['a'], {}, item => refuseStarts(item, 'a', attempt => attempt <= 5));
    harness.patchCard('a', {}, { columnId: 'ready' });
    let turns = harness.turns().length;
    await loop(harness, 1.5);
    assert.equal(harness.turns('a').filter(run => run.status === 'failed').length, 5);
    assert.equal(harness.turns('a').some(run => run.status === 'running'), true);
    assert.equal(harness.card('a').metadata.orchestratorBlock, undefined);
    assert.equal(harness.turns().length, turns);
    assert.equal(asked(harness).length, 0);
  });

  it('gives a child resumed after a long pause its attempts before it asks', async () => {
    let attempts;
    let harness = await started(['a'], {}, item => {
      attempts = refuseStarts(item, 'a', attempt => attempt <= 2);
      item.patchCard('a', {}, { blockers: [WORKFLOW_PAUSE_REASON] });
    });
    harness.patchCard('a', { enteredColumnAt: harness.clock.value }, { columnId: 'ready' });
    await loop(harness, 3);
    assert.equal(attempts(), 0);
    await harness.service.resumeWorkItem({ cardId: 'a' });
    for (let pass = 1; pass <= 3; pass++) {
      await loop(harness, 1 / 6);
      assert.equal(attempts(), pass);
      assert.equal(asked(harness).length, 0);
      assert.equal(hasActiveEscalation(harness.card()), false);
    }
    assert.equal(harness.runOf('a').status, 'running');
  });

  it('stops a child whose task text fails only for the resolved route', async () => {
    for (let [failures, failed] of [
      [2, 2],
      [Infinity, 6],
    ]) {
      let restore;
      let harness = await started(['a'], {}, item => {
        // The route turns out to have no hub, so the text is built a second time.
        item.pool.proxy.portalMcpUrl = null;
        restore = breakPrompt(item, failures, 'resolveStagePrompt');
        item.patchCard('a', {}, { columnId: 'ready' });
      });
      await loop(harness, failures === 2 ? 1 : 4);
      restore();
      assert.equal(harness.turns('a').filter(run => run.status === 'failed').length, failed);
      assert.equal(harness.turns('a').some(run => run.taskIds.length), failures === 2);
      assert.equal(Boolean(harness.card('a').metadata.orchestratorBlock), failures !== 2);
      assert.equal(asked(harness).length, failures === 2 ? 0 : 1);
    }
  });

  it('does not take a note or another write on a silent child for work', async () => {
    let harness = await started(['a'], {}, item => item.patchCard('a', {}, { columnId: 'in-progress' }));
    for (let pass = 0; pass < 12; pass++) {
      harness.service.addCardComment({
        cardId: 'a',
        body: `Note ${pass}`,
      }, HUMAN);
      await loop(harness, 0.5);
    }
    assertAsked(harness, /"Part a": No agent is working on it/);
  });

  it('asks the owner when MAIN itself cannot start, and tries again after the answer', async () => {
    let harness = await started(['a'], {}, item => block(item, ['No access to the design files.']));
    let attempts = refuseStarts(harness, MAIN, attempt => attempt <= 6);
    harness.service.replyToCard({
      cardId: MAIN,
      body: 'Use the archive.',
    }, HUMAN);
    await loop(harness, 12);
    assert.equal(attempts(), 6);
    assertAsked(harness, /did not start 6 times in a row.*Agent 'x' could not be resolved\./);
    harness.service.replyToCard({
      cardId: MAIN,
      body: 'Corrected.',
    }, HUMAN);
    await loop(harness, 1);
    assert.equal(attempts(), 7);
    assert.match(harness.pool.calls.at(-1).prompt, /Use the archive\.[^]*Corrected\./);
  });

  it('counts an independent audit of a child as work only while its task shows life', async () => {
    let audits = {
      'a task that still streams': [{ status: 'running' }, true, false],
      'a silent task whose process runs': [{ status: 'running', continuity: { outcome: 'process_alive' } }, false, false],
      'a streaming task of an unidentified process': [
        {
          status: 'running',
          continuity: {
            outcome: 'process_unverified',
          },
        }, true, false,
      ],
      'an old record': [{ status: 'running' }, false, true],
      'an old record of an unidentified process': [
        {
          status: 'running',
          continuity: {
            outcome: 'process_unverified',
          },
        }, false, true,
      ],
      'an old queued record': [{ status: 'queued' }, false, true],
    };
    for (let [name, [task, streams, asks]] of Object.entries(audits)) {
      let harness = await started(['a'], {}, item => item.patchCard('a', {
        independentAudit: {
          id: 'audit-a',
          status: 'running',
          taskId: 'task-review',
          requestedAt: item.clock.value,
        },
      }, { columnId: 'quality-audit' }));
      recoverAlone(harness);
      let turns = harness.turns().length;
      let show = () => harness.sg.merge('tasks/task-review', {
        ...task,
        lastEventAt: harness.clock.value,
      }, 'test');
      show();
      for (let hour = 0; hour < 48; hour++) {
        harness.clock.value += DAY / 24;
        if (streams) show();
        await harness.tick();
      }
      await harness.poll();
      assert.equal(harness.turns().length, turns, name);
      if (asks) assertAsked(harness, /"Part a": Its independent audit gives no sign of life\./);
      else assert.equal(asked(harness).length, 0, name);
    }
  });

  it('lets a silent independent audit run as long as its route allows', async () => {
    let harness = await started(['a'], {}, item => {
      item.patchCard('a', {
        independentAudit: {
          id: 'audit-a',
          status: 'running',
          taskId: 'task-review',
          requestedAt: item.clock.value,
          routing: {
            limits: {
              hardSeconds: 5 * 3600,
            },
          },
        },
      }, { columnId: 'quality-audit' });
      item.sg.merge('tasks/task-review', { status: 'running' }, 'test');
    });
    recoverAlone(harness);
    await hours(harness, 9);
    assert.equal(asked(harness).length, 0);
    await hours(harness, 5);
    assertAsked(harness, /no sign of life/);
  });

  it('names a used up budget that stops the board, not a pause of a person', async () => {
    let harness = await started(['a']);
    recoverAlone(harness);
    let board = harness.service.ensureBoard(harness.board.id);
    let halt = metadata => harness.sg.commit([
      {
        op: 'set',
        path: `workflowBoards/${board.id}`,
        value: {
          ...harness.service.ensureBoard(board.id),
          mode: 'paused',
          metadata: {
            ...board.metadata,
            ...metadata,
          },
        },
      },
    ], 'test');
    stopChild(harness, 'a', 'undecided', 'It ended.');
    await readNews(harness, harness.turns().length);
    harness.patchCard('a', { orchestratorBlock: undefined });
    halt({
      budgetBreaker: {
        breaches: [
          {
            dimension: 'tokens',
            spent: 12,
            limit: 10,
          },
        ],
      },
    });
    await hours(harness, 3);
    assertAsked(harness, /"Part a": Its board is paused because the budget is used up \(tokens 12\/10\)\./);

    harness.service.updateWorkflowBoard({
      patch: {
        mode: 'autonomous',
      },
      actor: 'test',
      reason: 'test',
    });
    assert.equal(harness.service.ensureBoard(board.id).metadata.budgetBreaker, undefined, 'a later pause is a person\'s');
  });

  it('reads only the child cards of a card, not the content of the whole board', async () => {
    let harness = await delivered();
    harness.readyCard('unrelated', { columnId: 'backlog' });
    let reads = 0;
    let cards = harness.sg.get('workflowCards');
    let counted = Object.defineProperty({ ...cards.unrelated }, 'title', {
      enumerable: true,
      get() {
        reads++;
        return 'Unrelated';
      },
    });
    let get = harness.sg.get;
    harness.sg.get = function (path) {
      return path === 'workflowCards' ? {
        ...cards,
        unrelated: counted,
      } : get.call(this, path);
    };
    try {
      assert.equal(harness.service.cardWaiting(MAIN).reason, 'acceptance');
    } finally {
      harness.sg.get = get;
    }
    assert.equal(reads, 0);
  });
});

describe('what wakes MAIN while its child cards work', () => {
  it('leaves MAIN resting between the stages of a child and wakes it once when the child closes', async () => {
    let harness = await started();
    let turns = harness.turns().length;
    harness.patchCard('a', {}, { columnId: 'ready' });
    await harness.finish('a', 'Plan: build it.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute');
    await harness.tick();
    assert.equal(harness.runOf('a').routing.stage, 'execute');
    await harness.finish('a', 'Implemented.\nWORKFLOW_RESULT: completed');
    assert.deepEqual(harness.card().metadata.returns.filter(item => item.routed), [], 'a finished stage is not reported');
    await harness.tick();
    await harness.tick();
    assert.equal(harness.turns().length, turns);
    harness.closeChild('a');
    await harness.tick();
    await harness.tick();
    assert.equal(harness.turns().length, turns + 1);
    await harness.finish(MAIN, 'WAIT_FOR: b | the other part\nWORKFLOW_RESULT: completed');
    await harness.tick();
    assert.equal(harness.turns().length, turns + 1);
    harness.closeChild('b');
    await harness.tick();
    assert.equal(harness.turns().length, turns + 2);
  });

  it('reports a stop whose run ended before the last MAIN turn but was recorded after it started', async () => {
    let harness = await started();
    let undecided = 'Looked at it.\nWORKFLOW_RESULT: completed';
    harness.patchCard('a', {}, { columnId: 'ready' });
    let [taskId] = harness.runOf('a').taskIds;
    let endedAt = harness.clock.value++;
    harness.closeChild('b');
    await harness.tick();
    let turns = harness.turns().length;
    assert.ok(harness.runOf(MAIN).startedAt > endedAt, 'the MAIN turn started after the run ended');
    await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, new Map([
      [
        taskId,
        {
          id: taskId,
          status: 'completed',
          completedAt: endedAt,
          events: [{ text: undecided }],
        },
      ],
      ...harness.runOf(MAIN).taskIds.map(id => [id, { id, status: 'running', events: [] }]),
    ]));
    assert.equal(harness.card('a').metadata.orchestratorBlock?.at, endedAt);
    let wait = 'WAIT_FOR: a | the stopped part\nWORKFLOW_RESULT: completed';
    await harness.finish(MAIN, wait);
    await harness.tick();
    assert.equal(harness.turns().length, turns + 1, 'the turn that ran could not read the stop');
    await harness.finish(MAIN, wait);
    await harness.tick();
    assert.equal(harness.turns().length, turns + 1, 'it is reported once');
  });

  it('starts no turn for a finished stage an earlier version queued while the child is open', async () => {
    let harness = await started();
    let turns = harness.turns().length;
    harness.patchCard(MAIN, {
      returns: [
        {
          eventId: 'routed-stage',
          kind: 'completed',
          terminal: true,
          actionable: true,
          routed: true,
          correlationId: MAIN,
          payload: {
            fromCardId: 'a',
          },
          raisedAt: harness.clock.value,
        },
      ],
    });
    await harness.tick();
    assert.equal(harness.turns().length, turns);
    harness.closeChild('a');
    await harness.tick();
    assert.equal(harness.turns().length, turns + 1, 'the closing is reported');
  });

  it('shows the new question of a child on the row while MAIN itself waits for the owner, without a turn', async () => {
    let harness = await started();
    let asked = () => harness.alerts.filter(alert => alert.reason === 'task_needs_decision');
    let link = `https://review.example.test/${'part/'.repeat(80)}a`;
    harness.closeChild('b');
    await harness.tick();
    await harness.finish(MAIN, 'ESCALATION_DETAIL: Which margin?\nWORKFLOW_RESULT: needs_human');
    await harness.tick();
    await harness.poll();
    assert.match(harness.row('T-1').notification, /Which margin\?/);
    assert.equal(asked().length, 1);

    let turns = harness.turns().length;
    await harness.finish('a', `ESCALATION_DETAIL: Please review the draft and say whether the colours fit. Review: ${link}\nWORKFLOW_RESULT: needs_human`);
    await harness.tick();
    await harness.poll();
    let { status, notification } = harness.row('T-1');
    assert.equal(status, 'Waiting for user');
    assert.match(notification, /Which margin\?/);
    assert.match(notification, /Part a: Please review the draft/);
    assert.equal(notification.match(/https:\S*/g).join(), link, 'the review link is complete and stands once');
    assert.equal(harness.turns().length, turns, 'no turn is spent on it');
    assert.ok(harness.card().metadata.returns.some(item => /Card a .* asks a person: Please review/.test(item.detail)), 'MAIN holds the question for its next turn');
    assert.equal(asked().length, 2);
    assert.doesNotMatch(asked()[1].message, /Which margin/, 'only the new question is announced');

    await harness.tick();
    await harness.poll();
    assert.equal(asked().length, 2);

    harness.service.replyToCard({
      cardId: MAIN,
      body: 'Wide.',
    }, HUMAN);
    await harness.tick();
    await harness.poll();
    assert.equal(harness.turns().length, turns + 1);
    await harness.finish(MAIN, 'WAIT_FOR: a | the review\nWORKFLOW_RESULT: completed');
    await harness.tick();
    await harness.poll();
    assert.equal(harness.row('T-1').status, 'Waiting for user');
    assert.ok(harness.row('T-1').notification.includes(link));
    assert.doesNotMatch(harness.row('T-1').notification, /Which margin/);
    assert.equal(asked().length, 2, 'the open question is not announced again');
  });

  it('shows neither an answered question nor an older answer again while the reply is worked on', async () => {
    let harness = await started();
    let asked = () => harness.alerts.filter(alert => alert.reason === 'task_needs_decision').length;
    let old = 'No further owner decision is needed now.';
    harness.service.answerOwner({
      cardId: MAIN,
      body: old,
    }, AGENT);
    await harness.poll();
    assert.equal(harness.row('T-1').notification, old);
    harness.closeChild('b');
    await harness.tick();
    await harness.finish(MAIN, 'ESCALATION_DETAIL: Which margin?\nWORKFLOW_RESULT: needs_human');
    await harness.tick();
    await harness.poll();
    assert.match(harness.row('T-1').notification, /Which margin/);
    assert.equal(asked(), 1);

    harness.service.replyToCard({
      cardId: MAIN,
      body: 'Wide.',
    }, HUMAN);
    assert.equal(harness.card().columnId, 'needs-decision');
    await harness.poll();
    assert.doesNotMatch(harness.row('T-1').notification, /Needs decision/, 'the reply waits for the board');
    assert.equal(harness.row('T-1').status, 'In progress');
    assert.equal(asked(), 1);

    await harness.tick();
    await harness.poll();
    assert.equal(harness.turns().at(-1).status, 'running');
    assert.doesNotMatch(harness.row('T-1').notification, /No further owner decision/);
    await harness.finish(MAIN, 'ESCALATION_DETAIL: Which colour?\nWORKFLOW_RESULT: needs_human');
    await harness.tick();
    await harness.poll();
    assert.match(harness.row('T-1').notification, /Which colour/);
    assert.equal(asked(), 2);
  });

  it('keeps the open question on the row beside an answer to the owner, in whichever order they come', async () => {
    let harness = await started();
    let note = () => harness.row('T-1').notification;
    let answer = body => harness.service.answerOwner({
      cardId: MAIN,
      body,
    }, AGENT);
    harness.closeChild('b');
    await harness.tick();
    answer('The margin is wide now.');
    await harness.finish(MAIN, 'ESCALATION_DETAIL: Which margin?\nWORKFLOW_RESULT: needs_human');
    await harness.tick();
    await harness.poll();
    assert.equal(harness.row('T-1').status, 'Waiting for user');
    assert.match(note(), /Which margin\?/, 'one poll sees the answer and the question');
    assert.match(note(), /The margin is wide now\./);

    answer('Both fit.');
    await harness.poll();
    assert.match(note(), /Which margin\?/);
    assert.match(note(), /Both fit\./);
    let shown = note();
    await harness.poll();
    assert.equal(note(), shown);

    harness.service.replyToCard({
      cardId: MAIN,
      body: 'Wide.',
    }, HUMAN);
    await harness.tick();
    answer('Taken.');
    await harness.poll();
    assert.equal(note(), 'Taken.', 'an answer given while the turn runs');
  });

  function answerFrom(harness, body) {
    let result = harness.service.answerOwner({
      cardId: MAIN,
      body,
    }, AGENT);
    assert.equal(result.ok, true);
  }

  it('keeps an answer on the row while MAIN works on another task and a child closes', async () => {
    let harness = await started(['a', 'b'], {
      rows: [
        LAYOUT,
        THEME,
      ],
    });
    answerFrom(harness, 'The margin is wide now.');
    await harness.poll();
    assert.equal(harness.row('T-1').notification, 'The margin is wide now.');
    assert.equal(harness.turns('tracker-t-2').at(-1).status, 'running');
    harness.closeChild('b');
    await harness.tick();
    await harness.poll();
    assert.equal(harness.row('T-1').notification,
      'Waiting: capacity (orchestrator_busy). Orchestrator retries Tasks when capacity is available.'
      + '\n\nThe margin is wide now.');
    await harness.finish('tracker-t-2', `WAIT_FOR: ${MAIN} | the layout\nWORKFLOW_RESULT: completed`);
    await harness.tick();
    await harness.poll();
    assert.equal(harness.turns().at(-1).status, 'running');
    assert.equal(harness.row('T-1').notification, 'The margin is wide now.');
  });

  it('keeps an answer below the question of MAIN and a later one of a child until the owner replies', async () => {
    let harness = await started();
    let note = () => harness.row('T-1').notification;
    answerFrom(harness, 'The margin is wide now.');
    await harness.poll();
    harness.closeChild('b');
    await harness.tick();
    await harness.finish(MAIN, 'ESCALATION_DETAIL: Which colour?\nWORKFLOW_RESULT: needs_human');
    await harness.tick();
    await harness.poll();
    assert.match(note(), /Which colour\?[^]*\n\nThe margin is wide now\.$/);
    await harness.finish('a', 'ESCALATION_DETAIL: Which font?\nWORKFLOW_RESULT: needs_human');
    await harness.tick();
    await harness.poll();
    assert.match(note(), /Which colour\?[^]*Which font\?[^]*\n\nThe margin is wide now\.$/);
    harness.service.replyToCard({
      cardId: MAIN,
      body: 'Blue.',
    }, HUMAN);
    await harness.tick();
    await harness.poll();
    assert.doesNotMatch(note(), /The margin is wide now/);
    await harness.finish(MAIN, 'WAIT_FOR: a | the font\nWORKFLOW_RESULT: completed');
    await harness.tick();
    await harness.poll();
    assert.match(note(), /Which font/);
    assert.doesNotMatch(note(), /The margin is wide now/);
  });

  it('keeps an answer whose write was not confirmed, with and without a restart', async () => {
    for (let restart of [false, true]) {
      let harness = await started();
      let write = harness.source.updateRow;
      let refused = 0;
      harness.source.updateRow = async (rowKey, patch, guard, identity) => {
        if (refused++) return write(rowKey, patch, guard, identity);
        let rows = await harness.source.listRows();
        throw new WriteUnconfirmedError({
          ...createWriteCheck({
            rowKey,
            identity,
            patch,
            guard,
            rows,
          }),
          unanswered: true,
        });
      };
      harness.closeChild('b');
      await harness.tick();
      answerFrom(harness, 'The margin is wide now.');
      await harness.finish(MAIN, 'ESCALATION_DETAIL: Which colour?\nWORKFLOW_RESULT: needs_human');
      await harness.tick();
      await harness.poll();
      assert.ok(harness.alerts.some(alert => alert.reason === 'write_unconfirmed'));
      if (restart) {
        await harness.close();
        harnesses = [];
        harness = open({
          dir: harness.dir,
        });
      }
      await harness.poll();
      await harness.poll();
      assert.match(harness.row('T-1').notification, /Which colour\?\S*\n\nThe margin is wide now\.$/);
      await harness.finish('a', 'ESCALATION_DETAIL: Which font?\nWORKFLOW_RESULT: needs_human');
      await harness.tick();
      await harness.poll();
      assert.match(harness.row('T-1').notification, /Which font\?[^]*\n\nThe margin is wide now\.$/);
      harness.service.replyToCard({
        cardId: MAIN,
        body: 'Blue.',
      }, HUMAN);
      await harness.poll();
      assert.equal(harness.row('T-1').notification, 'Needs decision: Part a: Which font?');
    }
  });

  it('keeps an answer on a row that is assigned away and back', async () => {
    let harness = await started();
    answerFrom(harness, 'The margin is wide now.');
    await harness.poll();
    harness.editRow('T-1', { assignee: 'w2' });
    await harness.poll();
    assert.match(harness.row('T-1').notification, /^Released by [^]+\n\nThe margin is wide now\.$/);
    harness.editRow('T-1', {
      assignee: 'w1',
      status: 'New',
    });
    await harness.settle();
    await harness.poll();
    assert.ok(harness.row('T-1').claim);
    assert.equal(harness.row('T-1').notification, 'The margin is wide now.');
  });

  it('drops an answer and the old note when the text changed before the task came back', async () => {
    for (let answered of [true, false]) {
      let harness = await started();
      if (answered) answerFrom(harness, 'The margin is wide now.');
      await harness.poll();
      harness.editRow('T-1', { assignee: 'w2' });
      await harness.poll();
      assert.match(harness.row('T-1').notification, /^Released by /);
      harness.editRow('T-1', {
        assignee: 'w1',
        status: 'New',
        ...(answered ? { title: 'Layout without a margin' } : {}),
      });
      await harness.settle();
      await harness.poll();
      assert.ok(harness.row('T-1').claim);
      assert.doesNotMatch(harness.row('T-1').notification, /Released by|The margin is wide now/);
    }
  });

  it('does not repeat the receipt for an edit with the result', async () => {
    let harness = await started(['a']);
    harness.closeChild('a');
    await harness.tick();
    harness.patchCard(MAIN, {
      ownerAnswer: {
        key: 'receipt-2',
        text: 'Input revision 2 received.',
      },
    });
    await harness.finish(MAIN, REPORT);
    await harness.tick();
    await harness.poll();
    assert.equal(harness.row('T-1').status, 'Ready for Review');
    assert.doesNotMatch(harness.row('T-1').notification, /Input revision/);
  });

  it('shows an open question again after a pause that did not answer it', async () => {
    for (let status of ['In progress', 'Waiting for user']) {
      let harness = await started();
      harness.closeChild('b');
      await harness.tick();
      answerFrom(harness, 'The margin is wide now.');
      await harness.finish(MAIN, 'ESCALATION_DETAIL: Which colour?\nWORKFLOW_RESULT: needs_human');
      await harness.tick();
      await harness.poll();
      let asked = harness.row('T-1').notification;
      assert.match(asked, /Which colour/);
      let alerts = harness.alerts.length;
      harness.editRow('T-1', { status: 'Paused' });
      await harness.poll();
      assert.match(harness.row('T-1').notification, /^Paused by /);
      harness.editRow('T-1', { status });
      await harness.poll();
      assert.equal(harness.row('T-1').notification, asked);
      assert.equal(harness.row('T-1').status, 'Waiting for user');
      assert.equal(harness.alerts.length, alerts, 'the question is not announced again');
      assert.equal(harness.card().metadata.humanAnswer, undefined);
    }
  });

  it('shows an answer of the last turn with the result, and only there', async () => {
    let harness = await started(['a']);
    harness.closeChild('a');
    await harness.tick();
    answerFrom(harness, 'The margin is wide now.');
    await harness.finish(MAIN, REPORT);
    await harness.tick();
    await harness.poll();
    assert.equal(harness.row('T-1').status, 'Ready for Review');
    assert.match(harness.row('T-1').notification, /^[^]+\n\nThe margin is wide now\.$/);
    harness.editRow('T-1', { status: 'New' });
    await harness.settle();
    await harness.tick();
    await harness.finish(MAIN, 'ESCALATION_DETAIL: Which colour?\nWORKFLOW_RESULT: needs_human');
    await harness.tick();
    await harness.poll();
    assert.match(harness.row('T-1').notification, /Which colour/);
    assert.doesNotMatch(harness.row('T-1').notification, /The margin is wide now/);

    let seen = await started(['a']);
    answerFrom(seen, 'The margin is wide now.');
    await seen.poll();
    seen.closeChild('a');
    await seen.tick();
    await seen.finish(MAIN, REPORT);
    await seen.tick();
    await seen.poll();
    assert.equal(seen.row('T-1').status, 'Ready for Review');
    assert.doesNotMatch(seen.row('T-1').notification, /The margin is wide now/, 'the result takes its place');
  });

  it('wakes MAIN for a failed run, a stopped child, a question and an edit of the owner', async () => {
    let wakes = {
      failure: harness => harness.patchCard(MAIN, {
        returns: [
          {
            eventId: 'routed-failed',
            kind: 'failed',
            terminal: true,
            actionable: true,
            routed: true,
            correlationId: MAIN,
            payload: {
              fromCardId: 'a',
            },
            raisedAt: harness.clock.value,
          },
        ],
      }),
      stop: harness => harness.patchCard('a', {
        orchestratorBlock: {
          cause: 'return_cap',
          detail: 'It keeps returning.',
          at: harness.clock.value++,
        },
      }),
      question: harness => harness.closeChild('a', {
        column: 'needs-decision',
        audit: null,
      }),
      async edit(harness) {
        harness.editRow('T-1', { description: 'Use wider margins.' });
        await harness.settle();
      },
    };
    for (let [name, wake] of Object.entries(wakes)) {
      let harness = await started();
      let turns = harness.turns().length;
      await wake(harness);
      await harness.tick();
      assert.equal(harness.turns().length, turns + 1, name);
      await harness.finish(MAIN, 'WAIT_FOR: a, b | the parts\nWORKFLOW_RESULT: completed');
      await harness.tick();
      assert.equal(harness.turns().length, turns + 1, `${name}, read once`);
    }
  });
});
