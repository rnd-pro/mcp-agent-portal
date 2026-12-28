import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { CONTEXT_RETRY_LIMIT } from '../../src/node/workflow-orchestrator-return.js';
import { processHistory } from '../../src/node/orchestration/process-history.js';
import { processFrame } from '../../web/services/graph-time-window.js';
import { buildHistoryGraph } from '../../web/services/agent-process-graph.js';
import { nodeDetailLines } from '../../web/services/graph-node-details.js';

// Every step outcome a worker, an auditor, a child card or a guard cannot settle returns to the project
// orchestrator; only the orchestrator's own needs_human ask or the anti-loop cap reaches the owner.
// Each case below reproduces a hold the pilot board produced.

function routeRefusal(reason, message, { kind = 'context', transient = false } = {}) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: {
      routing: {
        refused: true,
        kind,
        reason,
        message,
        stage: 'execute',
        ...(transient ? { transient: true } : {}),
      },
    },
  };
}

function makePool() {
  let pool = {
    answer: null,
    calls: [],
    proxy: {
      requestFromChild: async (server, _method, payload) => {
        if (server !== 'agent-pool') return { content: [{ type: 'text', text: JSON.stringify({ ok: true, files: [] }) }] };
        if (payload?.name !== 'delegate_task') return { content: [{ type: 'text', text: 'ok' }] };
        pool.calls.push(payload.arguments);
        let answer = typeof pool.answer === 'function' ? pool.answer(payload.arguments) : pool.answer;
        if (answer) return answer;
        let taskId = `${String(pool.calls.length).padStart(8, '0')}-0000-4000-8000-000000000000`;
        return { content: [{ type: 'text', text: `Started task ${taskId}` }] };
      },
      chatWsServer: { taskChatMap: new Map() },
    },
  };
  return pool;
}

