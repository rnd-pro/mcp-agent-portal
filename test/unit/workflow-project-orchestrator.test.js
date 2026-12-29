import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync as run } from 'node:child_process';

import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { createProjectOrchestrators, projectOrchestratorKey } from '../../src/node/project-orchestrators.js';
import { projectTabsFor } from '../../src/node/project-tabs.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { nextStageRequest } from '../../src/node/workflow-run-markers.js';
import { handleWorkflowBoardTool } from '../../src/node/proxy/workflow-board-tools.js';
import {
  resolveExecutorPolicy, stageProtocolForRoutes,
} from '../../src/node/resource-policy/executor-capabilities.js';
import { createMcpHttpHandler } from '../../src/node/proxy/mcp-http-handler.js';
import { _routeToolCall } from '../../src/node/server/web-server.js';
import { TaskSecretStore } from '../../packages/agent-pool-mcp/src/runner/task-secret-store.js';
import { otherReadDirs } from './support/read-dirs.js';

// An Agent Pool stub: every delegate starts a task and answers with the route the Portal resolved, as the
// real pool records it after its launch check (plus the policy sub-agent model and the orchestrate-only guard).
function makePool() {
  let pool = {
    calls: [],
    proxy: {
      portalMcpUrl: 'http://127.0.0.1:1234/mcp',
      requestFromChild: async (server, _method, payload) => {
        if (server !== 'agent-pool') return { content: [{ type: 'text', text: JSON.stringify({ ok: true, files: [] }) }] };
        if (payload?.name !== 'delegate_task') return { content: [{ type: 'text', text: 'ok' }] };
        let args = payload.arguments;
        pool.calls.push(args);
        let taskId = `${String(pool.calls.length).padStart(8, '0')}-0000-4000-8000-000000000000`;
        return {
          content: [{ type: 'text', text: `Started task ${taskId}` }],
          structuredContent: {
            taskId,
            routing: {
              ...args.route,
              subagentModel: 'claude-haiku-5-5',
              orchestrateOnly: args.stage === 'orchestrate',
            },
          },
        };
      },
      chatWsServer: { taskChatMap: new Map() },
    },
  };
  return pool;
}

