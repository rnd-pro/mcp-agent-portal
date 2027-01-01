import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetLocalization } from 'symbiote-ui/locale';

import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { summarizeCardUsage } from '../../src/iso/workflow-board-overview.js';
import { configurePortalLocalization } from '../../web/common/localization.js';
import { normalizeWorkflowBoardPayload } from '../../web/services/workflow-board.js';
import {
  boardLoadChips,
  refusalChip,
  tokensChip,
  waitingChip,
} from '../../web/panels/WorkflowBoard/workflow-card-overview.js';
import { cardFooterChips, cardMetaChips } from '../../web/panels/WorkflowBoard/workflow-card-presentation.js';
import { createInspectorExecutionModel } from '../../web/panels/WorkflowBoard/workflow-card-inspector-execution.js';

const HOST_CPU_TEXT = 'Host is constrained (cpu: load 1.8 per CPU). Task not started; it can start when the host recovers.';
const TIER_GUARD_REFUSAL = {
  isError: true,
  content: [{ type: 'text', text: 'Model claude-opus-5-5 is above the approved tier.' }],
  structuredContent: {
    routing: {
      refused: true,
      kind: 'routing',
      reason: 'tier_guard',
      message: 'Model claude-opus-5-5 is above the approved tier.',
      provider: 'claude',
      model: 'claude-opus-5-5',
      tier: 'premium',
      stage: 'orchestrate',
    },
  },
};

