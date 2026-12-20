import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { prepareDelegateTaskCall } from '../../src/node/proxy/chat-delegate-routing.js';
import { resolveExecutionRoute } from '../../packages/agent-pool-mcp/src/runner/execution-route.js';

const HAIKU = 'claude-haiku-5-5';
const SONNET = 'claude-sonnet-5-5';
const OPUS = 'claude-opus-5-5';

// The production settings file must never be touched: every test reads and writes a temporary one.
let tmpHome;
let previousEnv = {};

before(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-policy-next-run-'));
  for (let key of ['HOME', 'PORTAL_CONFIG_PATH', 'AGENT_PORTAL_CONFIG_DIR', 'AGENT_POOL_MODEL_ROUTING', 'AGENT_POOL_PROVIDERS']) previousEnv[key] = process.env[key];
  process.env.HOME = tmpHome;
  process.env.PORTAL_CONFIG_PATH = path.join(tmpHome, '.agent-portal', 'agent-portal.json');
  process.env.AGENT_PORTAL_CONFIG_DIR = path.join(tmpHome, '.agent-portal');
  delete process.env.AGENT_POOL_MODEL_ROUTING;
  delete process.env.AGENT_POOL_PROVIDERS;
  fs.mkdirSync(path.join(tmpHome, '.agent-portal'), { recursive: true });
});