describe('project orchestrator sessions', () => {
  let tmpDir;
  let sg;
  let clock;
  let idSeq;
  let pool;
  let service;
  let board;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-project-orchestrator-'));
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
    service.updateWorkflowBoard({ patch: { automation: { globalParallelLimit: 99 } }, actor: 'test', reason: 'test' });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function readyCard(id, overrides = {}) {
    return service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Work item.',
      columnId: 'ready',
      projectId: 'site',
      domain: 'backend',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
      actor: 'test',
      ...overrides,
    }).card;
  }

  function runOf(cardId) {
    return Object.values(sg.get('workflowRuns') || {}).filter(run => run.cardId === cardId).at(-1) ?? null;
  }

  function registry() {
    return Object.values(sg.get('projectOrchestrators') || {});
  }

  it('selects the protocol from the resolved executor and authenticated hub', async () => {
    let route = provider => ({
      provider,
      executor: { capabilities: ['mcp-hub'] },
    });
    assert.equal(stageProtocolForRoutes([route('codex')], true), 'tool');
    assert.equal(stageProtocolForRoutes([route('claude')], true), 'tool');
    assert.equal(stageProtocolForRoutes([route('antigravity')], true), 'tool');
    assert.equal(stageProtocolForRoutes([route('codex')], false), 'directive');
    assert.equal(stageProtocolForRoutes([route('kimi')], true), 'directive');
    let disabled = { provider: 'codex', executor: { capabilities: [] } };
    assert.equal(stageProtocolForRoutes([disabled], true), 'directive');
    assert.equal(stageProtocolForRoutes([route('codex'), route('kimi')], true), 'directive');
    pool.proxy.portalMcpUrl = null;
    readyCard('legacy');
    await service.orchestrateWorkItem({ cardId: 'legacy', force: true });
    assert.equal(runOf('legacy').stageProtocol, 'directive');
    assert.match(pool.calls.at(-1).prompt, /NEXT_STAGE: execute/);
    assert.doesNotMatch(pool.calls.at(-1).prompt, /workflow_board action=request_stage/);
  });

  it('uses the resolved route policy even when the hub is available', async () => {
    let previous = process.env.AGENT_POOL_MODEL_ROUTING;
    let capabilities = resolveExecutorPolicy().capabilities;
    for (let provider of Object.keys(capabilities)) {
      capabilities[provider] = capabilities[provider].filter(capability => capability !== 'mcp-hub');
    }
    process.env.AGENT_POOL_MODEL_ROUTING = JSON.stringify({ executors: { capabilities } });
    try {
      readyCard('no-hub-capability');
      await service.orchestrateWorkItem({ cardId: 'no-hub-capability', force: true });
      assert.equal(runOf('no-hub-capability').stageProtocol, 'directive');
      assert.match(pool.calls.at(-1).prompt, /NEXT_STAGE: execute/);
      assert.doesNotMatch(pool.calls.at(-1).prompt, /workflow_board action=request_stage/);
    } finally {
      if (previous === undefined) delete process.env.AGENT_POOL_MODEL_ROUTING;
      else process.env.AGENT_POOL_MODEL_ROUTING = previous;
    }
  });

  it('selects tool protocol for the guarded Codex route without launching a provider', async () => {
    let previous = process.env.AGENT_POOL_PROVIDERS;
    process.env.AGENT_POOL_PROVIDERS = 'codex';
    try {
      readyCard('codex');
      await service.orchestrateWorkItem({ cardId: 'codex', force: true, provider: 'codex' });
      let call = pool.calls.at(-1);
      assert.equal(call.route.provider, 'codex');
      assert.equal(runOf('codex').stageProtocol, 'tool');
      assert.match(call.prompt, /workflow_board action=request_stage/);
      assert.doesNotMatch(call.prompt, /NEXT_STAGE:/);
    } finally {
      if (previous === undefined) delete process.env.AGENT_POOL_PROVIDERS;
      else process.env.AGENT_POOL_PROVIDERS = previous;
    }
  });

  it('binds direct and hub requests to the authenticated task', async () => {
    readyCard('transport');
    await service.orchestrateWorkItem({ cardId: 'transport', force: true });
    let run = runOf('transport');
    assert.equal(run.stageProtocol, 'tool');
    let store = new TaskSecretStore();
    let { secret } = store.mint({ taskId: run.taskIds[0], serverAssignedSlug: run.roleRouting.agent });
    pool.proxy.workflowBoardService = service;
    let handler = createMcpHttpHandler({
      tools: [{ name: 'workflow_board' }, { name: 'call_tool' }],
      onToolCall: (name, args, options) => _routeToolCall(pool.proxy, name, args, {
        ...options, stateGraph: sg,
      }),
    });
    let server = http.createServer(handler);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      let url = 'http://127.0.0.1:' + server.address().port + '/mcp';
      let send = (body, headers = {}) => fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
      });
      let initParams = {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' },
      };
      let init = await send({
        method: 'initialize',
        params: initParams,
      }, { 'X-Agent-Portal-Task-Secret': secret });
      let session = init.headers.get('mcp-session-id');
      await init.json();
      assert.ok(session);
      let args = {
        action: 'request_stage', cardId: 'transport', runId: run.id, stage: 'execute', plan: 'Plan.',
      };
      let invoke = async (name, arguments_, sessionId = session) => {
        let response = await send({ method: 'tools/call', params: { name, arguments: arguments_ } },
          { 'Mcp-Session-Id': sessionId });
        let body = await response.json();
        return JSON.parse(body.result.content[0].text).result;
      };
      assert.equal((await invoke('workflow_board', args)).recorded, true);
      assert.equal((await invoke('call_tool', { name: 'workflow_board', arguments: args })).replay, true);
      let anonymous = await send({
        method: 'initialize',
        params: initParams,
      });
      let anonymousSession = anonymous.headers.get('mcp-session-id');
      await anonymous.json();
      let denied = await invoke('workflow_board', args, anonymousSession);
      assert.equal(denied.reason, 'stage_authority_mismatch');
      assert.equal(denied.failures[0].gate, 'caller_task');
      assert.equal(service.getCard('transport').columnId, 'ready');
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  function registerProject(id, directory) {
    sg.set(`projects/${id}`, {
      name: id,
      path: directory,
    }, 'test');
    return projectOrchestratorKey({
      projectId: id,
      cwd: directory,
    });
  }

  function journalEvents(cardId, count) {
    sg.commit(Array.from({ length: count }, (_, index) => ({
      op: 'set',
      path: `workflowTransitions/${cardId}-${index}`,
      value: {
        id: `${cardId}-${index}`,
        eventType: 'card_update',
        boardId: board.id,
        cardId,
        createdAt: clock++,
        sideEffects: [],
      },
    })), 'test');
  }

  it('looks each card up once per checkpoint update and once per restore, and sees a later registration', () => {
    let cardIds = ['first', 'second', 'third'];
    let elsewhere = path.join(tmpDir, 'elsewhere');
    let keys = ['site', 'docs'].map(projectId => projectOrchestratorKey({ projectId, cwd: elsewhere }));
    for (let projectId of ['site', 'docs']) {
      createProjectOrchestrators({ stateGraph: sg }).ensure({ projectId, cwd: elsewhere });
    }
    for (let cardId of cardIds) {
      readyCard(cardId, {
        projectId: null,
        cwd: tmpDir,
      });
      journalEvents(cardId, 20);
    }
    let tabs = projectTabsFor(sg);
    let resolve = tabs.resolveProjectIdentity;
    let lookups = 0;
    tabs.resolveProjectIdentity = (work) => {
      lookups += 1;
      return resolve(work);
    };
    let lookupsOf = (pass) => {
      lookups = 0;
      let result = pass();
      return [lookups, result];
    };
    let { checkpoints } = service.orchestration;
    assert.equal(lookupsOf(() => checkpoints.consolidate(keys[0]))[0], cardIds.length);
    assert.equal(lookupsOf(() => checkpoints.restore(keys))[0], cardIds.length);
    registerProject('site', tmpDir);
    let [count, { replayed }] = lookupsOf(() => checkpoints.consolidate(keys[0]));
    assert.equal(count, cardIds.length);
    assert.ok(replayed >= 60, 'the events of the cards now belong to the registered project');
  });

  it('keeps a task card of MAIN out of the project of its repository', () => {
    let key = registerProject('registered', tmpDir);
    readyCard('ordinary', {
      projectId: null,
      cwd: tmpDir,
    });
    readyCard('global', {
      projectId: null,
      cwd: tmpDir,
    });
    sg.merge('workflowCards/global', { metadata: { mainRequest: true } }, 'test');
    let { checkpoints } = service.orchestration;
    checkpoints.consolidate(key);
    journalEvents('global', 3);
    assert.equal(checkpoints.consolidate(key).replayed, 0);
    journalEvents('ordinary', 3);
    assert.equal(checkpoints.consolidate(key).replayed, 3);
  });

  it('does not apply a recorded request when the run lost its authority before the turn ended', async () => {
    readyCard('overtaken');
    await service.orchestrateWorkItem({ cardId: 'overtaken', force: true });
    assert.equal(requestStage('overtaken', 'execute').recorded, true);
    sg.merge(`orchestratorInboxes/${runOf('overtaken').projectOrchestrator}`, { runId: 'another-run' }, 'test');
    await settleTurn('overtaken');
    assert.equal(service.getCard('overtaken').columnId, 'ready');
  });

  it('lets the project orchestrator request a stage for a card that names its project only by the repository', async () => {
    let key = registerProject('registered', tmpDir);
    readyCard('by-repository', {
      projectId: null,
      cwd: tmpDir,
    });
    await service.orchestrateWorkItem({ cardId: 'by-repository', force: true });
    let run = runOf('by-repository');
    assert.equal(service.getCard('by-repository').projectId, null);
    assert.equal(run.projectOrchestrator, key);
    assert.deepEqual(requestStage('by-repository', 'execute'), {
      ok: true,
      recorded: true,
      replay: false,
    });
    await finish('by-repository', 'Plan.');
    assert.equal(service.getCard('by-repository').metadata.plan.runId, run.id, 'the recorded request is applied');
  });

  it('names the check that denies a stage request and records nothing', async () => {
    readyCard('denied');
    await service.orchestrateWorkItem({ cardId: 'denied', force: true });
    let run = runOf('denied');
    let key = run.projectOrchestrator;
    let changes = [
      ['active_run', `workflowRuns/${run.id}`, { status: 'completed' }],
      ['input_revision', `workflowRuns/${run.id}`, { inputRevision: 7 }],
      ['card_scope', 'workflowCards/denied', { title: 'Another scope' }],
      ['project_orchestrator', `workflowRuns/${run.id}`, { projectOrchestrator: 'another-project' }],
      ['card_lease', 'workflowLeases/denied', { runId: 'another-run' }],
      ['card_lease', 'workflowLeases/denied', { leaseExpiresAt: 1 }],
      ['orchestrator_turn', `orchestratorInboxes/${key}`, { runId: 'another-run' }],
    ];
    for (let [gate, target, change] of changes) {
      let before = structuredClone(sg.get(target));
      sg.merge(target, change, 'test');
      let denied = requestStage('denied', 'execute');
      assert.equal(denied.reason, 'stage_authority_mismatch', gate);
      assert.deepEqual(denied.failures.map(failure => failure.gate), [gate]);
      assert.match(denied.message, new RegExp(`^${gate}: `));
      assert.equal(sg.get(`workflowRuns/${run.id}`).stageIntent ?? null, null);
      sg.set(target, before, 'test');
    }
    let leaseFile = path.join(tmpDir, 'project-orchestrators', `${key}.lease`);
    let holder = fs.readFileSync(leaseFile, 'utf8');
    fs.writeFileSync(leaseFile, JSON.stringify({ ...JSON.parse(holder), runId: 'another-run' }));
    assert.equal(requestStage('denied', 'execute').failures[0].gate, 'orchestrator_lease');
    fs.writeFileSync(leaseFile, holder);
    assert.equal(requestStage('denied', 'execute').recorded, true);
  });

  async function finish(cardId, text) {
    let run = runOf(cardId);
    let stage = nextStageRequest(text);
    if (stage && run.stageProtocol === 'tool') {
      let plan = text.replace(/\n?NEXT_STAGE: (execute|audit)\s*$/i, '')
        .replace(/^WORKFLOW_RESULT:.*$/gm, '').trim();
      let result = service.requestWorkflowStage({ cardId, runId: run.id, stage, plan }, {
        principal: agentPrincipal({ slug: run.roleRouting.agent }),
        verifiedTaskId: run.taskIds[0],
      });
      assert.equal(result.ok, true, JSON.stringify(result));
    }
    let runtimeTasks = new Map(run.taskIds.map(taskId => [taskId, {
      id: taskId,
      status: 'completed',
      completedAt: clock,
      events: [{ text }],
    }]));
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, runtimeTasks);
  }

  it('creates one orchestrator session per project and resumes it for the next card and turn', async () => {
    readyCard('a');
    readyCard('b');
    readyCard('other', { projectId: 'docs' });

    await service.orchestrateWorkItem({ cardId: 'a', force: true });
    let first = pool.calls.at(-1);
    assert.equal(first.agent_slug, 'orchestrator');
    assert.equal(first.stage, 'orchestrate');
    assert.equal(first.cwd, tmpDir, 'the session always runs in the project root, where Claude Code stores it');
    assert.equal(first.session_id, undefined, 'the first turn starts the session');
    let [record] = registry();
    assert.equal(record.chatId, first.chat_id);
    assert.equal(record.projectId, 'site');
    assert.equal(record.turns, 1);
    assert.equal(runOf('a').projectOrchestrator, record.key);
    assert.equal(sg.getChat(record.chatId).agent, 'orchestrator');

    // Agent Pool reports the session id of the finished turn on the chat (task-router).
    sg.updateChatSession(record.chatId, 'session-site');
    await finish('a', 'Plan: edit src/a.js, run the unit tests.\nWORKFLOW_RESULT: completed');

    await service.orchestrateWorkItem({ cardId: 'b', force: true });
    let second = pool.calls.at(-1);
    assert.equal(second.chat_id, record.chatId, 'the second card is a turn of the same session');
    assert.equal(second.session_id, 'session-site');
    assert.match(second.prompt, /durable orchestrator of project site/);
    let updated = service.projectOrchestrators().find(item => item.key === record.key);
    assert.equal(updated.turns, 2);
    assert.equal(updated.lastTurn.cardId, 'b');
    assert.equal(updated.lastTurn.resumedSession, 'session-site');
    assert.deepEqual(updated.recentCards, ['b', 'a']);
    assert.equal(sg.getChat(record.chatId).activeGoalId, service.getCard('b').entityRefs.goalId,
      'the active goal of the shared chat is the card of this turn');

    await service.orchestrateWorkItem({ cardId: 'other', force: true });
    assert.notEqual(pool.calls.at(-1).chat_id, record.chatId, 'another project has its own session');
    assert.equal(registry().length, 2);
  });

  it('files the orchestrator chat under the registered project when the card has no project id', () => {
    let repo = path.join(tmpDir, 'repo');
    let checkout = path.join(tmpDir, 'checkout');
    fs.mkdirSync(repo);
    run('git', ['init', '-q'], { cwd: repo });
    run('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
    run('git', ['worktree', 'add', '-q', checkout], { cwd: repo });
    sg.commit([{ op: 'set', path: 'projects/p1', value: { name: 'repo', path: repo } }], 'test');
    let orchestrators = createProjectOrchestrators({ stateGraph: sg, now: () => clock });

    let own = orchestrators.ensure({ cwd: repo });
    let linked = orchestrators.ensure({ cwd: checkout });
    let stranger = orchestrators.ensure({ cwd: tmpDir });

    assert.equal(sg.getChat(own.chatId).projectId, 'p1');
    assert.equal(linked.chatId, own.chatId);
    assert.equal(sg.getChat(stranger.chatId).projectId ?? null, null);
  });

  function cardWithWorktree(id, worktreePath, overrides = {}) {
    readyCard(id, overrides);
    let card = sg.get(`workflowCards/${id}`);
    sg.commit([
      {
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...card,
          metadata: {
            ...card.metadata,
            worktree: {
              path: worktreePath,
              branch: `agent-portal/${id}`,
              repoRoot: tmpDir,
            },
          },
        },
      },
    ], 'test');
  }

  it('lets an orchestrate run read the card worktree without adding it as a working directory', async () => {
    let worktreePath = path.join(tmpDir, 'card-worktree');
    fs.mkdirSync(worktreePath);
    cardWithWorktree('with-files', worktreePath);
    await service.orchestrateWorkItem({ cardId: 'with-files', force: true });
    let call = pool.calls.at(-1);
    assert.equal(call.stage, 'orchestrate');
    assert.equal(call.cwd, tmpDir);
    assert.deepEqual(otherReadDirs(call), [worktreePath]);
    assert.equal(Object.hasOwn(call, 'include_dirs'), false);
  });

  it('adds no directory for other stages, without a worktree or for a removed worktree', async () => {
    readyCard('no-worktree', { projectId: 'first' });
    cardWithWorktree('removed', path.join(tmpDir, 'removed-worktree'), { projectId: 'second' });
    readyCard('executed', {
      projectId: 'third',
      assignedAgent: 'backend-engineer',
      columnId: 'in-progress',
    });
    let stages = [];
    for (let cardId of ['no-worktree', 'removed', 'executed']) {
      await service.orchestrateWorkItem({ cardId, force: true });
      let call = pool.calls.at(-1);
      stages.push(call.stage);
      assert.deepEqual(otherReadDirs(call), [], cardId);
      assert.equal(Object.hasOwn(call, 'include_dirs'), false, cardId);
    }
    assert.deepEqual(stages, ['orchestrate', 'orchestrate', 'execute']);
  });

  it('starts nothing for a card whose recorded worktree has no repository any more', async () => {
    let worktreePath = path.join(tmpDir, 'card-worktree');
    fs.mkdirSync(worktreePath);
    cardWithWorktree('orphan', worktreePath, {
      assignedAgent: 'backend-engineer',
      columnId: 'in-progress',
    });
    let started = await service.orchestrateWorkItem({
      cardId: 'orphan',
      force: true,
    });
    assert.match(started.run.error, /base repository of the recorded working copy is unavailable/);
    assert.equal(pool.calls.length, 0);
  });

  it('runs one turn of a project session at a time: the next card waits, then starts', async () => {
    readyCard('first');
    readyCard('second');
    await service.orchestrateWorkItem({ cardId: 'first', force: true });

    let waiting = await service.orchestrateWorkItem({ cardId: 'second' });
    assert.equal(waiting.waiting, true);
    assert.equal(waiting.refusal.reason, 'orchestrator_busy');
    assert.equal(pool.calls.length, 1, 'no second process while the session runs a turn');
    assert.equal(runOf('second'), null, 'a wait is not a failed run');
    let entry = service.listQueueEntries(board.id).find(item => item.cardId === 'second');
    assert.equal(entry.capacityWait.reason, 'orchestrator_busy');

    await finish('first', 'Plan.\nWORKFLOW_RESULT: completed');
    let drain = await service.drainWorkflowQueue(board.id, {});
    assert.ok(drain.admitted.some(item => item.cardId === 'second'));
    assert.equal(pool.calls.filter(call => call.stage === 'orchestrate').length, 2);
  });

  it('preserves an authenticated testing decision through handoff and renders it for workers', async () => {
    let checkRequest = run => {
      let prompt = pool.calls.at(-1).prompt;
      let requests = prompt.split('\n').filter(line => line.startsWith('{"action":"request_stage"'));
      assert.equal(requests.length, 1);
      assert.deepEqual(JSON.parse(requests[0]), {
        action: 'request_stage', cardId: 'testing-decision', runId: run.id, stage: 'execute', plan: '<complete plan>',
      });
      assert.match(prompt, /revision and scope.*who will verify what and when/);
    };
    readyCard('testing-decision');
    await service.orchestrateWorkItem({ cardId: 'testing-decision', force: true });
    let run = runOf('testing-decision');
    checkRequest(run);
    let args = {
      action: 'request_stage', cardId: 'testing-decision', runId: run.id,
      stage: 'execute', plan: 'Review the source. Parser passed on R1. QA checks the build after integration. Tests are required in this text only.', testingMode: 'none',
    };
    let context = { verifiedSlug: run.roleRouting.agent, verifiedTaskId: run.taskIds[0] };
    let call = async input => {
      let result = await handleWorkflowBoardTool(null, 'workflow_board', input, 'mcp', {
        workflowService: service, context,
      });
      return JSON.parse(result.content[0].text);
    };
    assert.equal((await call({ ...args, testingMode: 'invalid' })).ok, false);
    assert.equal(service.requestWorkflowStage({ ...args, action: undefined }, context).ok, false);
    assert.equal((await call(args)).result.recorded, true);
    assert.equal((await call(args)).result.replay, true);
    assert.equal((await call({ ...args, testingMode: 'required' })).result.ok, false);
    let tasks = new Map(run.taskIds.map(id => [id, {
      id, status: 'completed', completedAt: clock, events: [{ text: 'WORKFLOW_RESULT: completed' }],
    }]));
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, tasks);
    assert.equal(service.getCard('testing-decision').metadata.testingDecision.mode, 'none');
    service.updateWorkItem({
      cardId: 'testing-decision', patch: { metadata: { testingDecision: { mode: 'required' } } },
    });
    assert.equal(service.getCard('testing-decision').metadata.testingDecision.mode, 'none');
    await service.drainWorkflowQueue(board.id, {});
    assert.match(pool.calls.at(-1).prompt, /Testing decision: no tests/);
    assert.ok(pool.calls.at(-1).prompt.includes(args.plan));
    await finish('testing-decision', 'Source reviewed.\nWORKFLOW_RESULT: completed');
    let card = service.getCard('testing-decision');
    sg.merge('workflowCards/testing-decision', {
      metadata: { ...card.metadata, orchestratorTurn: { at: clock } },
    }, 'test');
    await service.orchestrateWorkItem({ cardId: 'testing-decision', force: true });
    let returned = runOf('testing-decision');
    checkRequest(returned);
    assert.match(pool.calls.at(-1).prompt, /Card position:/);
    assert.match(pool.calls.at(-1).prompt, /Testing decision: no tests/);
    let revision = {
      cardId: 'testing-decision', runId: returned.id, stage: 'audit', plan: 'Check the integrated build against the R1 parser result.',
      testingMode: 'required',
    };
    let principal = agentPrincipal({ slug: returned.roleRouting.agent });
    let revised = service.requestWorkflowStage(revision, {
      principal, verifiedTaskId: returned.taskIds[0],
    });
    assert.equal(revised.ok, true, JSON.stringify(revised));
    let auditTasks = new Map(returned.taskIds.map(id => [id, {
      id, status: 'completed', completedAt: clock, events: [{ text: 'WORKFLOW_RESULT: completed' }],
    }]));
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, auditTasks);
    assert.equal(service.getCard('testing-decision').metadata.testingDecision.mode, 'required');
    let auditPrompt = service.buildWorkItemPrompt(service.getCard('testing-decision'), { stage: 'audit' });
    assert.ok(auditPrompt.includes(revision.plan));
    assert.match(auditPrompt, /current evidence for this revision/);
    assert.match(auditPrompt, /Testing decision: tests are required/);
    assert.match(auditPrompt, /Quality audit task:/);
    assert.match(auditPrompt, /before it can commit or publish.*pending for the orchestrator/);
    assert.match(auditPrompt, /final delivery review require actual delivery evidence/);
    assert.doesNotMatch(auditPrompt, /when the work meets every acceptance criterion/);
  });

  it('binds a stage intent to its verified task and settles it once', async () => {
    readyCard('intent');
    await service.orchestrateWorkItem({ cardId: 'intent', force: true });
    let run = runOf('intent');
    let args = {
      action: 'request_stage', cardId: 'intent', runId: run.id, stage: 'execute', plan: '  Exact plan.\n',
    };
    let options = {
      workflowService: service,
      context: { verifiedSlug: run.roleRouting.agent, verifiedTaskId: run.taskIds[0] },
    };
    let call = async (input, context = options.context) => {
      let result = await handleWorkflowBoardTool(null, 'workflow_board', input, 'mcp', {
        ...options, context,
      });
      return JSON.parse(result.content[0].text);
    };
    assert.equal((await call(args, { ...options.context, verifiedTaskId: 'foreign' })).result.ok, false);
    assert.equal((await call(args, { ...options.context, verifiedSlug: 'foreign' })).result.ok, false);
    assert.equal((await call({ ...args, cardId: 'foreign' })).result.ok, false);
    assert.equal((await call({ ...args, plan: ' ' })).result?.ok ?? false, false);
    assert.equal((await call({ ...args, status: 'done' })).result?.ok ?? false, false);
    assert.equal((await call(args)).result.recorded, true);
    assert.equal((await call(args)).result.replay, true);
    assert.equal((await call({ ...args, plan: 'different' })).result.ok, false);
    assert.equal(service.getCard('intent').columnId, 'ready');
    let tasks = new Map(run.taskIds.map(id => [id, {
      id, status: 'completed', completedAt: clock, events: [{ text: 'WORKFLOW_RESULT: completed' }],
    }]));
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, tasks);
    assert.equal(service.getCard('intent').columnId, 'in-progress');
    assert.equal(service.getCard('intent').metadata.plan.text, args.plan);
    assert.equal(service.getCard('intent').metadata.testingDecision, undefined);
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, tasks);
    assert.equal((await call(args)).result.ok, false);
  });

  it('recovers an intent after restart and rejects stale or failed turns', async () => {
    readyCard('restart');
    await service.orchestrateWorkItem({ cardId: 'restart', force: true });
    let run = runOf('restart');
    let args = { cardId: 'restart', runId: run.id, stage: 'execute', plan: 'Implement the fix.' };
    let context = {
      principal: agentPrincipal({ slug: run.roleRouting.agent }), verifiedTaskId: run.taskIds[0],
    };
    assert.equal(service.requestWorkflowStage(args, context).ok, true);
    await sg.flushChatWrites();
    sg.flush();
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    sg.load();
    service = createWorkflowBoardService({
      stateGraph: sg, now: () => clock++, makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir, proxyManager: pool.proxy,
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
    assert.equal(service.requestWorkflowStage(args, context).replay, true);
    sg.merge('workflowCards/restart', { body: 'Changed scope.' }, 'test');
    assert.equal(service.requestWorkflowStage(args, context).ok, false);
    let tasks = new Map(run.taskIds.map(id => [id, {
      id, status: 'failed', completedAt: clock, events: [{ text: 'Failed.' }],
    }]));
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, tasks);
    assert.equal(service.getCard('restart').columnId, 'ready');
  });

  function requestStage(cardId, stage) {
    let run = runOf(cardId);
    return service.requestWorkflowStage({
      cardId, runId: run.id, stage, plan: 'Review the finished change.',
    }, {
      principal: agentPrincipal({ slug: run.roleRouting.agent }), verifiedTaskId: run.taskIds[0],
    });
  }

  it('allows an explicit parent fix during pending child delivery but keeps assembled review closed', async () => {
    let parent = readyCard('backend', { files: ['backend.js'] });
    let child = readyCard('server', { parentCardId: parent.id, files: ['server.js'] });
    let ref = { id: child.id, createdAt: child.createdAt, projectId: child.projectId };
    sg.merge('workflowCards/backend', {
      columnId: 'in-progress',
      metadata: { ...parent.metadata, executionChildren: [ref], orchestratorTurn: { at: clock } },
    }, 'test');
    await service.orchestrateWorkItem({ cardId: parent.id, force: true });
    assert.equal(requestStage(parent.id, 'audit').reason, 'child_delivery_pending');
    let request = requestStage(parent.id, 'execute');
    assert.equal(request.ok, true, JSON.stringify(request));
    await settleTurn(parent.id);
    assert.equal(service.getCard(parent.id).columnId, 'in-progress');
    assert.deepEqual(service.getCard(parent.id).metadata.executionChildren, [ref]);
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(runOf(parent.id).roleRouting.stage, 'execute');
    assert.equal(runOf(child.id), null);
  });

  it('refuses an audit of a card whose work was never executed, and records nothing', async () => {
    readyCard('unexecuted');
    await service.orchestrateWorkItem({ cardId: 'unexecuted', force: true });
    let refused = requestStage('unexecuted', 'audit');
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'stage_not_available');
    assert.deepEqual(refused.failures.map(failure => failure.gate), ['execution_required']);
    assert.match(refused.message, /Request the execute stage first/);
    assert.equal(runOf('unexecuted').stageIntent ?? null, null);
    assert.equal(requestStage('unexecuted', 'execute').ok, true, 'the same turn can still request the execution');
  });

  // The live board's Design stage between ready and in-progress, written as one revision.
  function addDesignStage() {
    let inProgress = board.columns.findIndex(column => column.id === 'in-progress');
    let design = {
      id: 'design',
      title: 'Design',
      automation: { trigger: 'lease_required', action: 'execute', mode: 'gated', agents: ['ui-designer'] },
    };
    sg.merge(`workflowBoards/${board.id}`, {
      columns: [...board.columns.slice(0, inProgress), design, ...board.columns.slice(inProgress)],
      transitions: [
        ...board.transitions,
        { from: 'ready', to: 'design', gates: ['has_owner_and_acceptance', 'no_active_blocker'] },
        { from: 'design', to: 'rejected', gates: [] },
      ],
      version: board.version + 1,
    });
    board = service.ensureBoard();
  }

  async function routeExecute(cardId, roleChoice) {
    readyCard(cardId);
    await service.orchestrateWorkItem({ cardId, force: true });
    if (roleChoice) service.updateWorkItem({ cardId, patch: { metadata: { roleChoice } } }, {});
    await finish(cardId, 'Plan: change it.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute');
    let columnId = service.getCard(cardId).columnId;
    await service.drainWorkflowQueue(board.id, {});
    let execute = pool.calls.at(-1);
    return { columnId, stage: execute.stage, agent: execute.agent_slug };
  }

  it('an orchestrator execute request starts a ui-designer card in the execution target, not in the column that connects the role', async () => {
    addDesignStage();
    let routed = await routeExecute('designer', { execute: { agent: 'ui-designer', reason: 'Layout work' } });
    assert.deepEqual(routed, { columnId: 'in-progress', stage: 'execute', agent: 'ui-designer' });
  });

  it('an orchestrator execute request with ui-engineer or no role choice starts in In Progress', async () => {
    addDesignStage();
    let engineer = await routeExecute('engineer', { execute: { agent: 'ui-engineer', reason: 'CSS-only change' } });
    assert.equal(engineer.columnId, 'in-progress');
    assert.equal(engineer.agent, 'ui-engineer');
    let plain = await routeExecute('plain', null);
    assert.equal(plain.columnId, 'in-progress');
    assert.equal(plain.stage, 'execute');
  });

  async function reworkFromAudit(cardId, auditStatus, { blocker = false } = {}) {
    await executedCardForReview(cardId);
    sg.merge(`workflowCards/${cardId}`, {
      columnId: 'quality-audit',
      ...(blocker ? { blockers: [{ id: 'blocker-1', reason: 'Open dependency' }] } : {}),
    });
    sg.commit([{
      op: 'set',
      path: `workflowChecks/${cardId}`,
      value: { cardId, checks: { audit: { status: auditStatus, at: 1 } } },
    }], 'test:audit-result');
    return requestStage(cardId, 'execute');
  }

  it('a failed audit sends the card from Quality Audit back to In Progress, with or without a ui-engineer choice', async () => {
    addDesignStage();
    let plain = await reworkFromAudit('reworked-plain', 'failed');
    assert.equal(plain.ok, true, JSON.stringify(plain.failures ?? plain));
    await settleTurn('reworked-plain');
    assert.equal(service.getCard('reworked-plain').columnId, 'in-progress');

    await executedCardForReview('reworked-engineer');
    service.updateWorkItem({
      cardId: 'reworked-engineer',
      patch: { metadata: { roleChoice: { execute: { agent: 'ui-engineer', reason: 'CSS-only change' } } } },
    }, {});
    sg.merge('workflowCards/reworked-engineer', { columnId: 'quality-audit' });
    sg.commit([{
      op: 'set',
      path: 'workflowChecks/reworked-engineer',
      value: { cardId: 'reworked-engineer', checks: { audit: { status: 'failed', at: 1 } } },
    }], 'test:audit-result');
    assert.equal(requestStage('reworked-engineer', 'execute').ok, true);
  });

  it('a card resting in another execute column without an edge to the target continues there', async () => {
    addDesignStage();
    await executedCardForReview('resting');
    sg.merge('workflowCards/resting', { columnId: 'design' });
    let requested = requestStage('resting', 'execute');
    assert.equal(requested.ok, true, requested.message);
    await settleTurn('resting');
    assert.equal(service.getCard('resting').columnId, 'design');
  });

  function moveByTurn(cardId, toColumnId) {
    let run = runOf(cardId);
    return service.requestWorkflowTransition({ cardId, toColumnId, reason: 'A new round.' }, {
      principal: agentPrincipal({ slug: run.roleRouting.agent }), verifiedTaskId: run.taskIds[0],
    });
  }

  // Round 1 passed its audit, the card was parked for the owner, and the answer brought it back to ready.
  async function answeredCard(cardId, metadata = {}) {
    addDesignStage();
    readyCard(cardId);
    holdCommitAndPassAudit(cardId);
    let card = service.getCard(cardId);
    sg.merge(`workflowCards/${cardId}`, {
      columnId: 'needs-decision',
      metadata: { ...card.metadata, awaitingHuman: { stage: 'needs-decision', action: 'await_human', at: 1 }, ...metadata },
    }, 'test:parked');
    service.replyToCard({ cardId, message: 'Make a new design round.' });
    await wake();
    assert.equal(service.getCard(cardId).columnId, 'ready');
    assert.equal(runOf(cardId).routing.stage, 'orchestrate');
    assert.equal(runOf(cardId).status, 'running');
  }

  async function wake() {
    await service.reconcileWorkflowEscalations({ boardId: board.id });
    await service.drainWorkflowQueue(board.id, {});
  }

  it('keeps a stage request when the turn moves the card to a column of that stage, and starts the new round', async () => {
    await answeredCard('round');
    assert.equal(requestStage('round', 'execute').ok, true);
    let moved = await moveByTurn('round', 'design');
    assert.equal(moved.status, 'accepted');
    assert.match(moved.detail, /execute request stays/);
    assert.equal(requestStage('round', 'execute').replay, true, 'the request is still valid');
    await settleTurn('round');

    let card = service.getCard('round');
    assert.equal(card.columnId, 'design');
    assert.equal(card.metadata.commitDecisionPending, undefined, 'the new round replaces the old decision');
    assert.equal(sg.get('workflowChecks/round').checks.audit.status, 'stale');
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(runOf('round').routing.stage, 'execute');
    assert.equal(runOf('round').status, 'running');
    assert.equal(service.getCard('round').columnId, 'design');
  });

  it('refuses any other move after a stage request and keeps the request', async () => {
    await answeredCard('refused');
    assert.equal(requestStage('refused', 'execute').ok, true);
    let refused = await moveByTurn('refused', 'backlog');
    assert.deepEqual([refused.ok, refused.reason], [false, 'stage_request_recorded']);
    assert.match(refused.detail, /would drop the request\. End the turn/);
    assert.match(refused.detail, /needs_human or WORKFLOW_RESULT: rejected/);
    await settleTurn('refused');
    assert.equal(service.getCard('refused').columnId, 'in-progress');
    assert.equal(service.getCard('refused').metadata.orchestratorBlock ?? null, null);
  });

  for (let [name, metadata] of Object.entries({
    open: {},
    recorded: { commitDecisionPending: null, commitDecision: { decision: 'no_commit', reason: 'a report', at: 1 } },
  })) {
    it(`asks again when a turn moves a card to an execute stage without a request while its commit decision is ${name}`, async () => {
      await answeredCard('unasked', metadata);
      assert.equal((await moveByTurn('unasked', 'design')).status, 'accepted');
      let held = service.getCard('unasked').metadata;
      let turns = () => service.getRunsForCard('unasked').length;
      let before = turns();
      await settleTurn('unasked');
      await wake();
      assert.equal(turns(), before + 1, 'the orchestrator is asked once more');
      assert.equal(runOf('unasked').routing.stage, 'orchestrate');

      await settleTurn('unasked');
      await wake();
      let card = service.getCard('unasked');
      assert.equal(turns(), before + 1, 'and not without end');
      assert.equal(card.metadata.orchestratorBlock.cause, 'undecided');
      assert.deepEqual(card.metadata.commitDecisionPending, held.commitDecisionPending);
      assert.deepEqual(card.metadata.commitDecision, held.commitDecision);
      assert.equal(sg.get('workflowChecks/unasked').checks.audit.status, 'passed', 'the audit approval stays');
      assert.equal(pool.calls.filter(call => call.stage === 'execute').length, 0);
    });
  }

  function restartService() {
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => clock++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: pool.proxy,
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
  }

  // Passes of the board loop, a minute apart. Every turn that runs ends without a stage request.
  async function ticks(count) {
    for (let tick = 0; tick < count; tick++) {
      clock += 60_000;
      let tasks = new Map(Object.values(sg.get('workflowRuns')).filter(run => run.status === 'running')
        .flatMap(run => run.taskIds.map(id => [id, {
          id,
          status: 'completed',
          completedAt: clock,
          events: [{ text: 'WORKFLOW_RESULT: completed' }],
        }])));
      await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, tasks, { drive: true });
      await wake();
    }
  }

  for (let [name, metadata, change, limit, cause] of [
    ['open', {}, null, 0, 'undecided'],
    ['open and the turn changed the card after its request', {}, { body: 'Changed scope.' }, 0, 'stage_request_outdated'],
    ['recorded but does not close the card', {
      commitDecisionPending: null,
      commitDecision: {
        decision: 'no_commit',
        reason: 'a report',
        at: 1,
      },
    }, null, 1, 'undecided'],
  ]) {
    it(`stops a card in the orchestrate column when its commit decision is ${name}`, async () => {
      await answeredCard('looping', metadata);
      service.updateWorkflowBoard({ patch: { mode: 'autonomous' }, actor: 'test', reason: 'test' });
      if (change) {
        assert.equal(requestStage('looping', 'execute').ok, true);
        sg.merge('workflowCards/looping', change, 'test');
      }
      let held = service.getCard('looping').metadata;
      let turns = () => service.getRunsForCard('looping').length;
      let before = turns();
      await ticks(30);
      restartService();
      await ticks(30);
      let card = service.getCard('looping');
      assert.ok(turns() - before <= limit, `${turns() - before} more turns`);
      assert.equal(card.columnId, 'ready');
      assert.equal(card.metadata.orchestratorBlock?.cause, cause);
      assert.equal(service.cardWaiting('looping').reason, 'guard', 'the stop is visible');
      assert.deepEqual(card.metadata.commitDecisionPending, held.commitDecisionPending);
      assert.deepEqual(card.metadata.commitDecision, held.commitDecision);
      assert.equal(sg.get('workflowChecks/looping').checks.audit.status, 'passed');

      service.replyToCard({ cardId: 'looping', message: 'Make a new round.' });
      await wake();
      assert.ok(turns() - before <= limit + 1);
      assert.equal(runOf('looping').status, 'running', 'an answer starts a turn');
      assert.equal(requestStage('looping', 'execute').ok, true);
      await settleTurn('looping');
      assert.equal(service.getCard('looping').columnId, 'in-progress');
    });
  }

  it('a passed audit refuses rework to execute with rework_authorized', async () => {
    addDesignStage();
    let refused = await reworkFromAudit('passed-audit', 'passed');
    assert.equal(refused.ok, false);
    assert.ok(refused.failures.some(failure => failure.gate === 'rework_authorized'), JSON.stringify(refused.failures));
  });

  it('an active blocker stops rework from a failed audit with no_active_blocker', async () => {
    addDesignStage();
    let refused = await reworkFromAudit('blocked-rework', 'failed', { blocker: true });
    assert.equal(refused.ok, false);
    assert.ok(refused.failures.some(failure => failure.gate === 'no_active_blocker'), JSON.stringify(refused.failures));
  });

  async function executedCardForReview(cardId, columnId = 'ready') {
    readyCard(cardId);
    await service.orchestrateWorkItem({ cardId, force: true });
    await finish(cardId, 'Implement it.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute');
    await service.drainWorkflowQueue(board.id, {});
    await finish(cardId, 'Implemented.\nWORKFLOW_RESULT: completed');
    let card = service.getCard(cardId);
    sg.merge(`workflowCards/${cardId}`, {
      columnId, metadata: { ...card.metadata, orchestratorTurn: { at: clock } },
    }, 'test');
    await service.orchestrateWorkItem({ cardId, force: true });
  }

  async function settleTurn(cardId) {
    let run = runOf(cardId);
    let tasks = new Map(run.taskIds.map(id => [id, {
      id, status: 'completed', completedAt: clock, events: [{ text: 'WORKFLOW_RESULT: completed' }],
    }]));
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, tasks);
  }

  it('returns executed work from publication to independent audit on an explicit request', async () => {
    await executedCardForReview('delivered', 'commit-publish');
    let request = requestStage('delivered', 'audit');
    assert.equal(request.ok, true, JSON.stringify(request));
    await settleTurn('delivered');
    let card = service.getCard('delivered');
    assert.equal(card.columnId, 'quality-audit');
    assert.equal(card.metadata.auditPlan.text, 'Review the finished change.');
    assert.equal(card.metadata.commitDecision, undefined);
  });

  it('audits an executed card that returned to the orchestrate stage', async () => {
    await executedCardForReview('returned');
    assert.equal(requestStage('returned', 'audit').ok, true);
    await settleTurn('returned');
    let card = service.getCard('returned');
    assert.equal(card.columnId, 'quality-audit');
    assert.equal(card.metadata.auditPlan.text, 'Review the finished change.');
  });

  // The turn recorded its request and ended while the owner paused the card; the session went to another card meanwhile.
  async function requestPausedBehindAnotherTurn(cardId) {
    readyCard(cardId);
    await service.orchestrateWorkItem({ cardId, force: true });
    assert.equal(requestStage(cardId, 'execute').ok, true);
    await service.controlWorkItem({ cardId, action: 'pause', reason: 'Paused in the tracker.' });
    readyCard(`${cardId}-next`);
    await service.orchestrateWorkItem({ cardId: `${cardId}-next`, force: true });
    assert.equal(runOf(`${cardId}-next`).status, 'running', 'a paused turn does not hold the session');
  }

  it('applies the request of a paused turn after the pause, although the session served another card meanwhile', async () => {
    await requestPausedBehindAnotherTurn('held');
    await settleTurn('held');
    clock += 31 * 60_000;
    await service.reconcileWorkflowRecovery({ boardId: board.id });
    assert.equal(service.getCard('held').columnId, 'ready', 'nothing moves while the card is paused');
    service.resumeWorkItem({ cardId: 'held', reason: 'Paused in the tracker.' });
    await settleTurn('held');
    let card = service.getCard('held');
    assert.equal(card.metadata.orchestratorBlock ?? null, null);
    assert.equal(card.columnId, 'in-progress');
    assert.equal(card.metadata.plan.text, 'Review the finished change.');
  });

  it('drops the request of a paused turn when the card changed during the pause', async () => {
    await requestPausedBehindAnotherTurn('changed');
    sg.merge('workflowCards/changed', { body: 'Changed scope.' }, 'test');
    service.resumeWorkItem({ cardId: 'changed', reason: 'Paused in the tracker.' });
    await settleTurn('changed');
    let card = service.getCard('changed');
    assert.equal(card.columnId, 'ready');
    assert.equal(card.metadata.orchestratorBlock.cause, 'stage_request_outdated');
  });

  it('records why a stage request could not be applied at the end of the turn', async () => {
    await executedCardForReview('paused');
    assert.equal(requestStage('paused', 'audit').ok, true);
    sg.merge(`workflowBoards/${board.id}`, { mode: 'paused' }, 'test');
    await settleTurn('paused');
    let card = service.getCard('paused');
    assert.equal(card.columnId, 'ready');
    assert.equal(card.metadata.orchestratorBlock.cause, 'stage_blocked');
    assert.match(card.metadata.orchestratorBlock.detail, /board_mode/);
  });

  it('keeps a recorded request when the turn then chooses roles or models, and uses the later choice', async () => {
    readyCard('chosen');
    await service.orchestrateWorkItem({ cardId: 'chosen', force: true });
    assert.equal(requestStage('chosen', 'execute').ok, true);
    let update = service.updateWorkItem({
      cardId: 'chosen',
      patch: { metadata: { roleChoice: {
        execute: { agent: 'ui-engineer', reason: 'It is interface work.' },
        audit: { agent: 'code-reviewer', reason: 'It needs a code review.' },
      } } },
    });
    assert.equal(update.ok, true, JSON.stringify(update));
    await settleTurn('chosen');
    let card = service.getCard('chosen');
    assert.equal(card.metadata.orchestratorBlock ?? null, null);
    assert.equal(card.columnId, 'in-progress');
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(pool.calls.at(-1).stage, 'execute');
    assert.equal(pool.calls.at(-1).agent_slug, 'ui-engineer');
  });

  for (let [part, change] of Object.entries({
    body: { body: 'Another scope.' },
    'acceptance criteria': { acceptanceCriteria: ['Another result.'] },
    blockers: { blockers: ['Wait for the other card.'] },
  })) {
    it(`drops a recorded request after a change of the ${part} and names the change`, async () => {
      readyCard('rescoped');
      await service.orchestrateWorkItem({ cardId: 'rescoped', force: true });
      assert.equal(requestStage('rescoped', 'execute').ok, true);
      sg.merge('workflowCards/rescoped', change, 'test');
      await settleTurn('rescoped');
      let card = service.getCard('rescoped');
      assert.equal(card.columnId, 'ready');
      assert.equal(card.metadata.orchestratorBlock.cause, 'stage_request_outdated');
      assert.equal(card.metadata.orchestratorBlock.detail,
        `The recorded execute request no longer applies. Changed after the request: ${part}.`);
    });
  }

  it('does not apply an intent after a failed turn even on unchanged input', async () => {
    readyCard('failed');
    await service.orchestrateWorkItem({ cardId: 'failed', force: true });
    let run = runOf('failed');
    let result = service.requestWorkflowStage({
      cardId: 'failed', runId: run.id, stage: 'execute', plan: 'Implement.',
    }, {
      principal: agentPrincipal({ slug: run.roleRouting.agent }), verifiedTaskId: run.taskIds[0],
    });
    assert.equal(result.ok, true);
    let tasks = new Map(run.taskIds.map(id => [id, {
      id, status: 'failed', completedAt: clock, events: [{ text: 'Failed.' }],
    }]));
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, tasks);
    assert.equal(service.getCard('failed').columnId, 'ready');
  });

  it('does not interpret a text directive without a tool intent', async () => {
    readyCard('absent');
    await service.orchestrateWorkItem({ cardId: 'absent', force: true });
    let run = runOf('absent');
    let tasks = new Map(run.taskIds.map(id => [id, {
      id, status: 'completed', completedAt: clock,
      events: [{ text: 'Plan.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute' }],
    }]));
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, tasks);
    assert.equal(service.getCard('absent').columnId, 'ready');
    assert.equal(service.getCard('absent').metadata.plan, undefined);
  });

  it('rejects its own task and an unregistered external task', async () => {
    readyCard('waiting');
    await service.orchestrateWorkItem({ cardId: 'waiting', force: true });
    let run = runOf('waiting');
    let answer = `WAIT_FOR: ${run.taskIds[0]}, external-task | external result\n`
      + 'WORKFLOW_RESULT: completed';
    await finish('waiting', answer);
    let inbox = sg.get(`orchestratorInboxes/${run.projectOrchestrator}`);
    assert.equal(inbox.waiting, null);
    let stop = service.getCard('waiting').metadata.orchestratorBlock;
    assert.match(stop.detail, /Self dependency refused.*external-task.*external result/);
  });

  it('ignores text directives and self waits on tool turns', async () => {
    readyCard('self');
    await service.orchestrateWorkItem({ cardId: 'self', force: true });
    let run = runOf('self');
    await finish('self', `WAIT_FOR: ${run.taskIds[0]} | own task\nWORKFLOW_RESULT: completed`);
    assert.equal(service.getCard('self').columnId, 'ready');
    assert.notDeepEqual(sg.get(`orchestratorInboxes/${run.projectOrchestrator}`)?.waiting?.waitingFor,
      [run.taskIds[0]]);
  });

  it('hands a planned card to the execute stage, where an executor role runs the plan in its own session', async () => {
    readyCard('task', { files: ['src/node/x.js'] });
    await service.orchestrateWorkItem({ cardId: 'task', force: true });
    let planningPrompt = pool.calls.at(-1).prompt;
    let initialRun = runOf('task');
    assert.equal(initialRun.stageProtocol, 'tool');
    assert.ok(planningPrompt.includes(`"cardId":"task","runId":"${initialRun.id}"`));
    assert.match(planningPrompt, /Omit boardId/);
    assert.match(planningPrompt, /workflow_board action=request_stage/);
    assert.match(planningPrompt, /"runId":"[^"]+"/);
    assert.doesNotMatch(planningPrompt, /NEXT_STAGE:/);
    let orchestratorChatId = pool.calls.at(-1).chat_id;

    await finish('task', 'Plan: change src/node/x.js and add a unit test.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute');
    let card = service.getCard('task');
    assert.equal(card.columnId, 'in-progress', 'the plan goes to the execute stage, not to audit');
    assert.match(card.metadata.plan.text, /change src\/node\/x\.js/);
    assert.doesNotMatch(card.metadata.plan.text, /WORKFLOW_RESULT/, 'the executor reads the plan without the turn result marker');
    assert.equal(card.recoveryFlags.includes('needs_audit'), false);
    assert.equal(card.lifecycle, 'queued', 'the execute run waits for admission like any run');

    await service.drainWorkflowQueue(board.id, {});
    let execute = pool.calls.at(-1);
    assert.equal(execute.stage, 'execute');
    assert.equal(execute.agent_slug, 'backend-engineer', 'an executor role from the execute stage pool');
    assert.notEqual(execute.chat_id, orchestratorChatId);
    assert.equal(sg.getChat(execute.chat_id).parentChatId, orchestratorChatId, 'the executor chat hangs under the project orchestrator');
    assert.match(execute.prompt, /Plan from the project orchestrator/);
    assert.equal(execute.session_id, undefined);
    assert.equal(runOf('task').projectOrchestrator, null);

    await finish('task', 'Done: changed src/node/x.js.\nWORKFLOW_RESULT: completed');
    assert.equal(service.getCard('task').columnId, 'in-progress', 'the finished work waits for the orchestrator to move it');
  });

  // R6-11 live: a rework turn after a failed audit cleared the escalation and sent the card straight back to audit.
  it('hands the plan of a rework turn that clears an open escalation to the execute stage, not back to audit', async () => {
    readyCard('rework', {
      metadata: {
        escalation: {
          kind: 'rework',
          detail: 'Quality audit reported FAIL for rework; returning to the orchestrator to re-route.',
          attemptCount: 1,
        },
      },
    });
    assert.ok(service.getCard('rework').metadata.escalation, 'the rework episode is open');
    await service.orchestrateWorkItem({ cardId: 'rework', force: true });

    await finish('rework', 'Plan: redo the missing step.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute');
    let card = service.getCard('rework');
    assert.equal(card.columnId, 'in-progress');
    assert.equal(card.metadata.escalation, undefined, 'the planned rework clears the episode');
    assert.match(card.metadata.plan.text, /redo the missing step/);
  });

  it('renders the current handoff arguments on a returned turn', async () => {
    readyCard('prompt-return', { columnId: 'in-progress', metadata: { orchestratorTurn: { at: 1 } } });
    await service.orchestrateWorkItem({ cardId: 'prompt-return', force: true });
    let returnedRun = runOf('prompt-return');
    let returnedPrompt = pool.calls.at(-1).prompt;
    assert.equal(returnedRun.stageProtocol, 'tool');
    assert.match(returnedPrompt, /Card position:.*in-progress/);
    assert.ok(returnedPrompt.includes(`"cardId":"prompt-return","runId":"${returnedRun.id}"`));
    assert.match(returnedPrompt, /Omit boardId/);
    assert.doesNotMatch(returnedPrompt, /Board calls take/);
  });

  it('returns a finished plan that names no stage to the orchestrator and starts no executor', async () => {
    readyCard('unnamed');
    await service.orchestrateWorkItem({ cardId: 'unnamed', force: true });
    await finish('unnamed', 'Plan: change src/node/x.js.\nWORKFLOW_RESULT: completed');
    await service.drainWorkflowQueue(board.id, {});

    assert.equal(pool.calls.filter(call => call.stage === 'execute').length, 0);
    assert.equal(service.cardWaiting('unnamed').owner, 'orchestrator');
  });

  it('hands a needs_follow_up turn to execute only when the orchestrator asks for it with NEXT_STAGE', async () => {
    readyCard('asked', { files: ['src/node/x.js'] });
    readyCard('unasked', { files: ['src/node/y.js'] });
    await service.orchestrateWorkItem({ cardId: 'asked', force: true });
    await finish('asked', 'Plan: change src/node/x.js.\nWORKFLOW_RESULT: needs_follow_up\nNEXT_STAGE: execute');
    assert.equal(service.getCard('asked').columnId, 'in-progress', 'the orchestrator asked for the execute stage');

    await service.orchestrateWorkItem({ cardId: 'unasked', force: true });
    await finish('unasked', 'Plan: change src/node/y.js, the owner must confirm the scope first.\nWORKFLOW_RESULT: needs_follow_up');
    let held = service.getCard('unasked');
    assert.equal(held.columnId, 'ready', 'without NEXT_STAGE the card stays where its orchestrate run left it');
    assert.equal(held.metadata.plan, undefined, 'no plan is handed to an executor');
    assert.equal(held.recoveryFlags.includes('needs_audit'), false);
    assert.equal(held.metadata.awaitingHuman, undefined);
    assert.equal(service.cardWaiting(held.id).reason, 'guard');
    assert.equal(service.cardWaiting(held.id).owner, 'orchestrator');

    await service.drainWorkflowQueue(board.id, {});
    assert.equal(pool.calls.filter(call => call.stage === 'execute' && call.prompt.includes('Card unasked')).length, 0,
      'no execute run starts for the held card');
    assert.equal(service.getCard('unasked').columnId, 'ready', 'the drain does not move the held card');
  });

  it('does not hand a card with a pending commit decision to execute when the orchestrator turn ends without finish', async () => {
    readyCard('committing');
    let card = service.getCard('committing');
    sg.commit([{
      op: 'set',
      path: `workflowCards/${card.id}`,
      value: {
        ...card,
        metadata: {
          ...card.metadata,
          commitDecisionPending: { runId: 'run-audit', at: 1, owner: 'orchestrator' },
        },
      },
    }], 'test:commit-wait');

    await service.orchestrateWorkItem({ cardId: 'committing', force: true });
    assert.equal(runOf('committing').routing.stage, 'orchestrate', 'the commit turn is an orchestrate turn');
    await finish('committing', 'Committed the reviewed diff; the finish decision is not recorded yet.\nWORKFLOW_RESULT: completed');

    assert.equal(service.getCard('committing').columnId, 'ready', 'the card stays where its commit decision is pending');
    assert.equal(service.getCard('committing').metadata.plan, undefined, 'no plan is handed to an executor');
    let drain = await service.drainWorkflowQueue(board.id, {});
    assert.equal(drain.admitted.some(item => item.cardId === 'committing'), false, 'the pending commit decision refuses admission');
    assert.equal(pool.calls.filter(call => call.stage === 'execute').length, 0, 'no extra execute run');
  });

  it('keeps a card the orchestrator routed back to audit during its turn, with no hand-off to execute', async () => {
    readyCard('routed', { files: ['src/node/x.js'] });
    await service.orchestrateWorkItem({ cardId: 'routed', force: true });
    let card = service.getCard('routed');
    sg.commit([{
      op: 'set',
      path: `workflowCards/${card.id}`,
      value: { ...card, columnId: 'quality-audit' },
    }], 'test:route-to-audit');

    await finish('routed', 'Plan: change src/node/x.js.\nWORKFLOW_RESULT: completed');
    assert.equal(service.getCard('routed').columnId, 'quality-audit', 'the route back to audit is not undone');
    assert.equal(service.getCard('routed').metadata.plan, undefined, 'no plan is handed to an executor');
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(pool.calls.filter(call => call.stage === 'execute').length, 0, 'no execute run starts');
  });

  function holdCommitAndPassAudit(cardId, { audit = true } = {}) {
    let card = service.getCard(cardId);
    sg.commit([{
      op: 'set',
      path: `workflowCards/${card.id}`,
      value: {
        ...card,
        metadata: {
          ...card.metadata,
          commitDecisionPending: { runId: 'run-audit', at: 1, owner: 'orchestrator' },
        },
      },
    }], 'test:commit-wait');
    if (audit) {
      sg.commit([{
        op: 'set',
        path: `workflowChecks/${card.id}`,
        value: {
          cardId: card.id,
          checks: {
            audit: {
              status: 'passed',
              at: 1,
            },
          },
        },
      }], 'test:audit-pass');
    }
  }

  it('admits the execute stage a commit-held card asks for with NEXT_STAGE', async () => {
    readyCard('replan');
    holdCommitAndPassAudit('replan', { audit: false });
    await service.orchestrateWorkItem({ cardId: 'replan', force: true });
    await finish('replan', 'Plan: change src/node/z.js after the owner confirmed the scope.\nWORKFLOW_RESULT: needs_follow_up\nNEXT_STAGE: execute');

    assert.equal(service.getCard('replan').columnId, 'in-progress', 'the orchestrator asked for the execute stage');
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(pool.calls.filter(call => call.stage === 'execute' && call.prompt.includes('Card replan')).length, 1,
      'the execute run starts once the commit hold is lifted by the hand-off');
  });

  it('marks a passed audit stale when the orchestrator hands the held card to execute', async () => {
    readyCard('reworked');
    holdCommitAndPassAudit('reworked');
    await service.orchestrateWorkItem({ cardId: 'reworked', force: true });
    await finish('reworked', 'Plan: change src/node/z.js.\nWORKFLOW_RESULT: needs_follow_up\nNEXT_STAGE: execute');

    let checks = sg.get('workflowChecks/reworked').checks;
    assert.equal(checks.audit.status, 'stale', 'the audit approved the diff before the rework was planned');
    assert.equal(service.getCard('reworked').metadata.commitDecisionPending, undefined);
  });

  it('keeps the commit hold and the audit approval when the orchestrator turn does not ask for execute', async () => {
    readyCard('kept');
    holdCommitAndPassAudit('kept');
    await service.orchestrateWorkItem({ cardId: 'kept', force: true });
    await finish('kept', 'The commit decision is still open.\nWORKFLOW_RESULT: needs_follow_up');

    let card = service.getCard('kept');
    assert.equal(card.metadata.commitDecisionPending?.runId, 'run-audit', 'the commit hold stays');
    assert.equal(sg.get('workflowChecks/kept').checks.audit.status, 'passed', 'the audit approval stays');
    assert.equal(card.metadata.plan, undefined, 'no plan is handed to an executor');
  });

  it('keeps a quoted example or qualified suggestion from dispatching work', async () => {
    for (let [id, answer] of [
      ['example', 'Example:\n~~~\nNEXT_STAGE: execute\n~~~'],
      ['open-fence', 'Example:\n~~~\nNEXT_STAGE: audit'],
      ['qualified', 'NEXT_STAGE: execute only after approval'],
      ['non-final', 'NEXT_STAGE: execute\nWORKFLOW_RESULT: completed'],
    ]) {
      readyCard(id);
      await service.orchestrateWorkItem({ cardId: id, force: true });
      await finish(id, answer);
      assert.equal(service.getCard(id).columnId, 'ready');
      assert.equal(service.cardWaiting(id).reason, 'guard');
    }
  });

  it('requires a stage decision even on a low complexity card', async () => {
    readyCard('small', { complexity: 'low', acceptanceCriteria: ['The flag is renamed'] });
    await service.orchestrateWorkItem({ cardId: 'small', force: true });
    assert.equal(pool.calls[0].stage, 'orchestrate');
    assert.equal(service.getCard('small').columnId, 'ready');
    await finish('small', 'No next stage.\nWORKFLOW_RESULT: completed');
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(service.getCard('small').columnId, 'ready');
    assert.equal(pool.calls.length, 1);
  });

  it('keeps the role, its preparation, the audit stage and the manual publish gate of a low complexity card', async () => {
    readyCard('gated', { complexity: 'low', acceptanceCriteria: ['The flag is renamed'] });
    await service.orchestrateWorkItem({ cardId: 'gated', force: true });
    await finish('gated', 'Rename the flag.\nNEXT_STAGE: execute');
    await service.drainWorkflowQueue(board.id, {});
    let execute = pool.calls.at(-1);
    assert.equal(execute.stage, 'execute');
    assert.ok(execute.agent_slug && execute.agent_slug !== 'orchestrator', 'an executor role from the execute stage pool');
    assert.ok(execute.run_context, 'the prepared run context goes with the run, as for a planned card');
    assert.ok(runOf('gated').preparation, 'the run preparation is recorded: role, Team Memory and mandatory skills');
    assert.equal(runOf('gated').preparation.role, execute.agent_slug);
    assert.equal(runOf('gated').preparation.stage, 'execute');

    await finish('gated', 'Renamed the flag.\nWORKFLOW_RESULT: completed');
    assert.equal(service.getCard('gated').columnId, 'in-progress', 'the board does not send it to audit by itself');
    await service.requestWorkflowTransition({ cardId: 'gated', toColumnId: 'quality-audit', reason: 'Ready for review.' });
    await service.orchestrateWorkItem({ cardId: 'gated', force: true });
    let audit = pool.calls.at(-1);
    assert.equal(audit.stage, 'audit');
    assert.notEqual(audit.agent_slug, execute.agent_slug, 'an independent reviewer');
    await finish('gated', 'Checked.\nWORKFLOW_RESULT: completed');
    let card = service.getCard('gated');
    assert.notEqual(card.columnId, 'done', 'the manual publish and close stages still wait for a person');
  });

  it('keeps a queued small task in place until the orchestrator names execute', async () => {
    readyCard('queued-small', { complexity: 'low' });
    service.enqueueWorkItem(board, service.getCard('queued-small'));
    await service.drainWorkflowQueue(board.id, {});
    assert.deepEqual(pool.calls.map(call => call.stage), ['orchestrate']);
    assert.equal(service.getCard('queued-small').columnId, 'ready');
    await finish('queued-small', 'Implement.\nNEXT_STAGE: execute');
    await service.drainWorkflowQueue(board.id, {});
    assert.deepEqual(pool.calls.map(call => call.stage), ['orchestrate', 'execute']);
    assert.equal(service.getCard('queued-small').columnId, 'in-progress');
  });

  it('keeps the session on a tier change or an escalation and records the turn model', async () => {
    readyCard('rework', { complexity: 'high' });
    await service.orchestrateWorkItem({ cardId: 'rework', force: true });
    let key = registry()[0].key;
    sg.updateChatSession(registry()[0].chatId, 'session-site');
    await finish('rework', 'needs more work\nWORKFLOW_RESULT: blocked\nESCALATION_KIND: rework\nESCALATION_DETAIL: retry');

    let card = service.getCard('rework');
    sg.commit([{
      op: 'set',
      path: `workflowCards/rework`,
      value: {
        ...card,
        columnId: 'ready',
        lifecycle: 'idle',
        metadata: {
          ...card.metadata,
          reworkCycles: 1,
        },
      },
    }], 'test');
    await service.orchestrateWorkItem({ cardId: 'rework', force: true });
    let turn = pool.calls.at(-1);
    assert.equal(turn.route.complexity, 'high');
    assert.equal(turn.route.tier, 'architecture', 'complexity high lifts orchestrate to the ceiling, where the rework escalation stops');
    assert.equal(turn.complexity, undefined, 'Agent Pool gets the resolved route, not the routing inputs');
    assert.equal(turn.session_id, 'session-site', 'an escalated turn resumes the same session on its own model');
    let record = service.projectOrchestrators().find(item => item.key === key);
    assert.equal(record.lastTurn.tier, 'architecture');
    assert.equal(record.lastTurn.resumedSession, 'session-site');
  });

  it('passes the stage skills of a column to the stage agent', async () => {
    service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { skills: ['agent-orchestration'] } }, actor: 'test', reason: 'test' });
    readyCard('skilled');
    await service.orchestrateWorkItem({ cardId: 'skilled', force: true });
    assert.deepEqual(pool.calls.at(-1).stage_skills, ['agent-orchestration']);
  });

  it('runs a non-orchestrator owner in the orchestrate column as execution, outside the project session', async () => {
    service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { agents: ['orchestrator', 'backend-engineer'] } }, actor: 'test', reason: 'test' });
    readyCard('direct', { assignedAgent: 'backend-engineer' });
    await service.orchestrateWorkItem({ cardId: 'direct', force: true });
    let call = pool.calls.at(-1);
    assert.equal(call.agent_slug, 'backend-engineer');
    assert.equal(call.stage, 'execute', 'an executor is never routed under the orchestrate-only guard');
    assert.equal(runOf('direct').projectOrchestrator, null);
    let [record] = registry();
    assert.equal(record.turns, 0, 'no orchestrator turn ran');
    assert.equal(sg.getChat(call.chat_id).parentChatId, record.chatId, 'the executor chat hangs under the project orchestrator, so its role runs');
  });
});