// The single board data source behind both Kanban views (Home: all projects; a project tab: filtered).
describe('unified Kanban board data', () => {
  let tmpDir;
  let sg;
  let clock;
  let idSeq;
  let poolAnswer;
  let service;
  let board;

  beforeEach(() => {
    resetLocalization();
    configurePortalLocalization({
      settings: { localization: { mode: 'en' } },
      document: { documentElement: { dataset: {}, lang: '', dir: '' } },
    });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-board-overview-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    clock = 1_000;
    idSeq = 0;
    poolAnswer = null;
    let taskSeq = 0;
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => clock++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: {
        requestFromChild: async (server, _method, payload) => {
          if (payload?.name !== 'delegate_task') return { content: [{ type: 'text', text: JSON.stringify({ tasks: [] }) }] };
          if (poolAnswer) return poolAnswer;
          taskSeq += 1;
          return { content: [{ type: 'text', text: `Started task ${String(taskSeq).padStart(8, '0')}-0000-4000-8000-000000000000` }] };
        },
        chatWsServer: { taskChatMap: new Map() },
      },
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
    board = service.ensureBoard();
    service.updateWorkflowBoard({ patch: { automation: { globalParallelLimit: 99 } }, actor: 'test', reason: 'test' });
    service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { parallelLimit: 99 } }, actor: 'test', reason: 'test' });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function card(id, projectId, overrides = {}) {
    return service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Work item.',
      columnId: 'ready',
      projectId,
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
      actor: 'test',
      ...overrides,
    }).card;
  }

  function seedRun(cardId, run) {
    sg.commit([{
      op: 'set',
      path: `workflowRuns/${run.id}`,
      value: {
        schema: 'workflow-run/v1',
        boardId: board.id,
        cardId,
        taskIds: [],
        ...run,
      },
    }], 'test');
  }

  function projected(projection, cardId) {
    return projection.cards.find(item => item.id === cardId);
  }

  it('serves the all-projects view and a project view from the same projection', async () => {
    card('alpha-1', 'alpha');
    card('beta-1', 'beta');
    let all = await service.getBoardProjectionWithRuntime({});
    let alpha = await service.getBoardProjectionWithRuntime({ projectId: 'alpha' });

    assert.deepEqual(all.cards.map(item => item.id), ['alpha-1', 'beta-1']);
    assert.deepEqual(alpha.cards.map(item => item.id), ['alpha-1']);
    assert.deepEqual(projected(alpha, 'alpha-1'), projected(all, 'alpha-1'));
    assert.equal(all.boardId, alpha.boardId);

    let allBoard = normalizeWorkflowBoardPayload({ projection: all }, {});
    let alphaBoard = normalizeWorkflowBoardPayload({ projection: alpha }, { projectId: 'alpha' });
    assert.equal(alphaBoard.projectId, 'alpha');
    // The project chip shows in the all-projects view only; everything else is the same card face.
    let allCard = allBoard.cards.find(item => item.id === 'alpha-1');
    let alphaCard = alphaBoard.cards.find(item => item.id === 'alpha-1');
    assert.ok(cardMetaChips(allCard, { showProject: true }).some(chip => chip.label === 'alpha'));
    assert.ok(!cardMetaChips(alphaCard, { showProject: false }).some(chip => chip.label === 'alpha'));
    assert.deepEqual(cardFooterChips(allCard), cardFooterChips(alphaCard));
  });

  it('shows no cards for internal operations: join barriers and runtime tasks', async () => {
    let owner = card('owner', 'alpha', { columnId: 'in-progress' });
    card('child', 'alpha', { columnId: 'backlog', parentCardId: owner.id });
    service.createOrUpdateCard({
      id: 'join-1',
      title: 'Join: owner',
      kind: 'join',
      columnId: 'backlog',
      projectId: 'alpha',
      parentCardId: owner.id,
      owner: 'orchestrator',
      dependsOn: [{ cardId: 'child' }],
      actor: 'test',
    });
    sg.set('tasks/task-orphan', {
      kind: 'workflow-runtime-task',
      status: 'running',
      projectId: 'alpha',
      workflowBoardId: board.id,
      workflowCardId: 'deleted-card',
      startedAt: 900,
    }, 'test');

    let projection = await service.getBoardProjectionWithRuntime({ projectId: 'alpha' });
    let ids = projection.cards.map(item => item.id);
    assert.deepEqual(ids.sort(), ['child', 'owner']);
    assert.deepEqual(projected(projection, 'owner').childCardIds, ['child']);
    assert.equal(projection.columns.flatMap(column => column.cards).length, 2);
    assert.equal(projection.counts.backlog, 1);

    let status = await service.getBoardProjectionWithRuntime({ projectId: 'alpha', view: 'status', compact: true, includeCards: false });
    assert.equal(status.columns.find(column => column.id === 'backlog').count, 1);

    // The board's own recovery pass still reads the barrier.
    assert.ok(service.getBoardProjection({ projectId: 'alpha', includeInternal: true }).cards.some(item => item.id === 'join-1'));
  });

  it('maps capacity waits with their cause and the queue, and keeps routing refusals apart', async () => {
    let waiting = card('waiting', 'alpha');
    let refused = card('refused', 'beta');
    service.enqueueWorkItem(service.ensureBoard(board.id), service.getCard(waiting.id), {});
    poolAnswer = {
      isError: true,
      content: [{ type: 'text', text: HOST_CPU_TEXT }],
      structuredContent: {
        admission: { notStarted: true, reason: 'host_cpu', message: HOST_CPU_TEXT, until: null, retryAfterMs: null, load: { loadRatio1m: 1.8 } },
      },
    };
    await service.drainWorkflowQueue(board.id, {});
    poolAnswer = TIER_GUARD_REFUSAL;
    await service.orchestrateWorkItem({ cardId: refused.id });

    let projection = await service.getBoardProjectionWithRuntime({});
    let waitingCard = projected(projection, waiting.id);
    assert.equal(waitingCard.waiting.reason, 'capacity');
    assert.equal(waitingCard.waiting.cause, 'host_cpu');
    assert.equal(waitingCard.waiting.attempts, 1);
    assert.equal(waitingCard.queue.position, 1);
    assert.deepEqual(waitingCard.refusals, []);
    assert.deepEqual(projection.queue.waiting, { host_cpu: 1 });
    assert.equal(projection.queue.depth, 1);

    let refusedCard = projected(projection, refused.id);
    assert.equal(refusedCard.waiting?.reason === 'capacity', false, 'a refusal is a failure, not a capacity wait');
    assert.equal(refusedCard.refusals.length, 1);
    assert.equal(refusedCard.refusals[0].reason, 'tier_guard');
    assert.equal(refusedCard.refusals[0].model, 'claude-opus-5-5');
    assert.equal(refusedCard.routing, null);

    // A project view counts only its own queue.
    let beta = await service.getBoardProjectionWithRuntime({ projectId: 'beta' });
    assert.equal(beta.queue.depth, 0);

    let face = normalizeWorkflowBoardPayload({ projection }, {});
    let waitingFace = face.cards.find(item => item.id === waiting.id);
    let refusedFace = face.cards.find(item => item.id === refused.id);
    assert.equal(waitingChip(waitingFace).label, 'Waiting: host CPU');
    assert.equal(cardFooterChips(waitingFace)[0].label, 'Waiting: host CPU');
    assert.equal(refusalChip(waitingFace), null);
    assert.equal(refusalChip(refusedFace).label, 'Refused: tier_guard');
    assert.equal(refusalChip(refusedFace).kind, 'error');
    assert.equal(boardLoadChips(face.queue, face.systemLoad)[0].label, 'Queue 1 · 1 waiting');
  });

  it('marks an orchestrator_busy wait as the project orchestrator, not the host', async () => {
    let busy = card('busy', 'alpha');
    let entry = service.enqueueWorkItem(service.ensureBoard(board.id), service.getCard(busy.id), {
      capacityWait: { reason: 'orchestrator_busy', message: 'busy', since: 1, lastAt: 1, attempts: 2, retryAt: null },
    }).entry;
    assert.ok(entry);
    let projection = await service.getBoardProjectionWithRuntime({});
    let waiting = projected(projection, busy.id).waiting;
    assert.equal(waiting.cause, 'orchestrator_busy');
    assert.equal(waiting.owner, 'orchestrator');
    let face = normalizeWorkflowBoardPayload({ projection }, {}).cards[0];
    assert.equal(waitingChip(face).label, 'Waiting: orchestrator busy');
  });

  it('labels a stopped card with its reason and time', () => {
    let chip = waitingChip({
      waiting: {
        reason: 'stopped',
        since: Date.UTC(2026, 0, 2, 3, 4),
        message: 'Nothing is queued.',
      },
    });
    assert.equal(chip.label, 'Stopped: nothing continues it');
    assert.match(chip.title, /since .+ · Nothing is queued\./);
  });

  it('aggregates tokens over runs with sub-agents and shows the route, role and hierarchy', async () => {
    let parent = card('parent', 'alpha', { columnId: 'in-progress' });
    let child = card('child', 'alpha', { columnId: 'quality-audit', parentCardId: parent.id, dependsOn: [{ cardId: parent.id }] });
    seedRun(child.id, {
      id: 'run-a',
      status: 'completed',
      startedAt: 10,
      updatedAt: 20,
      tokens: 30_000,
      usage: { input: 1_000, output: 2_000, subagents: 2, subagentTokens: 12_000 },
      routing: { provider: 'claude', model: 'claude-sonnet-5-5', tier: 'planning', stage: 'execute', role: 'backend-engineer', source: 'stage' },
    });
    seedRun(child.id, {
      id: 'run-b',
      status: 'running',
      startedAt: 30,
      updatedAt: 40,
      tokens: 8_000,
      usage: { guardRefusals: 1 },
      routing: { provider: 'claude', model: 'claude-haiku-5-5', tier: 'routine', stage: 'audit', role: 'qa-engineer', source: 'stage' },
      projectOrchestrator: 'key-alpha',
    });
    seedRun(child.id, {
      id: 'run-c',
      status: 'failed',
      startedAt: 50,
      updatedAt: 60,
      routing: { provider: 'claude', stage: 'audit', role: 'qa-engineer', reason: 'unknown_model' },
    });
    sg.set('projectOrchestrators/key-alpha', {
      key: 'key-alpha',
      projectId: 'alpha',
      chatId: 'chat-orchestrator',
      provider: 'claude',
      turns: 3,
    }, 'test');

    let projection = await service.getBoardProjectionWithRuntime({ projectId: 'alpha' });
    let projectedChild = projected(projection, child.id);
    assert.deepEqual(projectedChild.usage, {
      tokens: 38_000,
      runs: 3,
      unknownRuns: 1,
      cost: null,
      unknownCostRuns: 3,
      input: 1_000,
      output: 2_000,
      subagents: 2,
      subagentTokens: 12_000,
      guardRefusals: 1,
    });
    assert.equal(projectedChild.routing.model, 'claude-haiku-5-5');
    assert.equal(projectedChild.routing.role, 'qa-engineer');
    assert.equal(projectedChild.orchestrator.chatId, 'chat-orchestrator');
    assert.deepEqual(projection.orchestrators.map(item => item.key), ['key-alpha']);
    assert.equal(summarizeCardUsage([{ id: 'recovery', status: 'clear' }]), null, 'a bookkeeping run is not token usage');

    // The face projection keeps the facts although it ships the newest run only.
    let face = await service.getBoardProjectionWithRuntime({ projectId: 'alpha', cardView: 'face' });
    let faceBoard = normalizeWorkflowBoardPayload({ projection: face }, { projectId: 'alpha' });
    let faceChild = faceBoard.cards.find(item => item.id === child.id);
    assert.equal(faceChild.runs.length, 1);
    assert.equal(faceChild.usage.tokens, 38_000);
    assert.equal(tokensChip(faceChild).label, '38k tok · 2 sub');
    assert.ok(cardMetaChips(faceChild).some(chip => chip.label === 'claude-haiku-5-5'));

    let rows = createInspectorExecutionModel(faceChild, faceBoard);
    let row = key => rows.find(item => item.key === key);
    assert.equal(row('orchestrator').links[0].id, 'chat-orchestrator');
    assert.equal(row('parent').links[0].label, 'Card parent');
    assert.equal(row('dependencies').links[0].id, parent.id);
    assert.equal(row('role').value, 'qa-engineer');
    assert.match(row('model').value, /claude-haiku-5-5/);
    assert.match(row('usage').value, /2 sub-agent/);
    assert.match(row('usage').value, /1 tool call/);
  });
});