after(() => {
  for (let [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  // Importing the settings routes pre-warms CLI model discovery, which may still write into the temporary home.
  fs.rmSync(tmpHome, {
    recursive: true,
    force: true,
    maxRetries: 5,
  });
});

describe('a resource editor change applies to the next eligible run without code changes', () => {
  let tmpDir;
  let sg;
  let clock;
  let idSeq;
  let calls;
  let service;
  let routes;

  // An Agent Pool stub that applies the real launch check to the route the Portal sends.
  function proxy() {
    return {
      requestFromChild: async (server, _method, payload) => {
        if (server !== 'agent-pool') return { content: [{ type: 'text', text: JSON.stringify({ ok: true, files: [] }) }] };
        if (payload?.name !== 'delegate_task') return { content: [{ type: 'text', text: 'ok' }] };
        let args = payload.arguments;
        calls.push(args);
        let checked = resolveExecutionRoute({ route: args.route, approvalMode: args.approval_mode ?? 'yolo' });
        if (!checked.ok) {
          return {
            content: [{ type: 'text', text: checked.refusal.message }],
            isError: true,
            structuredContent: { routing: { refused: true, ...checked.refusal } },
          };
        }
        let taskId = `${String(calls.length).padStart(8, '0')}-0000-4000-8000-000000000000`;
        return {
          content: [{ type: 'text', text: `Started task ${taskId}` }],
          structuredContent: { taskId, routing: checked.routing },
        };
      },
      chatWsServer: { taskChatMap: new Map() },
    };
  }

  async function call(route, body) {
    let req = Readable.from([JSON.stringify(body)]);
    let status;
    let payload;
    await routes[route](req, {
      writeHead(code) { status = code; },
      end(text) { payload = JSON.parse(text); },
    });
    return { status, payload };
  }

  beforeEach(async () => {
    fs.writeFileSync(process.env.PORTAL_CONFIG_PATH, JSON.stringify({ agentPortal: {} }));
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-policy-board-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    clock = 1_000;
    idSeq = 0;
    calls = [];
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => clock++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: proxy(),
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
    service.ensureBoard();
    service.updateWorkflowBoard({ patch: { automation: { globalParallelLimit: 99 } }, actor: 'test', reason: 'test' });
    let { createSettingsRoutes } = await import('../../src/node/server/routes/settings-routes.js');
    routes = createSettingsRoutes({ getProviderAuthStatus: () => ({ providers: {} }) });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // A project orchestrator session runs one turn at a time: finish the turn before the next card starts.
  async function finish(cardId) {
    let run = Object.values(sg.get('workflowRuns') || {}).filter(item => item.cardId === cardId).at(-1);
    let runtimeTasks = new Map(run.taskIds.map(taskId => [taskId, {
      id: taskId,
      status: 'completed',
      completedAt: clock,
      events: [{ text: 'Plan ready.\nWORKFLOW_RESULT: completed' }],
    }]));
    await service.reconcileWorkflowRuntimeTasks({ boardId: service.ensureBoard().id }, runtimeTasks);
  }

  function readyCard(id) {
    return service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Work item.',
      columnId: 'ready',
      projectId: 'shop',
      domain: 'backend',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
      actor: 'test',
    }).card;
  }

  it('routes the next orchestrate run of the project to the newly assigned model and refuses a forbidden one', async () => {
    readyCard('first');
    await service.orchestrateWorkItem({ cardId: 'first', force: true });
    assert.equal(calls.at(-1).route.model, SONNET);
    assert.equal(calls.at(-1).route.sources.model, 'global');
    await finish('first');

    let get = {
      status: null,
      payload: null,
    };
    await routes['GET /api/settings/resource-policy']({}, {
      writeHead(code) { get.status = code; },
      end(text) { get.payload = JSON.parse(text); },
    });
    assert.equal(get.status, 200);
    let saved = await call('POST /api/settings/resource-policy', {
      providers: get.payload.document.providers,
      modelRouting: {
        projects: {
          shop: {
            stages: {
              orchestrate: 'routine',
            },
          },
        },
      },
      baseRevision: get.payload.revision,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.payload));

    readyCard('second');
    await service.orchestrateWorkItem({ cardId: 'second', force: true });
    let next = calls.at(-1);
    assert.equal(next.route.model, HAIKU, 'the next run uses the new assignment');
    assert.equal(next.route.sources.tier, 'project');
    let run = Object.values(sg.get('workflowRuns')).find(item => item.cardId === 'second');
    assert.equal(run.routing.model, HAIKU);
    assert.equal(run.routing.sources.tier, 'project', 'the run records the layer of its model');

    let pinned = await call('POST /api/settings/resource-policy', {
      providers: null,
      modelRouting: {
        overrides: {
          stages: {
            orchestrate: OPUS,
          },
        },
      },
      baseRevision: saved.payload.revision,
    });
    assert.equal(pinned.status, 200);
    await finish('second');
    readyCard('third');
    await service.orchestrateWorkItem({ cardId: 'third', force: true });
    assert.equal(calls.at(-1).route.model, OPUS);
    let thirdRuns = Object.values(sg.get('workflowRuns') || {}).filter(item => item.cardId === 'third');
    assert.match(JSON.stringify(thirdRuns), /tier_guard/, 'a forbidden assignment is refused at launch and recorded on the run');
  });

  it('carries a card\'s consultation setting into the task scope of its run', async () => {
    service.createOrUpdateCard({
      id: 'consulting',
      title: 'Card consulting',
      body: 'Work item.',
      columnId: 'ready',
      projectId: 'shop',
      domain: 'backend',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
      metadata: {
        consultation: {
          mode: 'investigative',
          modes: [
            'advisory',
            'investigative',
          ],
          resources: [
            'projectFiles',
            'git',
          ],
        },
      },
      actor: 'test',
    });
    await service.orchestrateWorkItem({ cardId: 'consulting', force: true });
    assert.deepEqual(calls.at(-1).access_scope.consultation, {
      mode: 'investigative',
      modes: [
        'advisory',
        'investigative',
      ],
      resources: [
        'projectFiles',
        'git',
      ],
    });
    assert.equal(calls.at(-1).work_item, undefined, 'the work item stays in the preparation');
    await finish('consulting');

    readyCard('plain');
    await service.orchestrateWorkItem({ cardId: 'plain', force: true });
    assert.equal(calls.at(-1).access_scope.consultation, null, 'a card without the setting adds no task layer');
  });

  it('attaches the resolved route to a chat delegate and refuses a resume the policy no longer allows', async () => {
    let chat = sg.createChat({ name: 'chat', adapter: 'pool', agent: 'orchestrator', projectId: 'shop' }, 'test');
    let prepared = await prepareDelegateTaskCall(null, 'delegate_task', { prompt: 'p', chat_id: chat.id, cwd: tmpDir, complexity: 'low' }, { stateGraph: sg, teamMemory: null, workspace: null });
    assert.equal(prepared.args.route.model, HAIKU);
    assert.equal(prepared.args.route.projectId, 'shop');
    assert.equal(prepared.args.complexity, undefined);
    fs.writeFileSync(process.env.PORTAL_CONFIG_PATH, JSON.stringify({ agentPortal: { modelRouting: { toolCeilings: { default: 'plan' } } } }));
    let resumed = await prepareDelegateTaskCall(null, 'delegate_task', { prompt: 'p', chat_id: chat.id, cwd: tmpDir, session_id: 's-1', approval_mode: 'yolo' }, { stateGraph: sg, teamMemory: null, workspace: null });
    let checked = resolveExecutionRoute({ route: resumed.args.route, approvalMode: resumed.args.approval_mode });
    assert.equal(checked.ok, false);
    assert.equal(checked.refusal.reason, 'tool_ceiling');
  });
});