describe('project orchestrator registry', () => {
  let tmpDir;
  let sg;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-orchestrators-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('keys a project by id, else by path, and starts a new session only when the provider changes', () => {
    assert.equal(projectOrchestratorKey({ projectId: 'site', cwd: '/a' }), projectOrchestratorKey({ projectId: 'site', cwd: '/b' }));
    assert.notEqual(projectOrchestratorKey({ cwd: '/a' }), projectOrchestratorKey({ cwd: '/b' }));
    let registry = createProjectOrchestrators({ stateGraph: sg, now: () => 5 });
    let first = registry.ensure({ projectId: 'site', cwd: tmpDir, provider: 'claude' });
    assert.equal(first.created, true);
    registry.recordTurn(first.record.key, { cardId: 'c1', runId: 'r1', taskId: 't1', sessionId: null, routing: { provider: 'claude', model: 'claude-haiku-5-5', tier: 'routine' } });
    let again = registry.ensure({ projectId: 'site', cwd: tmpDir, provider: 'claude' });
    assert.equal(again.created, false);
    assert.equal(again.chatId, first.chatId);
    sg.updateChatSession(first.chatId, 'old-session');
    sg.appendChatMessage(first.chatId, { role: 'user', text: 'Keep this decision' });
    let moved = registry.ensure({ projectId: 'site', cwd: tmpDir, provider: 'codex' });
    assert.equal(moved.created, false);
    assert.equal(moved.chatId, first.chatId);
    assert.equal(sg.getChat(first.chatId).sessionId, null);
    assert.equal(moved.record.session.startIndex, 1);
    assert.deepEqual(moved.record.previousSessionIds, ['old-session']);
    assert.equal(moved.record.turns, 1, 'the project history counters carry over');
  });
});
