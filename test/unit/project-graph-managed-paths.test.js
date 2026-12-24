import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MCPMultiplexer } from '../../src/node/proxy/mcp-multiplexer.js';

// Agents reach Project Graph through the hub, over HTTP or over a socket. Neither way may index a card copy.
describe('Project Graph calls of agents', () => {
  let dir;
  let manager;
  let originalConfigPath = process.env.PORTAL_CONFIG_PATH;
  let calls;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-managed-paths-'));
    process.env.PORTAL_CONFIG_PATH = path.join(dir, 'agent-portal.json');
    let { MCPProxyManager } = await import('../../src/node/proxy/mcp-proxy.js');
    manager = new MCPProxyManager(dir);
    manager.servers.delete('project-graph');
    for (let name of ['project-graph', 'other-server']) {
      manager.registerServer(name, {
        request: async (method, params) => {
          calls.push(params);
          return {};
        },
      });
    }
  });

  beforeEach(() => {
    calls = [];
  });

  after(() => {
    if (originalConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = originalConfigPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function call(server, target, others = {}) {
    return manager.requestFromChild(server, 'tools/call', {
      name: 'get_skeleton',
      arguments: {
        path: target,
        ...others,
      },
    });
  }

  for (let copy of ['.agent-workspaces/worktrees/shop/card-1', 'shop/.agent-portal-worktrees/card-1']) {
    it(`refuses ${copy}, absolute or relative`, async () => {
      await assert.rejects(call('project-graph', path.join(dir, copy)), /Cannot index/);
      await assert.rejects(call('project-graph', copy), /Cannot index/);
      assert.deepEqual(calls, []);
    });

    it(`refuses ${copy} over a socket with an answer`, async () => {
      let answers = [];
      let multiplexer = new MCPMultiplexer(manager);
      multiplexer.sendToIde = message => answers.push(message);
      multiplexer.toolIndex = { get: () => ({ server: 'project-graph' }) };
      await multiplexer._handleToolCall({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'call_tool',
          arguments: {
            name: 'get_skeleton',
            arguments: { path: path.join(dir, copy) },
          },
        },
      });
      assert.equal(answers[0].id, 7);
      assert.equal(answers[0].result.isError, true);
      assert.match(answers[0].result.content[0].text, /Cannot index/);
      assert.deepEqual(calls, []);
    });
  }

  it('refuses the folder names in another letter case', async () => {
    await assert.rejects(call('project-graph', path.join(dir, '.AGENT-Workspaces/worktrees/shop/card-1')), /Cannot index/);
    await assert.rejects(call('project-graph', path.join(dir, 'shop/.Agent-Portal-Worktrees/card-1')), /Cannot index/);
    assert.deepEqual(calls, []);
  });

  it('refuses a copy named by a file argument of a call for the project', async () => {
    let file = '.agent-portal-worktrees/card-1/index.js';
    for (let named of [{ file }, { file: path.join(dir, 'shop', file) }, { files: ['index.js', file] }, { scope: [file] }]) {
      await assert.rejects(call('project-graph', path.join(dir, 'shop'), named), /Cannot index/);
      await assert.rejects(call('project-graph', undefined, named), /Cannot index/);
    }
    assert.deepEqual(calls, []);
    await call('project-graph', path.join(dir, 'shop'), {
      file: 'src/index.js',
      scope: 'all',
    });
    assert.equal(calls.length, 1);
  });

  it('passes a project folder, a call without a path and the calls of other servers', async () => {
    await call('project-graph', path.join(dir, 'shop/src'));
    await call('project-graph', undefined);
    await call('other-server', path.join(dir, 'shop/.agent-portal-worktrees/card-1'));
    assert.equal(calls.length, 3);
  });
});
