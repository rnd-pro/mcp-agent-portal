// A child MCP server the Portal started and that is down now (it exited cleanly, was signalled, or gave up
// after repeated crashes) comes back at the next request, so a caller's retry (the Resource Groups board)
// recovers instead of failing until the Portal restarts. A server stopped on purpose stays down, a server that
// could not start fails its requests at once with the cause, and a request to a server that is not running
// names the server and why. The child is a small fixture server.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FIXTURE = `
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\\n')) !== -1) {
    let message = JSON.parse(buffer.slice(0, index));
    buffer = buffer.slice(index + 1);
    if (message.id === undefined) continue;
    if (message.params?.name === 'settle-stdout') {
      let params = { taskId: 'fixture-task', type: 'done' };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/task/event', params }) + '\\n');
    }
    if (message.params?.name === 'settle') {
      for (let type of ['event', 'done']) {
        let params = { taskId: 'fixture-task', type };
        let msg = { method: 'notifications/task/event', params };
        process.stderr.write('__TASK_NOTIFY__' + JSON.stringify(msg) + '\\n');
      }
    }
    let result = message.method === 'initialize'
      ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
      : { content: [{ type: 'text', text: message.params?.name === 'env'
        ? JSON.stringify([process.env.AGENT_PORTAL_PORT, process.env.PORTAL_PORT, process.env.PORTAL_MCP_URL])
        : String(process.pid) }] };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
    if (message.params?.name === 'exit') setTimeout(() => process.exit(0), 20);
  }
});
`;

let tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-restart-'));
let manager = null;

after(() => {
  manager?.stopAll();
  fs.rmSync(tmpDir, {
    recursive: true,
    force: true,
  });
});

function pidOf(result) {
  return Number(result.content[0].text);
}

function exited(settings) {
  return new Promise((resolve) => {
    let timer = setInterval(() => {
      if (!settings.process) {
        clearInterval(timer);
        resolve();
      }
    }, 20);
  });
}

test('private settlement wakes the board once after routing without forwarding task payloads', async t => {
  let script = path.join(tmpDir, 'settle-server.js');
  fs.writeFileSync(script, FIXTURE);
  let { MCPProxyManager } = await import('../../src/node/proxy/mcp-proxy.js');
  let proxy = new MCPProxyManager(tmpDir);
  t.after(() => proxy.stopAll());
  let trace = [];
  let wake = Promise.withResolvers();
  proxy.taskRouter.route = msg => trace.push(msg.params.type);
  proxy.workflowBoardService = {
    reconcileTick: {
      active: true,
      requestTick: () => { trace.push('wake'); wake.resolve(); },
      stop: () => {},
    },
  };
  proxy.multiplexerCallbacks.add((server, msg) => {
    if (msg.method === 'notifications/task/event') trace.push('leaked');
  });
  // Only the server named agent-pool may report tasks; the fixture replaces its bundled command.
  proxy.servers.set('agent-pool', {
    command: process.execPath, args: [script], agents: 0, crashes: 0,
    env: { AGENT_PORTAL_BUNDLED_SERVERS: '0' },
  });
  proxy.servers.set('other', { command: process.execPath, args: [script], agents: 0, crashes: 0 });
  proxy.spawnServer('other');
  await proxy.requestFromChild('other', 'tools/call', { name: 'settle' });
  proxy.spawnServer('agent-pool');
  await proxy.requestFromChild('agent-pool', 'tools/call', { name: 'settle' });
  await wake.promise;
  assert.deepEqual(trace, ['event', 'done', 'wake']);
});

test('a task event on stdout is taken from the server named agent-pool only', async t => {
  let script = path.join(tmpDir, 'stdout-server.js');
  fs.writeFileSync(script, FIXTURE);
  let { MCPProxyManager } = await import('../../src/node/proxy/mcp-proxy.js');
  let proxy = new MCPProxyManager(tmpDir);
  t.after(() => proxy.stopAll());
  let routed = [];
  proxy.taskRouter.route = msg => routed.push(msg.params.taskId);
  let env = { AGENT_PORTAL_BUNDLED_SERVERS: '0' };
  for (let [name, expected] of [['other', []], ['agent-pool', ['fixture-task']]]) {
    proxy.servers.set(name, { command: process.execPath, args: [script], agents: 0, crashes: 0, env });
    proxy.spawnServer(name);
    await proxy.requestFromChild(name, 'tools/call', { name: 'settle-stdout' });
    assert.deepEqual(routed, expected, name);
  }
});

test('a child server gets the hub address of this backend, not its listening port', async t => {
  let script = path.join(tmpDir, 'env-server.js');
  fs.writeFileSync(script, FIXTURE);
  let { MCPProxyManager } = await import('../../src/node/proxy/mcp-proxy.js');
  let proxy = new MCPProxyManager(tmpDir);
  t.after(() => proxy.stopAll());
  proxy.portalMcpUrl = null;
  proxy.servers.set('env', {
    command: process.execPath, args: [script], agents: 0, crashes: 0,
    env: { AGENT_PORTAL_PORT: '45001', PORTAL_PORT: '45001' },
  });
  proxy.spawnServer('env');
  let answer = await proxy.requestFromChild('env', 'tools/call', { name: 'env' });
  assert.deepEqual(JSON.parse(answer.content[0].text), [null, null, 'http://127.0.0.1:45001/mcp']);
});

test('a stopped child server starts again at the next request; one stopped on purpose stays down', async () => {
  let script = path.join(tmpDir, 'fixture-server.js');
  fs.writeFileSync(script, FIXTURE);
  let { MCPProxyManager } = await import(`../../src/node/proxy/mcp-proxy.js?restart=${Date.now()}`);
  manager = new MCPProxyManager(tmpDir);
  let register = (name) => {
    manager.servers.set(name, {
      command: process.execPath,
      args: [
        script,
      ],
      agents: 0,
      pid: null,
      process: null,
      crashes: 0,
      respawnTimer: null,
    });
    return manager.servers.get(name);
  };

  let never = register('never-started');
  await assert.rejects(manager.requestFromChild('never-started', 'tools/call', { name: 'ping' }), (error) => {
    assert.equal(error.code, 'server_not_running');
    assert.match(error.message, /"never-started" \(this Portal has not started it\)/);
    return true;
  });
  assert.equal(never.process, null, 'a server this Portal never started is not started by a request');

  let fixture = register('fixture');
  manager.spawnServer('fixture');
  let first = pidOf(await manager.requestFromChild('fixture', 'tools/call', { name: 'ping' }));

  await manager.requestFromChild('fixture', 'tools/call', { name: 'exit' });
  await exited(fixture);
  let second = pidOf(await manager.requestFromChild('fixture', 'tools/call', { name: 'ping' }));
  assert.notEqual(second, first, 'a clean exit: started again at the request');

  process.kill(-fixture.process.pid, 'SIGTERM');
  await exited(fixture);
  let [a, b] = await Promise.all([
    manager.requestFromChild('fixture', 'tools/call', { name: 'ping' }),
    manager.requestFromChild('fixture', 'tools/call', { name: 'ping' }),
  ]);
  assert.equal(pidOf(a), pidOf(b), 'two requests at once start one process');
  assert.notEqual(pidOf(a), second);

  manager.stopServer('fixture');
  await exited(fixture);
  await assert.rejects(manager.requestFromChild('fixture', 'tools/call', { name: 'ping' }), /"fixture" \(it stopped and did not start again\)/);
  assert.equal(fixture.process, null);

  let missingCwd = register('missing-cwd');
  missingCwd.cwd = path.join(tmpDir, 'missing');
  manager.spawnServer('missing-cwd');
  let started = Date.now();
  await assert.rejects(manager.requestFromChild('missing-cwd', 'tools/call', { name: 'ping' }), (error) => {
    assert.equal(error.code, 'server_not_running');
    assert.match(error.message, /"missing-cwd" \(it could not start: spawn .* ENOENT\)/);
    return true;
  });
  assert.ok(Date.now() - started < 4000, 'no wait for the request timeout');
  fs.mkdirSync(missingCwd.cwd);
  let recovered = pidOf(await manager.requestFromChild('missing-cwd', 'tools/call', { name: 'ping' }));
  assert.ok(recovered > 0, 'a retry after the cause is fixed starts it');
});
