// A workflow board on a temporary state with an Agent Pool stub, for the orchestration tests. The stub
// starts a task for every delegation and answers with the route the Portal resolved; a route the Portal
// refused is refused, as Agent Pool's launch check does.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import '../support/direct-git.js';
import '../support/skip-disk-barrier.js';
import { recoveryFinal } from '../../../src/node/orchestration/run-recovery.js';
import { StateGraph } from '../../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../../src/node/workflow-board-service.js';
import { agentPrincipal, daemonPrincipal, humanPrincipal } from '../../../src/node/server/principal.js';
import { TRACKER_ROW } from '../../../src/node/google-workspace/linked-files.js';
import { nextStageRequest } from '../../../src/node/workflow-run-markers.js';

/**
 * @param {object} [options]
 * @param {number} [options.firstTask] number of the last task an earlier process started (a restart)
 */
export function makePool({ firstTask = 0 } = {}) {
  let pool = {
    calls: [],
    proxy: {
      portalMcpUrl: 'http://127.0.0.1:1234/mcp',
      requestFromChild: async (server, _method, payload) => {
        if (server !== 'agent-pool') return { content: [{ type: 'text', text: JSON.stringify({ ok: true, files: [] }) }] };
        if (['finish_task', 'cancel_task'].includes(payload?.name)) {
          return {
            content: [{ type: 'text', text: 'stopped' }],
            structuredContent: { stop: { ended: true, reason: null, processes: [] } },
          };
        }
        if (payload?.name !== 'delegate_task') return { content: [{ type: 'text', text: 'ok' }] };
        let args = payload.arguments;
        if (args.route?.refused) {
          return {
            content: [{ type: 'text', text: args.route.message }],
            isError: true,
            structuredContent: { routing: { refused: true, kind: 'routing', reason: args.route.reason, message: args.route.message, stage: args.route.stage } },
          };
        }
        pool.calls.push(args);
        let taskId = `${String(firstTask + pool.calls.length).padStart(8, '0')}-0000-4000-8000-${String(process.pid).padStart(12, '0')}`;
        return {
          content: [{ type: 'text', text: `Started task ${taskId}` }],
          structuredContent: { taskId, routing: { ...args.route } },
        };
      },
      chatWsServer: { taskChatMap: new Map() },
    },
  };
  return pool;
}

/**
 * @param {object} [options]
 * @param {string} [options.dir] state directory (a new temporary one by default)
 * @param {boolean} [options.drive] dispatch stage transitions during reconciliation
 * @param {object} [options.gitMergeOptions] simulated provider and permissions for PR delivery
 * @param {string} [options.ledgerDir] local Agent Pool results to read after restart
 * @param {boolean} [options.load] load the state found in `dir`
 * @param {() => number} [options.now]
 * @param {() => object|null} [options.runtimeActivation] the runtime activation the owner controls use
 * @param {(stopped: object[], boardId: string) => void} [options.onLivenessAlert]
 */
export function createBoardHarness(options = {}) {
  let dir = options.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'orchestration-board-'));
  let sg = new StateGraph({
    snapshotPath: path.join(dir, 'state.json'),
    walPath: path.join(dir, 'state.wal'),
    chatsDir: path.join(dir, 'chats'),
  });
  if (options.load) sg.load();
  // A restarted process's clock goes on from the time of the state it loads.
  let latest = Math.max(0, ...Object.values(sg.get('workflowTransitions') ?? {}).map(event => event.createdAt ?? 0));
  let clock = { value: Math.max(1_000, latest + 1_000) };
  // A restarted process goes on numbering ids and tasks after the state it loads, as fresh ids would.
  let runs = Object.values(sg.get('workflowRuns') ?? {});
  let idSeq = options.load ? Math.max(0, ...Object.keys(sg.get('workflowTransitions') ?? {}).concat(runs.map(run => run.id))
    .map(id => Number(id.split('-').at(-1)) || 0)) : 0;
  let pool = makePool({
    firstTask: Math.max(0, ...runs.flatMap(run => run.taskIds).map(taskId => Number(taskId.split('-')[0]) || 0)),
  });
  let service = createWorkflowBoardService({
    stateGraph: sg,
    now: options.now ?? (() => clock.value++),
    makeId: prefix => `${prefix}-${process.pid}-${++idSeq}`,
    projectRoot: dir,
    ledgerDir: options.ledgerDir,
    gitMergeOptions: options.gitMergeOptions,
    proxyManager: pool.proxy,
    defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    runtimeActivation: options.runtimeActivation,
    onLivenessAlert: options.onLivenessAlert,
  });
  let board = service.ensureBoard();
  service.updateWorkflowBoard({ patch: { automation: { globalParallelLimit: 99 } }, actor: 'test', reason: 'test' });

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

  function trackedCard(id, tracker, columnId = 'ready') {
    let result = service.createOrUpdateCard({
      id, title: `Card ${id}`, columnId, projectId: 'site', owner: 'orchestrator',
      acceptanceCriteria: ['Done'], metadata: { tracker },
    }, daemonPrincipal(), { textSource: TRACKER_ROW });
    if (!result.ok) throw new Error(`Could not seed tracker card ${id}`);
    return result.card;
  }

  function runOf(cardId) {
    return Object.values(sg.get('workflowRuns') || {}).filter(run => run.cardId === cardId).at(-1) ?? null;
  }

  function requestFixtureStage(run, text, status = 'completed') {
    let stage = nextStageRequest(text);
    if (!stage || run.stageProtocol !== 'tool' || status !== 'completed') return;
    let plan = text.replace(/\n?NEXT_STAGE: (execute|audit)\s*$/i, '')
      .replace(/^WORKFLOW_RESULT:.*$/gm, '').trim();
    let result = service.requestWorkflowStage({ cardId: run.cardId, runId: run.id, stage, plan }, {
      principal: agentPrincipal({ slug: run.roleRouting.agent }),
      verifiedTaskId: run.taskIds[0],
    });
    if (!result.ok) throw new Error('Fixture stage request refused: ' + result.reason);
  }

  async function finish(cardId, text, status = 'completed', otherTasks = []) {
    let run = runOf(cardId);
    requestFixtureStage(run, text, status);
    let runtimeTasks = new Map([
      ...otherTasks,
      ...run.taskIds.map(taskId => [taskId, {
        id: taskId,
        status,
        completedAt: clock.value,
        ...(status === 'completed' ? recoveryFinal({ response: text }) : {}),
        events: [{ text }],
      }]),
    ]);
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, runtimeTasks, { drive: options.drive });
  }

  // The paused run of a card reaches its safe checkpoint.
  async function suspend(cardId) {
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, new Map(runOf(cardId).taskIds.map(id => [id, {
      id,
      status: 'completed',
      suspended: {
        reachedAt: clock.value,
      },
    }])));
  }

  async function close() {
    await sg.flushChatWrites();
    while (sg._walFlushing) await new Promise(resolve => setImmediate(resolve));
    sg.flush();
  }

  function remove() {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  return {
    dir,
    sg,
    clock,
    pool,
    service,
    board,
    readyCard,
    trackedCard,
    runOf,
    finish,
    suspend,
    requestFixtureStage,
    close,
    remove,
  };
}
