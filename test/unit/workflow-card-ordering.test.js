import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MAIN_SCOPE } from '../../src/node/orchestration/checkpoint-fold.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { handleWorkflowBoardTool } from '../../src/node/proxy/workflow-board-tools.js';
import { agentPrincipal, derivePrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';
import { scopeRevision } from '../../src/node/owner-controls/independent-audit.js';
import { workingContentRevision } from '../../src/node/project-graph/technical-context.js';

const RUN_CARD = 'run-card';
const DEFAULT_BOARD = 'agent-workflow-default';
const SLUG = 'orchestrator';
const TASK = 'task-orchestrator-1';

// The board stamps a global task card when its column routes to MAIN.
function asMainTask(sg, cardId) {
  let card = sg.get(`workflowCards/${cardId}`);
  sg.set(`workflowCards/${cardId}`, {
    ...card,
    projectId: null,
    metadata: {
      ...card.metadata,
      mainRequest: true,
    },
  });
}

describe('orchestrate run orders its own child cards', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;
  let service;
  let proxyManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-card-ordering-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    now = 1000;
    idSeq = 0;
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
    proxyManager = { workflowBoardService: service };
    makeCard(RUN_CARD, { columnId: 'ready' });
    asMainTask(sg, RUN_CARD);
    makeCard('child-a', { parentCardId: RUN_CARD, columnId: 'backlog' });
    makeCard('child-b', { parentCardId: RUN_CARD, columnId: 'backlog' });
    makeCard('stranger', { columnId: 'backlog' });
    seedRun();
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeCard(id, overrides = {}) {
    return service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Durable body.',
      columnId: overrides.columnId ?? 'backlog',
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
      parentCardId: overrides.parentCardId,
    }, humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }));
  }

  function seedRun(overrides = {}) {
    let run = {
      id: 'run-1',
      cardId: RUN_CARD,
      boardId: sg.get(`workflowCards/${RUN_CARD}`).boardId,
      status: 'running',
      taskIds: [TASK],
      roleRouting: { stage: 'orchestrate', agent: SLUG },
      stageProtocol: 'tool',
      projectOrchestrator: MAIN_SCOPE,
      ...overrides,
    };
    sg.set('workflowRuns/run-1', run);
    sg.set(`workflowLeases/${RUN_CARD}`, {
      cardId: RUN_CARD,
      runId: run.id,
      leaseOwner: 'lease-1',
      leaseExpiresAt: now + 1e9,
    });
  }

  function call(args, { task = TASK, slug = SLUG } = {}) {
    let context = { verifiedSlug: slug, verifiedTaskId: task };
    return handleWorkflowBoardTool(proxyManager, 'workflow_board', args, 'mcp', { context })
      .then(result => JSON.parse(result.content[0].text).result);
  }

  function snapshot(id) {
    let card = sg.get(`workflowCards/${id}`);
    return JSON.stringify({ card, journal: Object.keys(sg.get('workflowTransitions') ?? {}).length });
  }

  it('links a second child to the first and moves both, when run identity and board state agree', async () => {
    let linked = await call({ action: 'link_dependency', cardId: 'child-b', dependsOn: ['child-a'], runId: 'run-1' });
    assert.equal(linked.ok, true, JSON.stringify(linked));
    assert.equal(linked.lifecycle, 'blocked');
    let moved = await call({ action: 'transition', cardId: 'child-a', toColumnId: 'ready', runId: 'run-1' });
    assert.notEqual(moved.reason, 'card_ordering_refused', JSON.stringify(moved));
    assert.equal(sg.get('workflowCards/child-a').columnId, 'ready');
  });

  it('refuses a link or move of a card that is not a child of the run card, whatever ids the model gives', async () => {
    let cases = [
      { action: 'link_dependency', cardId: 'stranger', dependsOn: ['child-a'], runId: 'run-1' },
      { action: 'link_dependency', cardId: 'child-b', dependsOn: ['stranger'], runId: 'run-1' },
      { action: 'link_dependency', cardId: RUN_CARD, dependsOn: ['child-a'], runId: 'run-1' },
      { action: 'link_dependency', cardId: 'child-b', dependsOn: [RUN_CARD], runId: 'run-1' },
      { action: 'transition', cardId: 'stranger', toColumnId: 'ready', runId: 'run-1' },
    ];
    for (let args of cases) {
      let before = snapshot(args.cardId);
      let result = await call(args);
      assert.equal(result.ok, false, JSON.stringify(args));
      assert.equal(result.reason, 'card_ordering_refused', JSON.stringify(result));
      assert.equal(snapshot(args.cardId), before, `refusal leaves ${args.cardId} unchanged`);
    }
  });

  it('does not trust a forged rootCardId: parentage is read from the parentCardId chain', async () => {
    makeCard('forged', { columnId: 'backlog' });
    sg.set('workflowCards/forged', { ...sg.get('workflowCards/forged'), metadata: { rootCardId: RUN_CARD } });
    let result = await call({ action: 'link_dependency', cardId: 'forged', dependsOn: ['child-a'], runId: 'run-1' });
    assert.equal(result.reason, 'card_ordering_refused', JSON.stringify(result));
  });

  it('refuses identity that is missing, foreign, finished, another agent or another run', async () => {
    let link = { action: 'link_dependency', cardId: 'child-b', dependsOn: ['child-a'], runId: 'run-1' };
    let before = snapshot('child-b');
    assert.equal((await call(link, { task: 'task-other' })).reason, 'card_ordering_refused');
    assert.equal((await call(link, { slug: 'someone-else' })).reason, 'card_ordering_refused');
    assert.equal((await call({ ...link, runId: 'run-missing' })).reason, 'card_ordering_refused');
    assert.equal(snapshot('child-b'), before);
    seedRun({ status: 'completed' });
    assert.equal((await call(link)).reason, 'card_ordering_refused');
    seedRun({ roleRouting: { stage: 'execute', agent: SLUG } });
    assert.equal((await call(link)).reason, 'card_ordering_refused');
    assert.equal(snapshot('child-b'), before);
  });

  it('refuses a forced move, a move into execute, audit, publish, close or await_human, and a cycle', async () => {
    let before = snapshot('child-a');
    for (let toColumnId of ['in-progress', 'quality-audit', 'commit-publish', 'done', 'needs-decision']) {
      let result = await call({ action: 'transition', cardId: 'child-a', toColumnId, runId: 'run-1' });
      assert.equal(result.reason, 'card_ordering_refused', toColumnId);
    }
    let forced = await service.requestWorkflowTransition(
      { cardId: 'child-a', toColumnId: 'ready', runId: 'run-1', force: true },
      { principal: agentPrincipal({ slug: SLUG }), verifiedTaskId: TASK },
    );
    assert.equal(forced.reason, 'card_ordering_refused', JSON.stringify(forced));
    assert.equal(snapshot('child-a'), before);
    await call({ action: 'link_dependency', cardId: 'child-b', dependsOn: ['child-a'], runId: 'run-1' });
    let cycle = await call({ action: 'link_dependency', cardId: 'child-a', dependsOn: ['child-b'], runId: 'run-1' });
    assert.equal(cycle.reason, 'dependency_cycle', JSON.stringify(cycle));
  });

  it('refuses a paused child and a child that waits for the owner', async () => {
    sg.set('workflowCards/child-b', { ...sg.get('workflowCards/child-b'), recoveryFlags: ['blocked'] });
    assert.equal((await call({ action: 'link_dependency', cardId: 'child-b', dependsOn: ['child-a'], runId: 'run-1' })).reason, 'card_ordering_refused');
    sg.set('workflowCards/child-b', { ...sg.get('workflowCards/child-b'), recoveryFlags: [], metadata: { awaitingHuman: { stage: 'backlog', action: 'await_human', at: 1 } } });
    assert.equal((await call({ action: 'link_dependency', cardId: 'child-b', dependsOn: ['child-a'], runId: 'run-1' })).reason, 'card_ordering_refused');
  });

  it('resolves the run from the verified task when the call names no run id', async () => {
    let linked = await call({ action: 'link_dependency', cardId: 'child-b', dependsOn: ['child-a'] });
    assert.equal(linked.ok, true, JSON.stringify(linked));
    let moved = await call({ action: 'transition', cardId: 'child-a', toColumnId: 'ready' });
    assert.notEqual(moved.reason, 'card_ordering_refused', JSON.stringify(moved));
  });

  it('keeps the own card of the run to the existing gates, and refuses a link on it', async () => {
    let moved = await call({ action: 'transition', cardId: RUN_CARD, toColumnId: 'backlog' });
    assert.notEqual(moved.reason, 'card_ordering_refused', JSON.stringify(moved));
    let linked = await call({ action: 'link_dependency', cardId: 'child-b', dependsOn: [RUN_CARD] });
    assert.equal(linked.reason, 'card_ordering_refused', JSON.stringify(linked));
  });

  it('links a child whose upstream has an active run: only the changed card is checked', async () => {
    sg.set('workflowRuns/run-child', {
      id: 'run-child',
      cardId: 'child-a',
      boardId: sg.get(`workflowCards/${RUN_CARD}`).boardId,
      status: 'running',
      taskIds: ['task-child'],
      roleRouting: { stage: 'execute', agent: 'worker' },
    });
    let linked = await call({ action: 'link_dependency', cardId: 'child-b', dependsOn: ['child-a'], runId: 'run-1' });
    assert.equal(linked.ok, true, JSON.stringify(linked));
  });

  it('leaves a task that belongs to no workflow run to the existing gates', async () => {
    let linked = await call({ action: 'link_dependency', cardId: 'stranger', dependsOn: ['child-a'] }, { task: 'task-chat' });
    assert.notEqual(linked.reason, 'card_ordering_refused', JSON.stringify(linked));
  });

  it('fails closed on a run id without a verified binding, and keeps a plain call without run or binding on the card.write gate', async () => {
    let anonymous = derivePrincipal({ channel: 'mcp' });
    let named = await service.linkDependency(
      { cardId: 'child-b', dependsOn: ['child-a'], runId: 'run-1' },
      { principal: anonymous },
    );
    assert.equal(named.reason, 'card_ordering_refused', JSON.stringify(named));
    let plain = await service.linkDependency({ cardId: 'stranger', dependsOn: ['child-a'] }, { principal: anonymous });
    assert.equal(plain.ok, true, 'a non-orchestrator call without a run is decided by card.write, as before');
  });

  it('refuses a run-ordered call from a non-agent principal, such as a human who passes a run id', async () => {
    let result = await service.linkDependency(
      { cardId: 'child-b', dependsOn: ['child-a'], runId: 'run-1' },
      { principal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }), verifiedTaskId: TASK },
    );
    assert.equal(result.reason, 'card_ordering_refused');
  });

  function holdChild(id, cause) {
    let card = sg.get(`workflowCards/${id}`);
    sg.set(`workflowCards/${id}`, {
      ...card,
      metadata: {
        ...card.metadata,
        orchestratorBlock: { cause, detail: 'The turn ended without a stage decision.', at: 1 },
        reworkCycles: 2,
      },
    });
  }

  it('releases an undecided hold on an allowed child move, keeps counters, and the card waits for its dependency', async () => {
    holdChild('child-b', 'undecided');
    sg.set('workflowRuns/run-child', {
      id: 'run-child',
      cardId: 'child-a',
      boardId: sg.get(`workflowCards/${RUN_CARD}`).boardId,
      status: 'running',
      taskIds: ['task-child'],
      roleRouting: { stage: 'execute', agent: 'worker' },
    });
    await call({ action: 'link_dependency', cardId: 'child-b', dependsOn: ['child-a'], runId: 'run-1' });
    let moved = await call({ action: 'transition', cardId: 'child-b', toColumnId: 'ready', runId: 'run-1' });
    assert.equal(moved.ok, true, JSON.stringify(moved));
    let card = sg.get('workflowCards/child-b');
    assert.equal(card.metadata.orchestratorBlock, undefined);
    assert.equal(card.metadata.reworkCycles, 2);
    assert.equal(card.columnId, 'ready');
    assert.equal(card.lifecycle, 'blocked');
  });

  it('keeps a duplicate_plan hold on an allowed child move', async () => {
    holdChild('child-b', 'duplicate_plan');
    await call({ action: 'link_dependency', cardId: 'child-b', dependsOn: ['child-a'], runId: 'run-1' });
    await call({ action: 'transition', cardId: 'child-b', toColumnId: 'ready', runId: 'run-1' });
    assert.equal(sg.get('workflowCards/child-b').metadata.orchestratorBlock.cause, 'duplicate_plan');
  });

  it('ignores a release option passed as a tool argument', async () => {
    holdChild('child-b', 'undecided');
    await service.requestWorkflowTransition(
      { cardId: 'child-b', toColumnId: 'ready', releaseUndecided: true },
      { principal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }) },
    );
    assert.equal(sg.get('workflowCards/child-b').metadata.orchestratorBlock?.cause, 'undecided');
  });

  it('releases nothing for a move that is not an ordering call', async () => {
    holdChild('stranger', 'undecided');
    await service.requestWorkflowTransition(
      { cardId: 'stranger', toColumnId: 'ready' },
      { principal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }) },
    );
    assert.equal(sg.get('workflowCards/stranger').metadata.orchestratorBlock?.cause, 'undecided');
  });

});

