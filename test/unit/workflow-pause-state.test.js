import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { deriveWorkflowWaiting } from '../../src/iso/workflow-board.js';
import { emptyCheckpoint, foldEvent, nextSafeAction } from '../../src/node/orchestration/checkpoint-fold.js';
import { TRACKER_PAUSE_REASON } from '../../src/node/orchestration/card-pause.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach } from 'node:test';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { RUNNING_RUN_STATUSES } from '../../src/node/workflow-run-liveness.js';

function pausedCard(overrides = {}) {
  return {
    id: 'card-parent',
    columnId: 'ready',
    lifecycle: 'idle',
    blockers: [TRACKER_PAUSE_REASON],
    recoveryFlags: ['blocked'],
    metadata: { pauseReasons: [TRACKER_PAUSE_REASON] },
    runs: [],
    ...overrides,
  };
}

describe('paused card waiting state', () => {
  it('shows a paused parent without a run as paused, not as a run error', () => {
    let waiting = deriveWorkflowWaiting(pausedCard(), { now: 0 });
    assert.equal(waiting.reason, 'paused');
  });

  it('keeps a real run error visible once no pause holds the card', () => {
    let card = pausedCard({
      blockers: [],
      recoveryFlags: ['needs_resume'],
      metadata: {},
    });
    let waiting = deriveWorkflowWaiting(card, { now: 0 });
    assert.equal(waiting.reason, 'run_error');
  });

  it('lets a pending owner question stay visible above the pause', () => {
    let card = pausedCard({
      metadata: {
        pauseReasons: [TRACKER_PAUSE_REASON],
        escalation: { kind: 'needs_human', firstAt: 1, lastAt: 1 },
      },
    });
    let waiting = deriveWorkflowWaiting(card, { now: 0 });
    assert.equal(waiting.reason, 'human');
  });
});

describe('checkpoint next action for a paused card', () => {
  it('tells the orchestrator not to start a paused card', () => {
    let checkpoint = {
      blockers: [],
      pendingCallbacks: [],
      dependencies: [],
      commitments: [],
      chains: {
        'card-child': { cardId: 'card-child', status: 'paused', column: 'ready' },
      },
    };
    let action = nextSafeAction(checkpoint);
    assert.equal(action.kind, 'paused');
    assert.equal(action.cardId, 'card-child');
    assert.match(action.text, /do not start it/);
  });
});

function foldContext() {
  return {
    scope: 'project-a',
    card: () => ({ id: 'card-1', projectId: 'project-a', title: 'Card' }),
    run: () => null,
    columnKind: () => null,
    projectKeyOf: () => 'project-a',
  };
}

function controlEvent(id, effects) {
  return {
    id,
    cardId: 'card-1',
    boardId: 'board-1',
    createdAt: id,
    sideEffects: effects,
  };
}

function runEffect(status, runId, control) {
  return { type: 'runtime_reconcile', runId, taskIds: ['task-1'], status, control };
}

describe('checkpoint pause rules', () => {
  it('keeps a run paused when a delegation for it starts after the pause', () => {
    let checkpoint = emptyCheckpoint('project-a');
    let context = foldContext();
    foldEvent(checkpoint, controlEvent(1, [runEffect('paused', 'run-1', 'pause')]), context);
    foldEvent(checkpoint, controlEvent(2, [{ type: 'delegate_task', runId: 'run-1', taskId: 'task-1', status: 'started' }]), context);
    assert.equal(checkpoint.chains['card-1'].status, 'paused');
    assert.deepEqual(checkpoint.pendingCallbacks, []);
  });

  it('opens a paused card when a different run starts, for journals written before resume events', () => {
    let checkpoint = emptyCheckpoint('project-a');
    let context = foldContext();
    foldEvent(checkpoint, controlEvent(1, [runEffect('paused', 'run-1', 'pause')]), context);
    foldEvent(checkpoint, controlEvent(2, [{ type: 'delegate_task', runId: 'run-2', taskId: 'task-2', status: 'started' }]), context);
    assert.equal(checkpoint.chains['card-1'].status, 'open');
    assert.deepEqual(checkpoint.pendingCallbacks.map(item => item.runId), ['run-2']);
  });

  it('does not reopen a closed card as paused', () => {
    let checkpoint = emptyCheckpoint('project-a');
    let context = foldContext();
    foldEvent(checkpoint, controlEvent(1, [runEffect('paused', 'run-1', 'pause')]), context);
    checkpoint.chains['card-1'].status = 'done';
    foldEvent(checkpoint, controlEvent(2, [runEffect('paused', 'run-1', 'pause')]), context);
    assert.equal(checkpoint.chains['card-1'].status, 'done');
  });

  it('keeps a stopped control from opening a paused card', () => {
    let checkpoint = emptyCheckpoint('project-a');
    let context = foldContext();
    foldEvent(checkpoint, controlEvent(1, [runEffect('paused', 'run-1', 'pause')]), context);
    foldEvent(checkpoint, controlEvent(2, [runEffect('stopped', 'run-1', 'stop')]), context);
    assert.equal(checkpoint.chains['card-1'].status, 'paused');
  });

  it('holds one callback for a run that is resumed once', () => {
    let checkpoint = emptyCheckpoint('project-a');
    let context = foldContext();
    foldEvent(checkpoint, controlEvent(1, [runEffect('paused', 'run-1', 'pause')]), context);
    foldEvent(checkpoint, controlEvent(2, [runEffect('running', 'run-1', 'resume')]), context);
    foldEvent(checkpoint, controlEvent(3, [runEffect('running', 'run-1', 'resume')]), context);
    assert.equal(checkpoint.chains['card-1'].status, 'open');
    assert.deepEqual(checkpoint.pendingCallbacks.map(item => item.runId), ['run-1']);
  });
});

