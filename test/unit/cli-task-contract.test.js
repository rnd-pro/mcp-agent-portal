import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

import { readTask, taskList } from '../../src/node/ops/cli-tasks.js';

const CLI = fileURLToPath(new URL('../../bin/mcp-agent-portal.js', import.meta.url));
const TASK = 'example-task';

let root;
let portals = {};

function toolAnswer(value, isError = false) {
  return {
    content: [
      {
        type: 'text',
        text: typeof value === 'string' ? value : JSON.stringify(value),
      },
    ],
    ...(isError ? { isError } : {}),
  };
}

/** The answer of get_chat_task_result for a task with this status. */
function taskAnswer(status, message = {}) {
  return toolAnswer({
    ok: true,
    finalAgentMessage: {
      text: 'example answer',
      chatId: 'example-chat',
      taskId: TASK,
      messageIndex: 1,
      truncated: false,
      limits: { text: 14 },
      ...message,
    },
    developmentMap: { requestedTask: { status } },
  });
}

/** A Portal that records the tool calls of the command line and gives the answers a test sets. */
async function startStubPortal(name) {
  let project = path.join(root, name);
  fs.mkdirSync(project);
  let portal = {
    project: fs.realpathSync(project),
    calls: [],
    answers: {},
    chatEvents: [],
    async stop() {
      for (let socket of sockets.clients) socket.terminate();
      await new Promise(resolve => server.close(resolve));
    },
  };
  let sockets = new WebSocketServer({ noServer: true });
  let server = http.createServer();
  server.on('upgrade', (req, socket, head) => sockets.handleUpgrade(req, socket, head, (ws) => {
    ws.on('message', (raw) => {
      let { id, method, params } = JSON.parse(raw.toString());
      if (method === 'chat.send') {
        for (let event of portal.chatEvents) ws.send(JSON.stringify(event));
      } else if (method === 'initialize') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }));
      } else if (method === 'tools/call') {
        portal.calls.push(params);
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, result: portal.answers[params.name] ?? toolAnswer('ok') }));
      }
    });
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  fs.writeFileSync(path.join(root, '.local-gateway', 'backends', `portal-${name}.json`), JSON.stringify({
    port: /** @type {import('node:net').AddressInfo} */ (server.address()).port,
    pid: process.pid,
    name,
    project: portal.project,
    startedAt: Date.now(),
  }));
  return portal;
}

function cliEnv() {
  return {
    ...process.env,
    HOME: root,
    PORTAL_LOCAL_GATEWAY_DIR: path.join(root, '.local-gateway'),
    PORTAL_MCP_URL: '',
    AGENT_PORTAL_TASK_SECRET: '',
  };
}

/** Run the command line in the folder of the first Portal. */
function cli(...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], {
      cwd: portals.first.project,
      env: cliEnv(),
      timeout: 20_000,
    }, (error, stdout, stderr) => resolve({
      code: error ? error.code ?? error.signal : 0,
      stdout,
      stderr,
    }));
  });
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-task-contract-'));
  fs.mkdirSync(path.join(root, '.local-gateway', 'backends'), { recursive: true });
  portals.first = await startStubPortal('first');
  portals.second = await startStubPortal('second');
});

afterEach(() => {
  for (let portal of Object.values(portals)) {
    portal.calls = [];
    portal.answers = {};
    portal.chatEvents = [];
  }
});

after(async () => {
  for (let portal of Object.values(portals)) await portal.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the tool calls of the command line', () => {
  it('uses the public task tools', async () => {
    let expected = /** @type {[string[], string, object][]} */ ([
      [['tasks'], 'get_development_map', {}],
      [['task', TASK], 'get_chat_task_result', { taskId: TASK }],
      [['cancel', TASK], 'cancel_chat_task', { taskId: TASK }],
      [['finish', TASK], 'finish_chat_task', { taskId: TASK, remove_from_memory: false }],
      [['finish', TASK, '--remove'], 'finish_chat_task', { taskId: TASK, remove_from_memory: true }],
    ]);
    for (let [args, name, toolArgs] of expected) {
      let from = portals.first.calls.length;
      await cli(...args);
      assert.deepEqual(portals.first.calls.slice(from), [
        {
          name,
          arguments: toolArgs,
        },
      ], args.join(' '));
    }
  });

  it('calls a tool of the Portal directly and any other through call_tool', async () => {
    await cli('call', 'discover_tools', '{"query":"example"}');
    await cli('call', 'example_tool', '{"key":"value"}');
    assert.deepEqual(portals.first.calls, [
      {
        name: 'discover_tools',
        arguments: { query: 'example' },
      },
      {
        name: 'call_tool',
        arguments: {
          name: 'example_tool',
          arguments: { key: 'value' },
        },
      },
    ]);
  });

  it('call goes to the Portal of the named project', async () => {
    await cli('call', 'discover_tools', '{}', '--project', portals.second.project);
    assert.equal(portals.first.calls.length, 0);
    assert.equal(portals.second.calls.length, 1);
    await cli('call', 'discover_tools', '{}', '--project', portals.first.project);
    assert.equal(portals.first.calls.length, 1);
  });
});

