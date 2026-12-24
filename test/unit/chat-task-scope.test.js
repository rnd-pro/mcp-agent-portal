import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { handlePortalOrchestratorTool } from '../../src/node/proxy/portal-orchestrator-tools.js';
import { MAIN_CALLER, contextOf, createRightsHarness } from './fixtures/main-rights.js';

const PROJECT_RUN = Object.freeze({
  type: 'agent_run',
  name: 'orchestrator',
  taskId: 'turn-2',
  runId: 'run-2',
  main: false,
});

let harness;
let stopped;
let proxy;

beforeEach(() => {
  harness = createRightsHarness();
  stopped = [];
  proxy = {
    requestFromChild: async (_server, _method, params) => {
      stopped.push([params.name, params.arguments.task_id]);
      return { content: [{ type: 'text', text: 'ok' }] };
    },
    broadcastMonitor() {},
  };
  let task = (id, value) => ({ op: 'set', path: `tasks/${id}`, value: { status: 'running', ...value } });
  harness.sg.commit([
    { op: 'set', path: 'workflowCards/card-site', value: { id: 'card-site', projectId: 'site' } },
    { op: 'set', path: 'workflowRuns/run-worker', value: { id: 'run-worker', cardId: 'card-site', taskIds: ['by-card'], status: 'running' } },
    task('turn-1', { projectId: 'site' }),
    task('turn-2', { projectId: 'site' }),
    task('same-project', { projectId: 'site' }),
    task('by-card', {}),
    task('delegated', { delegatedBy: 'turn-2', projectId: 'other' }),
    task('consultation', { parentId: 'delegated' }),
    task('earlier-turn', { delegatedBy: 'turn-1' }),
    task('other-project', { projectId: 'other' }),
    task('under-other', { delegatedBy: 'other-project' }),
    task('main-turn', {}),
    task('no-project', {}),
    task('loop-a', { parentId: 'loop-b' }),
    task('loop-b', { parentId: 'loop-a' }),
  ], 'test');
});

afterEach(() => harness.close());

async function stop(args, caller = PROJECT_RUN, tool = 'cancel_chat_task') {
  let context = caller ? contextOf(caller) : undefined;
  return handlePortalOrchestratorTool(proxy, tool, args, 'mcp-http', { stateGraph: harness.sg, context });
}

function stopRows() {
  return Object.values(harness.sg.get('workflowTransitions') ?? {})
    .flatMap(event => event.sideEffects ?? [])
    .filter(row => row.action === 'task.stop')
    .map(row => [row.target, row.result, row.reason]);
}

describe('stopping a chat task as an agent run', () => {
  for (let taskId of ['same-project', 'by-card', 'delegated', 'consultation', 'earlier-turn', 'turn-2']) {
    it(`lets a project orchestrator stop "${taskId}"`, async () => {
      assert.notEqual((await stop({ taskId })).isError, true);
      assert.notEqual((await stop({ taskId }, PROJECT_RUN, 'finish_chat_task')).isError, true);
      assert.deepEqual(stopped, [['cancel_task', taskId], ['finish_task', taskId]]);
      assert.deepEqual(stopRows(), Array(2).fill([`task:${taskId}`, 'accepted', null]));
    });
  }

  for (let [taskId, reason] of [
    ['other-project', 'other_project'],
    ['under-other', 'other_project'],
    ['main-turn', 'unknown_project'],
    ['no-project', 'unknown_project'],
    ['loop-a', 'unknown_project'],
    ['missing', 'unknown_task'],
    ['__proto__', 'unknown_task'],
  ]) {
    it(`refuses "${taskId}" with one row and no stop`, async () => {
      for (let tool of ['cancel_chat_task', 'finish_chat_task']) assert.equal((await stop({ taskId }, PROJECT_RUN, tool)).isError, true);
      assert.deepEqual(stopped, []);
      assert.deepEqual(stopRows(), Array(2).fill([`task:${taskId}`, 'refused', reason]));
    });
  }

  it('judges the task, not a chat the run moved into its project', async () => {
    let chat = harness.sg.createChat({ name: 'Foreign', projectId: 'other' }, 'test');
    harness.sg.updateChatTask(chat.id, 'no-project');
    await handlePortalOrchestratorTool(proxy, 'update_chat', { chatId: chat.id, projectId: 'site' }, 'mcp-http', { stateGraph: harness.sg, context: contextOf(PROJECT_RUN) });
    assert.equal((await stop({ chatId: chat.id })).isError, true);
    let deleted = await handlePortalOrchestratorTool(proxy, 'delete_chat', { chatId: chat.id, cancel_task: true }, 'mcp-http', { stateGraph: harness.sg, context: contextOf(PROJECT_RUN) });
    assert.equal(deleted.isError, true);
    assert.ok(harness.sg.getChat(chat.id));
    assert.deepEqual(stopped, []);
  });

  it('refuses a run without a project on a task it did not delegate', async () => {
    let caller = { ...PROJECT_RUN, taskId: 'no-project' };
    assert.equal((await stop({ taskId: 'same-project' }, caller)).isError, true);
    assert.equal((await stop({ taskId: 'main-turn' }, caller)).isError, true);
  });

  it('lets MAIN stop every task', async () => {
    for (let taskId of ['other-project', 'no-project', 'missing']) assert.notEqual((await stop({ taskId }, MAIN_CALLER)).isError, true);
    assert.equal(stopped.length, 3);
  });

  it('records a stop that fails', async () => {
    proxy.requestFromChild = async () => ({ isError: true, content: [{ type: 'text', text: 'gone' }] });
    assert.equal((await stop({ taskId: 'same-project' })).isError, true);
    assert.deepEqual(stopRows(), [['task:same-project', 'failed', 'tool_error']]);
  });

  it('keeps the owner page, a local tool, an unidentified caller and a call without context as they were', async () => {
    let noRun = { taskId: null, runId: null, main: false };
    let callers = [
      { ...noRun, type: 'owner_page', name: 'owner' },
      { ...noRun, type: 'local_tool', name: 'cli' },
      { ...noRun, type: 'unidentified', name: 'unidentified' },
      null,
    ];
    for (let caller of callers) assert.notEqual((await stop({ taskId: 'other-project' }, caller)).isError, true);
    assert.equal(stopped.length, 4);
    assert.deepEqual(stopRows(), []);
  });
});