describe('workflow board: every step outcome returns to the project orchestrator', () => {
  let tmpDir;
  let sg;
  let clock;
  let idSeq;
  let pool;
  let service;
  let board;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-orchestrator-return-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    clock = 1_000;
    idSeq = 0;
    pool = makePool();
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => clock++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: pool.proxy,
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
    board = service.ensureBoard();
    service.updateWorkflowBoard({ patch: { automation: { globalParallelLimit: 99, recovery: 'auto' } }, actor: 'test', reason: 'test' });
    for (let columnId of ['ready', 'in-progress']) {
      service.updateWorkflowColumn({ columnId, patch: { automation: { parallelLimit: 99 } }, actor: 'test', reason: 'test' });
    }
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function card(id, overrides = {}) {
    return service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Work item.',
      columnId: 'in-progress',
      projectId: 'pilot',
      owner: 'orchestrator',
      provider: 'claude',
      model: 'claude-sonnet-5-5',
      acceptanceCriteria: ['Done'],
      actor: 'test',
      ...overrides,
    }).card;
  }

  function seed(id, patch) {
    let current = service.getCard(id);
    sg.commit([{
      op: 'set',
      path: `workflowCards/${id}`,
      value: {
        ...current,
        ...patch,
        metadata: {
          ...current.metadata,
          ...patch.metadata,
        },
        version: current.version + 1,
      },
    }], 'test:seed');
    return service.getCard(id);
  }

  function ownerNotifications(id) {
    return Object.values(sg.get('workflowTransitions') ?? {})
      .filter(event => event.cardId === id && event.sideEffects?.some(effect => effect.channel === 'human_escalated'));
  }

  function runsOf(id) {
    return Object.values(sg.get('workflowRuns') ?? {}).filter(run => run.cardId === id);
  }

  async function deniedVerification() {
    let id = 'browser-verification';
    card(id);
    let args = { boardId: board.id };
    let settle = async (run, detail) => {
      let [taskId] = run.taskIds;
      let text = [
        'WORKFLOW_RESULT: blocked',
        'ESCALATION_KIND: insufficient_permission',
        'ESCALATION_DETAIL: ' + detail,
        'ESCALATION_SUGGESTION: Supply an authorized test result.',
      ].join('\n');
      let task = { id: taskId, status: 'completed', completedAt: ++clock, events: [{ text }] };
      await service.reconcileWorkflowRuntimeTasks(args, new Map([[taskId, task]]));
      assert.equal(service.getCard(id).metadata.escalation.kind, 'insufficient_permission');
      await service.reconcileWorkflowEscalations(args);
    };
    await service.orchestrateWorkItem({ cardId: id, mode: 'manual', force: true });
    assert.equal(runsOf(id)[0].roleRouting.stage, 'execute');
    await settle(runsOf(id)[0], 'No grant on the QA task.');
    assert.equal(pool.calls.length, 2);
    let orchestrator = runsOf(id).at(-1);
    assert.equal(orchestrator.roleRouting.stage, 'orchestrate');
    await settle(orchestrator, 'No authorized browser runner.');
    let stop = service.getCard(id).metadata.orchestratorBlock;
    assert.equal(stop.cause, 'insufficient_permission');
    assert.match(stop.detail, /No authorized browser runner/);
    assert.match(stop.nextAction, /authorized test result/);
    clock += 3_600_000;
    await service.reconcileWorkflowEscalations(args);
    await service.drainWorkflowQueue(board.id, {});
    // MAIN reads the stop of the project orchestrator before the owner is asked.
    assert.equal(pool.calls.length, 3);
    let main = runsOf(id).at(-1);
    assert.equal(main.projectOrchestrator, 'main');
    assert.equal(ownerNotifications(id).length, 0);
    await settle(main, 'No authorized browser runner.');
    clock += 3_600_000;
    await service.reconcileWorkflowEscalations(args);
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(pool.calls.length, 3, 'no turn starts without news');
    return { id, args };
  }

  it('delivers a denial once and waits for a reply if the orchestrator also lacks access', async () => {
    let { id, args } = await deniedVerification();
    let details = live => {
      let history = processHistory(sg, { cardId: id, cardWaiting: service.cardWaiting });
      let model = buildHistoryGraph(history, processFrame(history, { live }), { level: 'task', live });
      return nodeDetailLines(model.nodes.find(node => node.id === id));
    };
    let stopped = details(true);
    assert.ok(stopped.includes('Responsible: human'), stopped.join(' | '));
    let question = service.getCard(id).metadata.escalation.detail;
    assert.match(question, /No authorized browser runner\. Orchestrator: Supply an authorized test result\. MAIN could not decide/);
    assert.doesNotMatch(details(false).join(' '), /authorized browser runner/);
    let evidence = { cardId: id, replyId: 'evidence-1', resolve: false, body: 'Result available.' };
    assert.equal(service.replyToCard(evidence).ok, true);
    assert.equal(service.replyToCard(evidence).deduped, true);
    await service.reconcileWorkflowEscalations(args);
    await service.reconcileWorkflowEscalations(args);
    assert.equal(pool.calls.length, 4);
    assert.equal(runsOf(id).at(-1).roleRouting.stage, 'orchestrate');
    assert.doesNotMatch(details(true).join(' '), /authorized browser runner/);
  });

  it('wakes a permission hold once when a child finishes after the refusal', async () => {
    let { id, args } = await deniedVerification();
    card('verification', { parentCardId: id, columnId: 'done' });
    await service.reconcileWorkflowEscalations(args);
    await service.reconcileWorkflowEscalations(args);
    assert.equal(service.getCard(id).metadata.orchestratorBlock, undefined);
    service.escalateStaleCards(board.id);
    assert.equal(service.getCard(id).metadata.escalation, undefined, 'the question to the owner is withdrawn');
    await service.reconcileWorkflowEscalations(args);
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(pool.calls.length, 4);
    assert.equal(runsOf(id).at(-1).roleRouting.stage, 'orchestrate');
    assert.match(pool.calls.at(-1).prompt, /Card verification .*closed as done/);
  });

  it('(a) a route Agent Pool refused for selected_skill_missing returns to the orchestrator, bounded by the cap', async () => {
    service.updateWorkflowBoard({ patch: { automation: { orchestratorReturnCap: 2 } }, actor: 'test', reason: 'test' });
    card('skill');
    pool.answer = routeRefusal('selected_skill_missing', 'The orchestrator selected skill "missing-skill", which is not in Team Memory.');
    await service.orchestrateWorkItem({ cardId: 'skill', mode: 'manual', force: true });

    let returned = service.getCard('skill');
    assert.equal(returned.columnId, 'in-progress', 'the card is back with the orchestrator and stays put, not in the decision lane');
    assert.equal(returned.metadata.escalation.kind, 'rework');
    assert.match(returned.metadata.escalation.lastEscalation.detail, /selected_skill_missing/);
    assert.match(returned.metadata.escalation.lastEscalation.detail, /1 of 2 returns/);
    assert.equal(ownerNotifications('skill').length, 0, 'the owner is not asked');

    pool.answer = null;
    let woke = await service.reconcileWorkflowEscalations({ boardId: board.id });
    assert.ok(woke.reengaged.some(item => item.cardId === 'skill' && item.ok), 'the orchestrator is woken to decide');
    clock += 60 * 60 * 1000;
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(pool.calls.at(-1).stage, 'orchestrate', 'the orchestrator turn runs');

    // The same refusal keeps coming back: past the cap the board stops retrying.
    for (let refusal = 2; refusal <= 3; refusal += 1) {
      seed('skill', { columnId: 'in-progress', lifecycle: 'idle', metadata: { escalation: undefined, orchestratorTurn: undefined } });
      for (let run of runsOf('skill')) sg.commit([{ op: 'set', path: `workflowRuns/${run.id}`, value: { ...run, status: 'completed' } }], 'test');
      sg.commit([{ op: 'delete', path: 'workflowLeases/skill' }], 'test');
      pool.answer = routeRefusal('selected_skill_missing', 'Still not in Team Memory.');
      await service.orchestrateWorkItem({ cardId: 'skill', mode: 'manual', force: true });
    }
    let escalated = service.getCard('skill');
    assert.equal(escalated.columnId, 'in-progress');
    assert.equal(escalated.metadata.orchestratorBlock.cause, 'route_refused');
    assert.equal(ownerNotifications('skill').length, 0);
    let callsBefore = pool.calls.length;
    let after = await service.reconcileWorkflowEscalations({ boardId: board.id });
    assert.equal(after.reengaged.length, 0, 'the orchestrator is not woken again');
    assert.equal(pool.calls.length, callsBefore);
    let guards = service.getCard('skill').metadata.returns.filter(event => event.eventId.startsWith('guard-'));
    assert.equal(guards.length, 1);
    assert.equal(guards[0].routed, true);
    service.replyToCard({ cardId: 'skill', body: 'The requested skill is now available.' }, { principal: humanPrincipal('test') });
    assert.equal(service.getCard('skill').metadata.orchestratorBlock, undefined);
    assert.equal(service.getCard('skill').metadata.orchestratorReturns, undefined);
    let resumed = await service.reconcileWorkflowEscalations({ boardId: board.id });
    assert.equal(resumed.reengaged.filter(entry => entry.cardId === 'skill').length, 1);
  });

  it('admits one run after a transient metadata refusal and waits out the context retry window', async () => {
    card('metadata');
    service.enqueueWorkItem(service.ensureBoard(board.id), service.getCard('metadata'), {});
    pool.answer = routeRefusal('mandatory_context_unavailable', 'Drive metadata failed (503).', { transient: true });
    let attempt = await service.drainWorkflowQueue(board.id, {});
    assert.equal(attempt.rolledBack[0].refusal.reason, 'context_unavailable');
    pool.answer = null;
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(pool.calls.length, 1);
    assert.deepEqual(runsOf('metadata'), []);
    clock += 30_000;
    await service.drainWorkflowQueue(board.id, {});
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(pool.calls.length, 2);
    assert.equal(runsOf('metadata').length, 1);
    assert.equal(runsOf('metadata')[0].taskIds.length, 1);
  });

  it('(b) a transient Drive failure of the mandatory context is retried; a lasting one returns to the orchestrator', async () => {
    card('drive');
    service.enqueueWorkItem(service.ensureBoard(board.id), service.getCard('drive'), {});
    pool.answer = routeRefusal('mandatory_context_unavailable', 'Google Drive export failed with HTTP 500.', { transient: true });
    for (let attempt = 1; attempt <= CONTEXT_RETRY_LIMIT; attempt += 1) {
      clock += 60 * 60 * 1000;
      let drain = await service.drainWorkflowQueue(board.id, {});
      assert.equal(drain.rolledBack.length, 1, `attempt ${attempt} waits in the queue`);
      assert.equal(drain.rolledBack[0].refusal.reason, 'context_unavailable');
    }
    let waiting = service.getCard('drive');
    assert.equal(waiting.columnId, 'in-progress');
    assert.equal(waiting.lifecycle, 'queued');
    assert.deepEqual(runsOf('drive'), [], 'a retried context failure is not a failed run');
    assert.equal(service.getWorkflowCardDetail({ cardId: 'drive' }).card.waiting.waitClass, 'context');

    clock += 60 * 60 * 1000;
    await service.drainWorkflowQueue(board.id, {});
    let returned = service.getCard('drive');
    assert.equal(returned.columnId, 'in-progress', 'the retries ran out: the orchestrator decides where the card goes');
    assert.equal(returned.metadata.orchestratorReturns.cause, 'route_refused');
    assert.match(returned.metadata.escalation.lastEscalation.detail, /mandatory_context_unavailable/);
    assert.match(returned.metadata.escalation.detail, /Context retries exhausted/);
    assert.doesNotMatch(returned.metadata.escalation.detail, /change the card provider|retrying cannot/);

    card('drive-lasting');
    pool.answer = routeRefusal('mandatory_context_unavailable', 'The Team Memory document does not exist.');
    await service.orchestrateWorkItem({ cardId: 'drive-lasting', mode: 'manual', force: true });
    assert.equal(service.getCard('drive-lasting').metadata.orchestratorReturns.cause, 'route_refused', 'a lasting context failure returns at once');
    assert.equal(service.getCard('drive-lasting').columnId, 'in-progress');
    assert.match(service.getCard('drive-lasting').metadata.escalation.detail, /required document/);
    assert.doesNotMatch(service.getCard('drive-lasting').metadata.escalation.detail, /retrying cannot|card provider/);
  });

  it('(c) audit FAIL keeps returning past the former rework limit of 3 and stops retries at the cap without moving the card', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    function plantFailedAudit(id, reworkCycles) {
      card(id);
      seed(id, { columnId: 'quality-audit', lifecycle: 'idle', metadata: { reworkCycles } });
      sg.commit([{ op: 'set', path: `workflowRuns/run-${id}`, value: {
        schema: 'workflow-run/v1', id: `run-${id}`, boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id,
        status: 'completed', taskIds: [`task-${id}`], startedAt: 900, updatedAt: 1500, completedAt: 1500,
      } }], 'test');
      return new Map([[`task-${id}`, { id: `task-${id}`, status: 'completed', completedAt: 1500, events: [{ text: 'Criterion 2 unmet.\nCOMPLETION_PROOF: FAIL' }] }]]);
    }

    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, plantFailedAudit('fail-4', 3), { drive: true });
    let fourth = service.getCard('fail-4');
    assert.equal(fourth.metadata.escalation.kind, 'rework');
    assert.doesNotMatch(fourth.metadata.escalation.lastEscalation.detail, /used up|exhausted/i);
    assert.notEqual(fourth.columnId, 'needs-decision');
    let wake = await service.reconcileWorkflowEscalations({ boardId: board.id });
    assert.equal(wake.reengaged[0]?.cardId, fourth.id);
    assert.equal(pool.calls.length, 1, 'the fresh audit feedback is delivered before the retry timer');
    assert.equal(pool.calls[0].stage, 'orchestrate');
    assert.ok(service.getCard(fourth.id).metadata.escalation.nextAttemptAt > clock);
    let repeat = await service.reconcileWorkflowEscalations({ boardId: board.id });
    assert.equal(repeat.reengaged.length, 0, 'the same audit cannot trigger another immediate wake');

    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, plantFailedAudit('fail-cap', 8), { drive: true });
    let capped = service.getCard('fail-cap');
    assert.equal(capped.columnId, 'quality-audit');
    assert.equal(capped.metadata.orchestratorBlock.cause, 'audit_rework');
    assert.equal(ownerNotifications('fail-cap').length, 0);
    assert.equal(service.cardWaiting('fail-cap').owner, 'orchestrator');
    let woke = await service.reconcileWorkflowEscalations({ boardId: board.id });
    assert.equal(woke.reengaged.some(item => item.cardId === 'fail-cap'), false, 'no endless orchestrator wake');
  });

  it('(d) a blocked commit-decision turn (a failed commit check) returns to the orchestrator instead of waiting for a person', async () => {
    card('commit');
    seed('commit', {
      columnId: 'quality-audit',
      lifecycle: 'idle',
      metadata: {
        commitDecisionPending: { runId: 'run-audit', at: 900, owner: 'orchestrator' },
        escalation: {
          schema: 'workflow-escalation-state/v1',
          kind: 'needs_decision',
          detail: 'commit_card refused: the commit check found a forbidden path',
          attemptCount: 0,
          nextAttemptAt: 0,
          lastEscalation: { kind: 'needs_decision', detail: 'commit_card refused: the commit check found a forbidden path' },
        },
      },
    });
    let woke = await service.reconcileWorkflowEscalations({ boardId: board.id });
    assert.ok(woke.reengaged.some(item => item.cardId === 'commit'), 'the orchestrator is woken to decide the commit failure');
    assert.equal(service.getCard('commit').columnId, 'quality-audit', 'the wake moves no card');
    assert.ok(service.getCard('commit').metadata.orchestratorTurn, 'an orchestrator turn is due on it');
    assert.equal(service.getCard('commit').metadata.commitDecisionPending.runId, 'run-audit', 'the commit wait is kept');
    assert.equal(ownerNotifications('commit').length, 0);
  });

  it('(e) a child slice waits for an open sibling that failed, without a turn of its own', async () => {
    card('parent', { columnId: 'done' });
    card('slice-a', { parentCardId: 'parent' });
    sg.commit([{ op: 'set', path: 'workflowRuns/run-slice-a', value: {
      schema: 'workflow-run/v1', id: 'run-slice-a', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: 'slice-a',
      status: 'failed', taskIds: ['task-slice-a'], startedAt: 900, updatedAt: 950, completedAt: 950,
    } }], 'test');
    card('slice-b', { columnId: 'ready', parentCardId: 'parent', dependsOn: ['slice-a'] });
    service.releaseDependencies(board.id);
    let waiting = service.getCard('slice-b');
    assert.equal(waiting.lifecycle, 'blocked');
    assert.equal(waiting.metadata.dependencyDecision, undefined);
    let woke = await service.reconcileWorkflowEscalations({ boardId: board.id });
    assert.equal(woke.reengaged.some(item => item.cardId === 'slice-b'), false);
  });

  it('(e) a child slice blocked on a rejected sibling returns to the orchestrator, whose turn runs despite the open edge', async () => {
    card('parent', { columnId: 'done' });
    card('slice-a', { parentCardId: 'parent' });
    sg.commit([{ op: 'set', path: 'workflowRuns/run-slice-a', value: {
      schema: 'workflow-run/v1', id: 'run-slice-a', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: 'slice-a',
      status: 'failed', taskIds: ['task-slice-a'], startedAt: 900, updatedAt: 950, completedAt: 950,
    } }], 'test');
    card('slice-b', { columnId: 'ready', parentCardId: 'parent', dependsOn: ['slice-a'] });
    assert.equal(service.getCard('slice-b').lifecycle, 'blocked');
    seed('slice-a', { columnId: 'rejected' });

    service.releaseDependencies(board.id);
    let returned = service.getCard('slice-b');
    assert.notEqual(returned.lifecycle, 'blocked');
    assert.equal(returned.metadata.orchestratorReturns.cause, 'dependency_blocked');
    assert.ok(returned.metadata.dependencyDecision);
    assert.equal(ownerNotifications('slice-b').length, 0);

    let woke = await service.reconcileWorkflowEscalations({ boardId: board.id });
    assert.ok(woke.reengaged.some(item => item.cardId === 'slice-b' && item.ok), 'the orchestrator is woken for the slice');
    clock += 60 * 60 * 1000;
    let drain = await service.drainWorkflowQueue(board.id, {});
    assert.ok(drain.admitted.some(item => item.cardId === 'slice-b'), 'its orchestrator turn is admitted despite the open edge');
    assert.equal(pool.calls.at(-1).stage, 'orchestrate');
  });

  it('a worker needs_human block returns to the orchestrator; the orchestrator\'s own ask still reaches the owner', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    let tasks = new Map();
    for (let [id, stage, columnId] of [['worker-ask', 'execute', 'in-progress'], ['orchestrator-ask', 'orchestrate', 'ready']]) {
      card(id, { columnId });
      seed(id, { lifecycle: 'running' });
      let chat = sg.createChat({ name: id });
      let text = stage === 'execute'
        ? 'Stuck.\nESCALATION_KIND: needs_human\nESCALATION_DETAIL: Which API version?\nWORKFLOW_RESULT: blocked'
        : 'Owner choice needed.\nESCALATION_DETAIL: Ship to which market first?\nWORKFLOW_RESULT: needs_human';
      sg.appendChatMessage(chat.id, { role: 'agent', taskId: `task-${id}`, text });
      sg.commit([{ op: 'set', path: `workflowRuns/run-${id}`, value: {
        schema: 'workflow-run/v1', id: `run-${id}`, boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id,
        status: 'running', taskIds: [`task-${id}`], chatId: chat.id, startedAt: 900, updatedAt: 950,
        roleRouting: { stage },
      } }], 'test');
      tasks.set(`task-${id}`, { id: `task-${id}`, status: stage === 'execute' ? 'failed' : 'completed', completedAt: 1500 });
    }
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, tasks, { drive: true });

    let worker = service.getCard('worker-ask');
    assert.notEqual(worker.columnId, 'needs-decision', 'a worker never parks its card');
    assert.notEqual(worker.metadata.escalation.kind, 'needs_human');
    let orchestrator = service.getCard('orchestrator-ask');
    assert.equal(orchestrator.columnId, 'needs-decision', 'the orchestrator\'s explicit ask parks for the owner');
    assert.equal(orchestrator.metadata.escalation.kind, 'needs_human');
  });

  it('after a restart, cards the board held in the decision lane return to the orchestrator; owner-owned parks stay', async () => {
    let lane = 'needs-decision';
    function park(id, { mode = 'auto', metadata = {} } = {}) {
      card(id, { columnId: 'ready' });
      seed(id, {
        columnId: lane,
        lifecycle: 'idle',
        metadata: {
          escalation: {
            schema: 'workflow-escalation-state/v1',
            kind: metadata.escalationKind ?? 'needs_decision',
            detail: `held ${id}`,
            attemptCount: 0,
            nextAttemptAt: 0,
            lastRunId: metadata.lastRunId ?? null,
            lastEscalation: { kind: metadata.escalationKind ?? 'needs_decision', detail: `held ${id}` },
          },
          ...(metadata.ownerEscalation ? { ownerEscalation: metadata.ownerEscalation } : {}),
        },
      });
      sg.commit([{ op: 'set', path: `workflowTransitions/park-${id}`, value: {
        id: `park-${id}`, eventType: 'transition', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id,
        fromColumnId: 'in-progress', toColumnId: lane, actor: mode === 'auto' ? 'workflow-daemon' : 'local-human',
        mode, reason: `Agent Pool refused the execute route of ${id} (context selected_skill_missing)`, status: 'accepted',
        createdAt: clock++,
      } }], 'test');
    }
    sg.commit([{ op: 'set', path: 'workflowRuns/run-ask', value: {
      schema: 'workflow-run/v1', id: 'run-ask', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: 'asked',
      status: 'completed', taskIds: [], startedAt: 900, updatedAt: 950, roleRouting: { stage: 'orchestrate' },
    } }], 'test');
    park('held');
    park('moved-by-person', { mode: 'manual' });
    park('owner-escalated', { metadata: { ownerEscalation: { cause: 'return_cap' } } });
    park('asked', { metadata: { escalationKind: 'needs_human', lastRunId: 'run-ask' } });

    let pass = await service.reconcileWorkflowEscalations({ boardId: board.id });
    let held = service.getCard('held');
    assert.equal(held.columnId, 'ready', 'a board-made hold goes back to the orchestrator');
    assert.equal(held.metadata.orchestratorReturns.cause, 'board_hold');
    assert.ok(pass.reengaged.some(item => item.cardId === 'held' && item.ok), 'and the orchestrator is woken in the same pass');
    for (let id of ['moved-by-person', 'owner-escalated', 'asked']) {
      assert.equal(service.getCard(id).columnId, lane, `${id} stays with the owner`);
    }
  });

  it('wakes the orchestrator with a person\'s answer without counting it as a returned board hold', async () => {
    let id = 'answered';
    card(id, { columnId: 'ready' });
    seed(id, {
      columnId: 'needs-decision',
      lifecycle: 'idle',
      metadata: {
        escalation: {
          schema: 'workflow-escalation-state/v1',
          kind: 'needs_human',
          detail: 'Which target?',
          attemptCount: 0,
          nextAttemptAt: 0,
          lastRunId: 'run-question',
        },
      },
    });
    sg.commit([
      {
        op: 'set',
        path: 'workflowRuns/run-question',
        value: {
          schema: 'workflow-run/v1',
          id: 'run-question',
          boardId: DEFAULT_WORKFLOW_BOARD_ID,
          cardId: id,
          status: 'completed',
          taskIds: [],
          startedAt: 900,
          updatedAt: 950,
          roleRouting: { stage: 'orchestrate' },
        },
      },
      {
        op: 'set',
        path: 'workflowTransitions/park-answered',
        value: {
          id: 'park-answered',
          eventType: 'transition',
          boardId: DEFAULT_WORKFLOW_BOARD_ID,
          cardId: id,
          fromColumnId: 'ready',
          toColumnId: 'needs-decision',
          actor: 'workflow-daemon',
          mode: 'auto',
          status: 'accepted',
          createdAt: clock++,
        },
      },
    ], 'test');
    let reply = service.replyToCard({
      cardId: id,
      body: 'The first one.',
    }, {});
    assert.equal(reply.ok, true, reply.reason);

    let pass = await service.reconcileWorkflowEscalations({ boardId: board.id });

    let answered = service.getCard(id);
    assert.notEqual(answered.columnId, 'needs-decision');
    assert.ok(pass.reengaged.some(item => item.cardId === id && item.ok), 'the answer wakes the orchestrator');
    assert.equal(answered.metadata.orchestratorReturns, undefined, 'the answer spends no orchestrator return');
    assert.notEqual(answered.metadata.escalation?.kind, 'rework');
  });
});