describe('orchestrate run starts its ordered children without a manual step', () => {
  let harness;
  let repo;
  let configDir;
  let previousConfigPath;
  let parentRunTask = 'task-parent-orchestrator';

  before(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'child-ordering-config-'));
    previousConfigPath = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_CONFIG_PATH = path.join(configDir, 'agent-portal.json');
    fs.writeFileSync(process.env.PORTAL_CONFIG_PATH, JSON.stringify({
      agentPortal: { modelRouting: { readOnlyStages: ['audit'] } },
    }));
  });

  after(() => {
    if (previousConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = previousConfigPath;
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    harness = createBoardHarness();
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'child-ordering-repo-'));
    let git = args => execFileSync('git', args, { cwd: repo, encoding: 'utf-8' });
    git(['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(repo, 'page.md'), 'one\n');
    git(['add', '-A']);
    git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base']);
    let { service, sg } = harness;
    for (let id of ['parent', 'child-a', 'child-b']) {
      harness.readyCard(id, {
        columnId: id === 'parent' ? 'ready' : 'backlog',
        projectId: `project-${id}`,
        ...(id === 'parent' ? {} : { cwd: repo }),
      });
    }
    service.createOrUpdateCard({ id: 'child-a', parentCardId: 'parent', actor: 'test' });
    service.createOrUpdateCard({ id: 'child-b', parentCardId: 'parent', actor: 'test' });
    sg.commit([
      { op: 'set', path: 'workflowRuns/seed-parent-run', value: {
        schema: 'workflow-run/v1', id: 'seed-parent-run', boardId: harness.board.id, cardId: 'parent',
        status: 'running', taskIds: [parentRunTask], startedAt: 1, updatedAt: 1,
        roleRouting: { stage: 'orchestrate', agent: SLUG }, stageProtocol: 'tool', projectOrchestrator: MAIN_SCOPE,
      } },
      { op: 'set', path: 'workflowLeases/parent', value: {
        cardId: 'parent', runId: 'seed-parent-run', leaseOwner: 'lease-1', leaseExpiresAt: Date.now() + 1e9,
      } },
    ], 'test:seed-parent');
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
    fs.rmSync(repo, { recursive: true, force: true });
  });

  function liveTasks(extra = []) {
    return new Map([
      ...Object.values(harness.sg.get('workflowRuns') ?? {})
        .filter(run => run.status === 'running')
        .flatMap(run => run.taskIds.map(taskId => [taskId, { id: taskId, status: 'running', events: [], updatedAt: harness.clock.value }])),
      ...extra,
    ]);
  }

  async function finishTurn(cardId, text) {
    let run = harness.runOf(cardId);
    harness.requestFixtureStage(run, text);
    let completed = run.taskIds.map(taskId => [taskId, {
      id: taskId, status: 'completed', completedAt: harness.clock.value, updatedAt: harness.clock.value, events: [{ text }],
    }]);
    await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, liveTasks(completed));
  }

  function callBoard(args) {
    return handleWorkflowBoardTool(
      { ...harness.pool.proxy, workflowBoardService: harness.service },
      'workflow_board',
      args,
      'mcp',
      { context: { verifiedSlug: SLUG, verifiedTaskId: parentRunTask } },
    ).then(result => JSON.parse(result.content[0].text).result);
  }

  it('starts child-b only after child-a is done', async () => {
    let { service, sg } = harness;
    asMainTask(sg, 'parent');
    service.updateWorkflowBoard({
      mode: 'autonomous',
      automation: {
        publishMode: 'after_audit',
        daemonFloorSignWaiver: { approver: 'local-human', reason: 'Test board' },
      },
    }, { gatedBy: 'board.control' });
    sg.commit([
      { op: 'set', path: 'workflowCards/child-b', value: {
        ...sg.get('workflowCards/child-b'),
        metadata: { ...(sg.get('workflowCards/child-b').metadata ?? {}), orchestratorBlock: { cause: 'undecided', runId: 'run-old' } },
      } },
    ], 'test:seed-undecided');

    let linked = await callBoard({ action: 'link_dependency', cardId: 'child-b', dependsOn: ['child-a'], runId: 'seed-parent-run' });
    assert.equal(linked.ok, true, JSON.stringify(linked));
    let movedB = await callBoard({ action: 'transition', cardId: 'child-b', toColumnId: 'ready', runId: 'seed-parent-run' });
    assert.equal(movedB.ok, true, JSON.stringify(movedB));
    let movedA = await callBoard({ action: 'transition', cardId: 'child-a', toColumnId: 'ready', runId: 'seed-parent-run' });
    assert.equal(movedA.ok, true, JSON.stringify(movedA));

    let tick = () => service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, liveTasks(), { drive: true })
      .then(() => service.drainWorkflowQueue(harness.board.id, {}));
    await tick();

    let runA = harness.runOf('child-a');
    assert.ok(runA, 'child-a has a run');
    assert.equal(runA.roleRouting.stage, 'orchestrate');
    assert.equal(sg.get('workflowCards/child-b').lifecycle, 'blocked', 'child-b is held while child-a runs');
    assert.equal(harness.pool.calls.length, 1, 'child-b has no call while child-a runs');
    assert.equal(sg.get('workflowRuns/seed-parent-run').cardId, 'parent', 'the parent run is not reassigned');

    let runsOf = cardId => Object.values(sg.get('workflowRuns')).filter(run => run.cardId === cardId).map(run => run.roleRouting?.stage);
    await finishTurn('child-a', 'Plan drafted.\nNEXT_STAGE: execute');
    await tick();
    assert.deepEqual(runsOf('child-a'), ['orchestrate', 'execute'], 'child-a runs execute after its plan');
    assert.equal(runsOf('child-b').length, 0, 'child-b has no run while child-a is in progress');

    let parentRun = () => sg.get('workflowRuns/seed-parent-run');
    let wake = async () => {
      harness.clock.value += 60 * 60 * 1000;
      await service.reconcileWorkflowEscalations({ boardId: harness.board.id });
      await service.drainWorkflowQueue(harness.board.id, {});
    };
    assert.equal(parentRun().cardId, 'parent', 'the parent run record is not reassigned');
    assert.equal(parentRun().status, 'running', 'the parent run stays running');
    assert.deepEqual(parentRun().taskIds, [parentRunTask], 'the parent run keeps its task');

    await finishTurn('child-a', 'Done.\nWORKFLOW_RESULT: completed');
    await service.drainWorkflowQueue(harness.board.id, {});
    assert.equal(sg.get('workflowCards/child-a').columnId, 'in-progress', 'execution ends in place');
    assert.equal(runsOf('child-b').length, 0, 'child-b has no run while child-a is in execution');

    await wake();
    assert.deepEqual(runsOf('child-a'), ['orchestrate', 'execute', 'orchestrate'], 'the orchestrator is woken in place');
    assert.equal(runsOf('child-b').length, 0, 'child-b has no run while child-a is woken');

    await finishTurn('child-a', 'Audit it.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: audit');
    await service.drainWorkflowQueue(harness.board.id, {});
    assert.equal(sg.get('workflowCards/child-a').columnId, 'quality-audit', 'the orchestrator names the audit');
    assert.equal(runsOf('child-b').length, 0, 'child-b has no run while child-a is in audit');
    await service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, liveTasks(), { drive: true });
    await service.drainWorkflowQueue(harness.board.id, {});
    assert.deepEqual(runsOf('child-a').slice(-1), ['audit'], 'child-a starts its audit run');
    assert.equal(runsOf('child-b').length, 0, 'child-b has no run while child-a is audited');
    let auditRun = harness.runOf('child-a');
    assert.equal(auditRun.roleRouting.stage, 'audit');
    let auditTasks = new Map(auditRun.taskIds.map(id => [id, {
      id, status: 'completed', completedAt: harness.clock.value,
      events: [{ text: 'Looks good.\nCOMPLETION_PROOF: PASS' }],
    }]));
    await finishTurn('child-a', 'Looks good.\nCOMPLETION_PROOF: PASS');
    await service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, liveTasks([...auditTasks]), { drive: true });
    assert.equal(sg.get('workflowCards/child-a').columnId, 'quality-audit', 'child-a is not done before the close');
    assert.equal(runsOf('child-b').length, 0, 'child-b has no run while child-a awaits its close');
    let check = sg.get('workflowChecks/child-a')?.checks?.audit;
    assert.equal(check?.status, 'passed', JSON.stringify({ check, card: sg.get('workflowCards/child-a').metadata }));

    let closed = await service.completeCard(
      { cardId: 'child-a', reason: 'Verified' },
      { principal: agentPrincipal({ slug: SLUG }) },
    );
    assert.equal(closed.ok, true, closed.reason);
    for (let tick = 0; tick < 3 && sg.get('workflowCards/child-a').columnId !== 'done'; tick += 1) {
      await service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, liveTasks(), { drive: true });
    }
    assert.equal(sg.get('workflowCards/child-a').columnId, 'done', 'child-a reaches done');
    let doneAt = Object.values(sg.get('workflowTransitions')).find(event => event.cardId === 'child-a' && event.toColumnId === 'done')?.createdAt;
    assert.ok(doneAt, 'child-a has a transition into done');

    await service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, liveTasks(), { drive: true });
    await service.drainWorkflowQueue(harness.board.id, {});
    assert.deepEqual(runsOf('child-b'), ['orchestrate'], 'child-b gets exactly one orchestrate run');
    let runB = harness.runOf('child-b');
    assert.ok(runB.startedAt > doneAt, 'child-b starts after child-a is done');
    assert.notEqual(sg.get('workflowCards/child-b').lifecycle, 'blocked', 'child-b is released');
    assert.equal(sg.get('workflowRuns/seed-parent-run').cardId, 'parent', 'the parent run is not reassigned');
    assert.equal(sg.get('workflowRuns/seed-parent-run').status, 'running', 'the parent run stays running');
    assert.deepEqual(sg.get('workflowRuns/seed-parent-run').taskIds, [parentRunTask], 'the parent run keeps its task');
  });
  it('does not start a linked child in backlog after its upstream is done, and starts one in ready', async () => {
    let { service, sg } = harness;
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    harness.readyCard('upstream', { columnId: 'done' });
    harness.readyCard('waiting-backlog', { columnId: 'backlog' });
    harness.readyCard('waiting-ready', { columnId: 'ready' });
    for (let cardId of ['waiting-backlog', 'waiting-ready']) {
      let linked = await service.linkDependency({ cardId, dependsOn: ['upstream'] }, { principal: undefined });
      assert.equal(linked.ok, true, JSON.stringify(linked));
    }
    await service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, new Map(), { drive: true });
    await service.drainWorkflowQueue(harness.board.id, {});
    assert.equal(harness.runOf('waiting-backlog'), null, 'a backlog card gets no run without a move');
    assert.equal(sg.get('workflowCards/waiting-backlog').columnId, 'backlog');
    assert.equal(sg.get('workflowCards/waiting-backlog').lifecycle, 'queued', 'the release queues the card in backlog, and no drain starts it');
    assert.ok(harness.runOf('waiting-ready'), 'a ready card with a done upstream starts a run');
  });

  it('holds a decomposed sibling that depends on a sibling until that sibling is done', async () => {
    let { service, sg } = harness;
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    let result = await service.decomposeWorkItem({
      cardId: 'parent',
      childColumnId: 'ready',
      childItems: [
        { id: 'x1', title: 'First', body: 'First step.', projectId: 'project-parent', owner: 'orchestrator', acceptanceCriteria: ['Done'] },
        { id: 'x2', title: 'Second', body: 'Second step.', projectId: 'project-parent', owner: 'orchestrator', acceptanceCriteria: ['Done'], dependsOn: ['x1'] },
      ],
    }, {});
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 300));
    await service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, new Map(), { drive: true });
    await service.drainWorkflowQueue(harness.board.id, {});
    assert.deepEqual(sg.get('workflowCards/x2').dependsOn.map(dep => dep.cardId), ['x1'], 'x2 depends on its sibling x1');
    assert.equal(sg.get('workflowCards/x2').lifecycle, 'blocked', 'x2 is held until x1 is done');
    assert.ok(harness.runOf('x1'), 'x1 starts');
    assert.equal(harness.runOf('x2'), null, 'x2 has no run while x1 is not done');
  });

});