function singleSlotProxy() {
  let slots = new Map();
  let seq = 0;
  return {
    requestFromChild: async (server, _method, payload) => {
      if (server === 'project-graph') {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, skeleton: {}, files: [] }) }] };
      }
      if (server !== 'agent-pool') return { content: [{ type: 'text', text: 'ok' }] };
      let args = payload?.arguments ?? {};
      if (payload?.name === 'release_slot') {
        if (args.admission_id) slots.delete(args.admission_id);
        return { content: [{ type: 'text', text: 'released' }] };
      }
      if (args.admission_id && slots.has(args.admission_id)) {
        return { content: [{ type: 'text', text: `Reusing task ${slots.get(args.admission_id)}` }] };
      }
      let taskId = `${(++seq).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
      if (args.admission_id) slots.set(args.admission_id, taskId);
      return { content: [{ type: 'text', text: `Started task ${taskId}` }] };
    },
    chatWsServer: { taskChatMap: new Map() },
  };
}

describe('one run per card across pause, lease expiry and resume', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;
  let previousConfigPath;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-pause-state-'));
    previousConfigPath = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_CONFIG_PATH = path.join(tmpDir, 'agent-portal.json');
    fs.writeFileSync(process.env.PORTAL_CONFIG_PATH, JSON.stringify({
      modelRouting: { executors: { capabilities: { claude: ['code-edit', 'shell', 'native-subagents', 'session-resume', 'run-guard', 'read-only-guard'] } } },
    }));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    now = 1000;
    idSeq = 0;
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    if (previousConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = previousConfigPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeService() {
    return createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: singleSlotProxy(),
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
  }

  function workRuns(service, cardId) {
    return service.getRunsForCard(cardId).filter(run => !run.id.startsWith('recovery-'));
  }

  function liveRuns(service, cardId) {
    return workRuns(service, cardId).filter(run => RUNNING_RUN_STATUSES.has(run.status));
  }

  it('keeps one active run through pause, lease expiry and resume', async () => {
    let service = makeService();
    service.updateWorkflowBoard({ patch: { mode: 'autonomous', automation: { globalParallelLimit: 999 } }, actor: 'test', reason: 'test' });
    service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { parallelLimit: 999 } }, actor: 'test', reason: 'test' });
    let board = service.ensureBoard();
    let { card } = service.createOrUpdateCard({
      title: 'Paused card',
      body: 'Schedulable work item.',
      columnId: 'ready',
      projectId: 'agent-portal-pause',
      domain: 'backend',
      owner: 'orchestrator',
      assignedAgent: 'backend-engineer',
      resourceGroup: 'impl',
      acceptanceCriteria: ['Admitted by the scheduler'],
      actor: 'test',
    });
    service.enqueueWorkItem(board, service.getCard(card.id), {});
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(liveRuns(service, card.id).length, 1, 'one run is admitted before the pause');

    await service.controlWorkItem({ cardId: card.id, action: 'pause', reason: 'Owner hold.' });
    let runsAtPause = workRuns(service, card.id).length;
    now += 31 * 60 * 1000;
    await service.reconcileWorkflowRecovery({ boardId: board.id });
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(workRuns(service, card.id).length, runsAtPause, 'no new run starts while paused after lease expiry');
    assert.equal(deriveWorkflowWaiting(service.getCard(card.id), { now }).reason, 'paused');
    assert.ok(liveRuns(service, card.id).length <= 1, 'at most one live run after expiry');
    await service.reconcileWorkflowRecovery({ boardId: board.id });
    assert.deepEqual(service.getCard(card.id).recoveryFlags, ['blocked'], 'a paused card derives no recovery flags from its lease');
    assert.equal(service.getRunsForCard(card.id).some(run => run.id.startsWith('recovery-')), false, 'no recovery run is written for a pause');

    await service.resumeWorkItem({ cardId: card.id, reason: 'Owner hold.' });
    await service.reconcileWorkflowRecovery({ boardId: board.id });
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(liveRuns(service, card.id).length, 1, 'exactly one live run after resume');
  });
});
