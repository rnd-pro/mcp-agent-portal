import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { handlePortalOrchestratorTool } from '../../src/node/proxy/portal-orchestrator-tools.js';
import { resumeChatTool } from '../../src/node/proxy/mcp-multiplexer.js';
import { touchesLimitState } from '../../src/node/server/state-write-guard.js';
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
  for (let taskId of ['same-project', 'delegated', 'consultation', 'earlier-turn', 'turn-2']) {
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
    ['by-card', 'unknown_project'],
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

describe('stopping a delegate in a later turn of the chat', () => {
  let chat;
  let starts;

  let turn = taskId => contextOf({ ...PROJECT_RUN, taskId, runId: null });

  function startTurn(taskId, chatId, value = {}) {
    harness.sg.commit([{ op: 'set', path: `tasks/${taskId}`, value: { status: 'running', chatId, ...value } }], 'agent-pool:created');
    harness.sg.updateChatTask(chatId, taskId);
    return turn(taskId);
  }

  function newChat(name, projectId = null) {
    return harness.sg.createChat({ name, projectId }, 'test').id;
  }

  async function delegate(context, chatId) {
    let answer = JSON.parse((await resumeChatTool({ ...proxy, stateGraph: harness.sg, projectRoot: harness.dir }, { chatId, prompt: 'Work', provider: 'codex' }, context)).content[0].text);
    assert.equal(answer.ok, true, answer.error);
    harness.sg.merge(`tasks/${answer.taskId}`, { status: 'running', chatId }, 'agent-pool:created');
    return answer.taskId;
  }

  async function stopsAs(context, taskId) {
    let answer = await handlePortalOrchestratorTool(proxy, 'cancel_chat_task', { taskId }, 'mcp-http', { stateGraph: harness.sg, context });
    return answer.isError !== true;
  }

  beforeEach(() => {
    starts = 0;
    proxy.requestFromChild = async (_server, _method, { name }) => {
      if (name !== 'delegate_task') return { content: [{ type: 'text', text: '{}' }] };
      starts += 1;
      let taskId = `0000000${starts}-0000-4000-8000-000000000000`;
      return { content: [{ type: 'text', text: `Started task ${taskId}` }], structuredContent: { taskId } };
    };
    chat = newChat('Owner chat');
  });

  it('works without a card and after the delegating task is purged', async () => {
    let child = await delegate(startTurn('first', chat), newChat('Child'));
    harness.sg.del('tasks/first', 'task-ttl');
    assert.equal(await stopsAs(startTurn('later', chat), child), true);
  });

  it('reaches a delegate of the delegate', async () => {
    let childChat = newChat('Child');
    let child = await delegate(startTurn('first', chat), childChat);
    let grandchild = await delegate(turn(child), newChat('Grandchild'));
    harness.sg.del('tasks/first', 'task-ttl');
    harness.sg.del(`tasks/${child}`, 'task-ttl');
    assert.equal(await stopsAs(startTurn('later', chat), grandchild), true);
  });

  it('refuses a turn of another chat, also one linked to this chat by the run itself', async () => {
    let child = await delegate(startTurn('first', chat), newChat('Child'));
    let foreign = startTurn('foreign', newChat('Foreign'));
    assert.equal(await stopsAs(foreign, child), false);
    let linked = await handlePortalOrchestratorTool(proxy, 'update_chat', { chatId: chat, pendingTaskId: 'foreign' }, 'mcp-http', { stateGraph: harness.sg, context: foreign });
    assert.equal(linked.isError, true);
    assert.equal(harness.sg.getChat(chat).pendingTaskId, 'first');
    let unlinked = await handlePortalOrchestratorTool(proxy, 'update_chat', { chatId: chat, pendingTaskId: '' }, 'mcp-http', { stateGraph: harness.sg, context: foreign });
    assert.equal(unlinked.isError, true);
    assert.equal(await stopsAs(foreign, child), false);
  });

  it('refuses a run that another chat started in this one', async () => {
    let child = await delegate(startTurn('first', chat), newChat('Child'));
    let intruder = await delegate(startTurn('foreign', newChat('Foreign')), chat);
    assert.equal(await stopsAs(turn(intruder), child), false);
  });

  it('gives a delegated run no project of the chat it was put into', async () => {
    let child = await delegate(startTurn('first', chat), newChat('Child', 'site'));
    assert.equal(harness.sg.get(`tasks/${child}`).delegation.projectId, 'site');
    assert.equal(await stopsAs(turn(child), 'same-project'), false);
    let own = await delegate(contextOf(PROJECT_RUN), newChat('Other child', 'other'));
    assert.equal(harness.sg.get(`tasks/${own}`).delegation.projectId, 'site');
    assert.equal(await stopsAs(turn(own), 'same-project'), true);
    assert.equal(await stopsAs(turn(own), 'other-project'), false);
  });

  it('lets a project orchestrator in an owner chat of its project stop the tasks of that project', async () => {
    let scoped = projectId => ({ ...startTurn(`owner-${projectId}`, newChat('Own project', projectId)), verifiedScope: { schema: 'task-scope/v1', fingerprint: 'f', projectId } });
    assert.equal(await stopsAs(scoped('site'), 'same-project'), true);
    assert.equal(await stopsAs(scoped('site'), 'other-project'), false);
  });

  it('names the missing board turn in the refusal of a turn in the chat of MAIN', async () => {
    harness.sg.commit([{ op: 'set', path: 'orchestrationMain', value: { chatId: chat } }], 'test');
    let refusalOf = async context => (await handlePortalOrchestratorTool(proxy, 'cancel_chat_task', { taskId: 'other-project' }, 'mcp-http', { stateGraph: harness.sg, context }));
    let inMainChat = await refusalOf(startTurn('main-chat-turn', chat));
    assert.equal(inMainChat.isError, true);
    assert.match(inMainChat.content[0].text, /no live turn of MAIN on the board/);
    assert.doesNotMatch((await refusalOf(startTurn('other-turn', newChat('Other')))).content[0].text, /no live turn of MAIN/);
  });

  it('keeps the delegation record out of reach of agents', () => {
    for (let path of ['tasks', 'tasks/x', 'tasks/x/delegation', 'tasks/x/delegation/chatIds', 'tasks/x/chatId']) assert.equal(touchesLimitState([{ op: 'merge', path, value: {} }]), true);
  });
});
