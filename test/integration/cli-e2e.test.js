/**
 * Integration test: the command line against a running Portal with its real child MCP servers. The backend is a process
 * of its own on an isolated home, and the only agent provider it may run is the built-in mock, which calls no model.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { CLI_PATH, startBackendProcess } from './support/backend-process.js';

const TEAM_MEMORY = fileURLToPath(new URL('../unit/fixtures/team-memory', import.meta.url));
const MOCK_ANSWER = 'Mock final response';

/** @type {Awaited<ReturnType<typeof startBackendProcess>>} */
let backend;

before(async () => {
  backend = await startBackendProcess({
    env: {
      AGENT_PORTAL_MEMORY_ROOT: TEAM_MEMORY,
    },
  });
  backend.registerForCli();
});

after(() => backend?.stop());

/**
 * @param {...string} args
 * @returns {Promise<{ code: number | string, stdout: string, stderr: string }>}
 */
function cli(...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI_PATH, ...args], {
      cwd: backend.project,
      env: backend.env,
      timeout: 30_000,
    }, (error, stdout, stderr) => resolve({
      code: error ? error.code ?? error.signal : 0,
      stdout,
      stderr,
    }));
  });
}

/** Run a command that must succeed, and return what it printed. */
async function output(...args) {
  let { code, stdout, stderr } = await cli(...args);
  assert.equal(code, 0, stderr || stdout);
  return stdout;
}

async function chatNamed(name) {
  let { chats } = await (await fetch(`${backend.base}/api/chats`)).json();
  let response = await fetch(`${backend.base}/api/chats/get`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: chats.find(chat => chat.name === name)?.id }),
  });
  assert.equal(response.status, 200, `a chat named "${name}"`);
  return response.json();
}

describe('the command line against a running Portal', () => {
  it('status shows the version, the uptime and the running servers', async () => {
    let stdout = await output('status');
    assert.match(stdout, /mcp-agent-portal\S* \S*v\d+\.\d+/);
    assert.match(stdout, /Uptime:\s+\d+s/);
    assert.match(stdout, /- project-graph\s+\[pid: \d+/);
    assert.match(stdout, /- agent-pool\s+\[pid: \d+/);
  });

  it('tools lists the public tools of the child servers', async () => {
    let { tools } = JSON.parse(await output('tools'));
    assert.equal(tools.find(tool => tool.name === 'get_skeleton')?.server, 'project-graph');
  });

  it('memory get returns what memory set stored', async () => {
    await output('memory', 'set', 'example-key', 'example value');
    assert.deepEqual(JSON.parse(await output('memory', 'get', 'example-key')), {
      'example-key': 'example value',
    });
  });

  it('run --sync waits for the task it started, which runs with the named provider and model', async () => {
    let { code, stdout } = await cli('run', 'answer in sync', '--provider', 'mock', '--model', 'example-model', '--sync');
    assert.equal(code, stdout.includes(MOCK_ANSWER) ? 0 : 1, 'a success only when the answer was printed');
    let started = stdout.match(/\[Task Started: ([0-9a-f-]{36})\]/)?.[1];
    assert.ok(started, stdout);
    assert.ok(stdout.includes(`[Task Completed: ${started}]`), stdout);
    let chat = await chatNamed('answer in sync');
    assert.equal(chat.provider, 'mock');
    assert.equal(chat.model, 'example-model');
    let answer = chat.messages.find(message => message.role === 'agent');
    assert.equal(answer?.taskId, started);
    assert.equal(answer.text, MOCK_ANSWER);
  });

  it('run --sync prints the answer of the agent', {
    todo: 'it prints a refusal as the result: get_task_result is closed to the socket the command line uses',
  }, async () => {
    let stdout = await output('run', 'print the answer', '--provider', 'mock', '--sync');
    assert.ok(stdout.includes(MOCK_ANSWER), stdout);
  });

  it('tasks lists a started task', {
    todo: 'it prints a refusal: list_tasks is closed to the socket the command line uses',
  }, async () => {
    let started = (await output('run', 'list this task', '--provider', 'mock')).match(/\[Task Started: ([0-9a-f-]{36})\]/)?.[1];
    assert.ok(started);
    let stdout = await output('tasks');
    assert.ok(stdout.includes(started), stdout);
  });

  it('call prints the refusal of an internal tool and exits with 1', async () => {
    let { code, stdout } = await cli('call', 'list_tasks');
    assert.equal(code, 1);
    assert.match(stdout, /`list_tasks` is internal to Agent Portal/);
  });

  it('run refuses a provider that is not enabled with exit code 1', async () => {
    let { code, stderr } = await cli('run', 'not allowed', '--provider', 'opencode', '--sync');
    assert.equal(code, 1);
    assert.match(stderr, /\[Task Failed: .*"opencode".*disabled/);
  });

  it('run without a prompt prints its usage and exits with 1', async () => {
    let { code, stderr } = await cli('run');
    assert.equal(code, 1);
    assert.match(stderr, /Usage: mcp-agent-portal run "prompt text"/);
  });
});