describe('the exit code of a task', () => {
  it('task exits with 0 only for a task that succeeded', async () => {
    for (let status of ['done', 'error', 'cancelled', 'lost', 'running', null]) {
      portals.first.answers.get_chat_task_result = taskAnswer(status);
      let { code, stdout } = await cli('task', TASK);
      assert.equal(code, status === 'done' ? 0 : 1, String(status));
      assert.ok(stdout.includes(`[Task ${TASK}: ${status ?? 'not found'}]\nexample answer`), stdout);
    }
  });

  it('a refused command prints the refusal and exits with 1', async () => {
    let refusal = toolAnswer({ ok: false, error: 'example refusal' }, true);
    portals.first.answers = {
      get_chat_task_result: refusal,
      get_development_map: refusal,
      cancel_chat_task: refusal,
      finish_chat_task: refusal,
    };
    for (let args of [['task', TASK], ['tasks'], ['cancel', TASK], ['finish', TASK]]) {
      let { code, stdout, stderr } = await cli(...args);
      assert.equal(code, 1, args[0]);
      assert.match(`${stdout}${stderr}`, /example refusal/);
    }
  });

  const started = { method: 'chat.delegated', params: { taskId: TASK } };

  it('run --sync exits with 1 when the finished task did not succeed', async () => {
    for (let method of ['chat.done', 'chat.error']) {
      portals.first.chatEvents = [started, { method, params: { taskId: TASK } }];
      portals.first.answers.get_chat_task_result = taskAnswer('error');
      let { code, stdout, stderr } = await cli('run', 'example', '--sync');
      assert.equal(code, 1, method);
      assert.doesNotMatch(stdout, /Task Completed/);
      assert.ok(stderr.includes(`[Task Failed: ${TASK}, error]\nexample answer`), stderr);
    }
  });

  it('run --sync prints the reason the Portal gives, in either field', async () => {
    for (let field of ['error', 'text']) {
      portals.first.chatEvents = [started, { method: 'chat.error', params: { [field]: 'example reason' } }];
      let { code, stderr } = await cli('run', 'example', '--sync');
      assert.equal(code, 1);
      assert.match(stderr, /\[Task Failed: example reason\]/);
    }
  });

  it('run --sync exits with 1 when the result is refused', async () => {
    portals.first.chatEvents = [started, { method: 'chat.done', params: { taskId: TASK } }];
    portals.first.answers.get_chat_task_result = toolAnswer('example refusal', true);
    let { code, stdout, stderr } = await cli('run', 'example', '--sync');
    assert.equal(code, 1);
    assert.doesNotMatch(stdout, /Task Completed/);
    assert.match(stderr, /example refusal/);
  });
});

describe('a command that is interrupted while it waits', () => {
  it('ends with the code of the signal and says what the task waits for', async () => {
    let waiting = 'Waiting for capacity, starts automatically: example reason';
    portals.first.chatEvents = [
      { method: 'chat.delegated', params: { taskId: TASK, text: `Task delegated.\n\n${waiting}\n\nMore.` } },
    ];
    for (let [signal, expected] of /** @type {[NodeJS.Signals, number][]} */ ([['SIGTERM', 143], ['SIGINT', 130]])) {
      let child = spawn(process.execPath, [CLI, 'run', 'example', '--sync'], {
        cwd: portals.first.project,
        env: cliEnv(),
      });
      let stdout = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        if (stdout.includes('example reason')) child.kill(signal);
      });
      let limit = setTimeout(() => child.kill('SIGKILL'), 20_000);
      let [code] = await once(child, 'close');
      clearTimeout(limit);
      assert.equal(stdout, `[Task Started: ${TASK}]\n${waiting}\n`);
      assert.equal(code, expected, signal);
    }
  });
});

describe('an answer longer than the tool gives', () => {
  let read = readChat => readTask(TASK, {
    callTool: async () => taskAnswer('done', { text: 'example ans...', truncated: true }),
    readChat,
  });
  let chatWith = message => async () => ({ messages: [{ role: 'user', text: 'question' }, message] });

  it('is read whole from the chat', async () => {
    let { text } = await read(chatWith({ role: 'agent', taskId: TASK, text: 'example answer, all of it' }));
    assert.equal(text, 'example answer, all of it');
  });

  it('is printed cut, with the place of the rest, when the chat does not give it', async () => {
    let refused = async () => {
      throw new Error('refused');
    };
    for (let readChat of [refused, chatWith({ role: 'agent', taskId: 'another-task', text: 'another answer' })]) {
      let { text } = await read(readChat);
      assert.equal(text, 'example ans...\n[The answer is cut at 14 characters. All of it is in the chat example-chat.]');
    }
  });
});

describe('the task list', () => {
  it('names an incomplete list as such', () => {
    let { text, error } = taskList(toolAnswer({
      ok: false,
      developmentMap: {
        tasks: [{ id: TASK, status: 'running', provider: 'mock', model: null }],
        stateError: 'example cause',
      },
    }));
    assert.equal(text, `${TASK}  running  mock`);
    assert.equal(error, 'The list may be incomplete: example cause');
  });
});
