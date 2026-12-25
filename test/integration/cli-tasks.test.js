/**
 * Integration test: the task commands of the command line against a Portal with stored tasks. The answers come from the
 * real tools and the real stop guard; only the agent runtime behind them is replaced.
 */
import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';

import { TaskSecretStore, _resetTaskSecretStore } from '../../packages/agent-pool-mcp/src/runner/task-secret-store.js';
import { CLI_PATH } from './support/backend-process.js';
import { startIsolatedWebServer } from './support/web-server.js';

const LONG_ANSWER = `${'A line of a long example answer.\n'.repeat(300)}The last line.`;
const REFUSAL = /You may stop only tasks of your own project and tasks you delegated/;

/** @type {Awaited<ReturnType<typeof startIsolatedWebServer>>} */
let portal;
let graph;
let agentSecret;
/** Calls that reached the agent runtime. */
let runtimeCalls = [];

function runtimeAnswer(name) {
  if (name === 'list_tasks') return { content: [{ type: 'text', text: JSON.stringify({ tasks: [] }) }] };
  if (name === 'get_task_result') return { isError: true, content: [{ type: 'text', text: 'Task not found' }] };
  return { content: [{ type: 'text', text: 'example stop' }] };
}

/** @param {string[]} args @param {Record<string, string>} [env] */
function cli(args, env = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI_PATH, ...args], {
      env: {
        ...process.env,
        PORTAL_MCP_URL: `${portal.base}/mcp`,
        ...env,
      },
      timeout: 30_000,
    }, (error, stdout, stderr) => resolve({
      code: error ? error.code ?? error.signal : 0,
      stdout,
      stderr,
    }));
  });
}

let stopCalls = () => runtimeCalls.filter(call => /^(cancel|finish)_task$/.test(call.name));

/** Store a task with its chat and the answer of the agent. */
function storeTask(id, status, text = `answer of ${id}`) {
  let chatId = graph.createChat({ name: id, projectId: 'example' }).id;
  graph.replaceChatMessages(chatId, [
    { role: 'user', text: 'question' },
    { role: 'agent', taskId: id, text },
  ]);
  graph.commit([
    { op: 'set', path: `tasks/${id}`, value: { status, chatId, projectId: 'example', startedAt: Date.now() } },
  ], 'test');
}

before(async () => {
  portal = await startIsolatedWebServer();
  portal.proxyManager.requestFromChild = async (server, method, params) => {
    assert.equal(server, 'agent-pool');
    runtimeCalls.push(params);
    return runtimeAnswer(params.name);
  };
  let { getStateGraph } = await import('../../src/node/state-graph.js');
  graph = getStateGraph();
  _resetTaskSecretStore();
  agentSecret = new TaskSecretStore().mint({ taskId: 'task-agent', serverAssignedSlug: 'backend-engineer' }).secret;
  graph.commit([
    { op: 'set', path: 'tasks/task-agent', value: { status: 'running', projectId: 'example' } },
    { op: 'set', path: 'tasks/task-foreign', value: { status: 'running', projectId: 'another' } },
    { op: 'set', path: 'tasks/task-own', value: { status: 'running', projectId: 'example', delegatedBy: 'task-agent' } },
  ], 'test');
});

afterEach(() => {
  runtimeCalls = [];
});

after(async () => {
  _resetTaskSecretStore();
  await portal?.stop();
});

describe('task', () => {
  it('prints the status and the answer, and succeeds only for a task that succeeded', async () => {
    for (let status of ['done', 'error', 'cancelled', 'running']) {
      storeTask(`task-${status}`, status);
      // Reading a result must not change how the task ended.
      for (let read of ['first', 'second']) {
        let { code, stdout, stderr } = await cli(['task', `task-${status}`]);
        assert.ok(stdout.startsWith(`[Task task-${status}: ${status}]\nanswer of task-${status}`), `${read}: ${stdout}${stderr}`);
        assert.equal(code, status === 'done' ? 0 : 1, `${read}: ${status}`);
      }
    }
  });

  it('exits with 1 for a task the Portal does not know', async () => {
    let { code, stdout } = await cli(['task', 'task-unknown']);
    assert.equal(code, 1);
    assert.match(stdout, /\[Task task-unknown: not found\]/);
  });

  it('prints all of an answer the tool cuts', async () => {
    storeTask('task-long', 'done', LONG_ANSWER);
    let { code, stdout } = await cli(['task', 'task-long']);
    assert.equal(code, 0);
    assert.equal(stdout, `[Task task-long: done]\n${LONG_ANSWER}\n`);
  });
});

describe('a stop an agent asks for through the command line', () => {
  let asAgent = (...args) => cli(args, { AGENT_PORTAL_TASK_SECRET: agentSecret });

  it('is refused for a task of another project, with exit code 1', async () => {
    for (let command of ['cancel', 'finish']) {
      let { code, stdout, stderr } = await asAgent(command, 'task-foreign');
      assert.equal(code, 1, command);
      assert.match(stdout, REFUSAL);
      assert.ok(!`${stdout}${stderr}`.includes(agentSecret));
    }
    assert.deepEqual(stopCalls(), []);
  });

  it('is done for a task it delegated', async () => {
    for (let command of ['cancel', 'finish']) {
      let { code, stdout, stderr } = await asAgent(command, 'task-own');
      assert.equal(code, 0, `${stdout}${stderr}`);
    }
    assert.deepEqual(stopCalls().map(call => [call.name, call.arguments.task_id]), [
      ['cancel_task', 'task-own'],
      ['finish_task', 'task-own'],
    ]);
  });
});
