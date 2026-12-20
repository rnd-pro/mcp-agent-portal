import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function makeReq(method, url, body) {
  let req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.destroy = (err) => req.emit('error', err);
  process.nextTick(() => {
    if (body !== undefined) req.emit('data', JSON.stringify(body));
    req.emit('end');
  });
  return req;
}

function makeRes() {
  let res = {
    status: null,
    headers: null,
    body: '',
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(body = '') {
      this.body = body;
    },
    json() {
      return JSON.parse(this.body);
    },
  };
  return res;
}

function makeRoutes(projectRoot = '/tmp') {
  return {
    proxyManager: { servers: new Map(), config: {}, getStatus() { return []; } },
    projectRoot,
    env: {
      AGENT_PORTAL_RUNTIME_DIR: path.join(os.tmpdir(), 'agent-portal-api-routes-test-runtime'),
    },
  };
}

describe('api-routes', () => {
  it('createRoutes returns a route map', async () => {
    let { createRoutes } = await import('../../src/node/server/api-routes.js');
    
    // Mock proxyManager with minimal interface
    let mockProxyManager = {
      servers: new Map(),
      config: {},
      getStatus() { return []; },
    };
    
    let routes = createRoutes({ proxyManager: mockProxyManager, projectRoot: '/tmp' });
    assert.ok(routes, 'should return routes object');
    assert.ok(typeof routes === 'object', 'routes should be an object');
    assert.equal(typeof routes['GET /api/workflow-board'], 'function');
    assert.equal(typeof routes['POST /api/workflow-board/decompose'], 'function');
    assert.equal(typeof routes['POST /api/workflow-board/transition'], 'function');
    assert.equal(typeof routes['POST /api/workflow-board/transitions'], 'function');
    assert.equal(typeof routes['POST /api/workflow-board/delete'], 'function');
    assert.equal(typeof routes['POST /api/workflow-board/columns/update'], 'function');
  });

  it('dispatch returns false for unknown routes', async () => {
    let { createRoutes, dispatch } = await import('../../src/node/server/api-routes.js');
    
    let mockProxyManager = {
      servers: new Map(),
      config: {},
      getStatus() { return []; },
    };
    
    let routes = createRoutes({ proxyManager: mockProxyManager, projectRoot: '/tmp' });
    
    // Mock req/res
    let req = { method: 'GET', url: '/api/nonexistent' };
    let res = { writeHead() {}, end() {} };
    
    let handled = dispatch(routes, req, res);
    assert.equal(handled, false, 'unknown route should not be handled');
  });

  it('GET /api/project-info exposes effective network access status', async () => {
    let { createRoutes } = await import('../../src/node/server/api-routes.js');
    let routes = createRoutes({
      ...makeRoutes('/tmp/project'),
      getNetworkAccessStatus: () => ({
        lanEnabled: true,
        bindHost: '0.0.0.0',
        localUrl: 'http://127.0.0.1:57580/',
        lanUrls: ['http://192.168.1.10:57580/'],
      }),
    });

    let res = makeRes();
    routes['GET /api/project-info'](makeReq('GET', '/api/project-info'), res);

    assert.equal(res.status, 200);
    assert.equal(res.json().networkAccess.lanEnabled, true);
    assert.equal(res.json().networkAccess.lanUrls[0], 'http://192.168.1.10:57580/');
  });

  it('GET /api/agent-portal/development-map returns a safe portal-owned map', async () => {
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-portal-development-map-route-'));
    let { StateGraph } = await import('../../src/node/state-graph.js');
    let { createAgentPortalRoutes } = await import('../../src/node/server/routes/agent-portal-routes.js');
    let sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    let root = sg.createChat({ name: 'Root', agent: 'orchestrator' }, 'test');
    sg.updateChatTask(root.id, 'task-root');
    let requestCount = 0;
    let proxyManager = {
      stateGraph: sg,
      requestFromChild: async (serverName, method, params) => {
        requestCount += 1;
        assert.equal(serverName, 'agent-pool');
        assert.equal(method, 'tools/call');
        assert.equal(params.name, 'list_tasks');
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              tasks: [{
                id: 'task-root',
                chatId: root.id,
                status: 'running',
                elapsedMs: 1200,
                events: [{
                  type: 'tool_use',
                  name: 'shell',
                  arguments: { command: 'node --test', token: 'secret-session-id' },
                  ts: 1000,
                }, {
                  type: 'tool_result',
                  status: 'success',
                  output: 'ok secret-session-id',
                  ts: 1250,
                }],
              }],
              staleProcesses: [],
            }),
          }],
        };
      },
    };

    try {
      let routes = createAgentPortalRoutes({ projectRoot: tmpDir, proxyManager, stateGraph: sg });
      let res = makeRes();
      await routes['GET /api/agent-portal/development-map'](
        makeReq('GET', `/api/agent-portal/development-map?chatId=${root.id}&taskId=task-root`),
        res,
      );
      let body = res.json();

      assert.equal(res.status, 200);
      assert.equal(body.ok, true);
      assert.equal(body.chatId, root.id);
      assert.equal(body.taskId, 'task-root');
      assert.equal(body.developmentMap.schemaVersion, 1);
      assert.equal(body.developmentMap.rootChatId, root.id);
      assert.equal(body.developmentMap.primaryTaskId, 'task-root');
      assert.equal(body.developmentMap.activityMap.schemaVersion, 1);
      assert.equal(body.developmentMap.activityMap.summary.runningTasks, 1);
      assert.equal(body.developmentMap.activityMap.latestTools[0].name, 'shell');
      assert.equal(body.developmentMap.latestTools[0].name, 'shell');
      assert.equal(body.developmentMap.latestTools[0].usageMs, 250);
      assert.equal(body.developmentMap.latestTools[0].timingSource, 'tool_result');
      assert.equal(JSON.stringify(body).includes('secret-session-id'), false);
      assert.equal(requestCount, 1);
    } finally {
      await sg.flushChatWrites();
      sg.flush();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    }
  });

  it('updates agent resource group frontmatter and refreshes the agent catalog', async () => {
    let oldMemoryRoot = process.env.AGENT_PORTAL_MEMORY_ROOT;
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-resource-group-route-'));
    let memoryRoot = path.join(tmpDir, '.agent-portal');
    let agentsDir = path.join(memoryRoot, 'agents');
    await fs.mkdir(agentsDir, { recursive: true });
    await fs.writeFile(path.join(agentsDir, 'orchestrator.md'), `---
name: orchestrator
description: Routes work
role: orchestrator
resource_group: reasoning-heavy
---

Body
`);
    process.env.AGENT_PORTAL_MEMORY_ROOT = memoryRoot;

    try {
      let { createRoutes } = await import('../../src/node/server/api-routes.js');
      let routes = createRoutes(makeRoutes(tmpDir));

      let assignRes = makeRes();
      await routes['POST /api/agents/resource-group'](
        makeReq('POST', '/api/agents/resource-group', {
          agent: 'orchestrator',
          resourceGroup: 'implementation',
        }),
        assignRes,
      );

      assert.equal(assignRes.status, 200);
      assert.equal(assignRes.json().agent.resourceGroup, 'implementation');
      let assigned = await fs.readFile(path.join(agentsDir, 'orchestrator.md'), 'utf8');
      assert.match(assigned, /^resource_group: implementation$/m);
      assert.doesNotMatch(assigned, /^resource_group: reasoning-heavy$/m);

      let catalogRes = makeRes();
      routes['GET /api/agents'](makeReq('GET', '/api/agents'), catalogRes);
      let catalogAgent = catalogRes.json().agents.find(agent => agent.slug === 'orchestrator');
      assert.equal(catalogAgent.resourceGroup, 'implementation');

      let clearRes = makeRes();
      await routes['POST /api/agents/resource-group'](
        makeReq('POST', '/api/agents/resource-group', {
          agent: 'orchestrator',
          resourceGroup: 'none',
        }),
        clearRes,
      );

      assert.equal(clearRes.status, 200);
      assert.equal(clearRes.json().agent.resourceGroup, null);
      let cleared = await fs.readFile(path.join(agentsDir, 'orchestrator.md'), 'utf8');
      assert.doesNotMatch(cleared, /^resource_group:/m);
    } finally {
      if (oldMemoryRoot === undefined) delete process.env.AGENT_PORTAL_MEMORY_ROOT;
      else process.env.AGENT_PORTAL_MEMORY_ROOT = oldMemoryRoot;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('POST /api/chats/messages/page returns bounded chat message pages', async () => {
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-chat-page-route-'));
    let { StateGraph } = await import('../../src/node/state-graph.js');
    let { createProjectRoutes } = await import('../../src/node/server/api-routes-projects.js');
    let sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
      chatCacheLimit: 1,
    });

    try {
      let routes = createProjectRoutes({ ...makeRoutes(tmpDir), stateGraph: sg });
      let { id } = sg.createChat({ name: 'Paged route chat' }, 'test');
      for (let i = 0; i < 6; i++) {
        sg.appendChatMessage(id, { role: i % 2 ? 'assistant' : 'user', text: `route-message-${i}` });
      }

      let res = makeRes();
      await routes['POST /api/chats/messages/page'](
        makeReq('POST', '/api/chats/messages/page', { chatId: id, limit: 2 }),
        res,
      );

      assert.equal(res.status, 200);
      assert.deepEqual(res.json().messages.map((msg) => msg.text), ['route-message-4', 'route-message-5']);
      assert.equal(res.json().total, 6);
      assert.equal(res.json().start, 4);
      assert.equal(res.json().end, 6);
      assert.equal(res.json().hasBefore, true);
      assert.equal(res.json().hasAfter, false);

      let olderRes = makeRes();
      await routes['POST /api/chats/messages/page'](
        makeReq('POST', '/api/chats/messages/page', { id, before: 4, limit: 3 }),
        olderRes,
      );

      assert.equal(olderRes.status, 200);
      assert.deepEqual(olderRes.json().messages.map((msg) => msg.text), [
        'route-message-1',
        'route-message-2',
        'route-message-3',
      ]);

      let missingRes = makeRes();
      await routes['POST /api/chats/messages/page'](
        makeReq('POST', '/api/chats/messages/page', { chatId: 'missing-chat', limit: 2 }),
        missingRes,
      );
      assert.equal(missingRes.status, 404);

      let invalidRes = makeRes();
      await routes['POST /api/chats/messages/page'](
        makeReq('POST', '/api/chats/messages/page', { chatId: id, offset: -1, limit: 2 }),
        invalidRes,
      );
      assert.equal(invalidRes.status, 400);
      assert.match(invalidRes.json().error, /offset/);
    } finally {
      await sg.flushChatWrites();
      sg.flush();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('PUT /api/chats/messages keeps server-written events a stale client list does not know', async () => {
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-chat-put-route-'));
    let { StateGraph } = await import('../../src/node/state-graph.js');
    let { createProjectRoutes } = await import('../../src/node/server/api-routes-projects.js');
    let sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });

    try {
      let routes = createProjectRoutes({ ...makeRoutes(tmpDir), stateGraph: sg });
      let { id } = sg.createChat({ name: 'Put route chat' }, 'test');
      sg.appendChatMessage(id, { role: 'user', text: 'question' });
      let stale = sg.getChat(id).messages;
      sg.appendChatEvent(id, {
        key: 'task-1|pool:1',
        class: 'observed',
        kind: 'model',
        type: 'model_observed',
        source: 'claude-code',
        taskId: 'task-1',
        summary: 'claude-haiku-5-5',
      });

      let res = makeRes();
      await routes['PUT /api/chats/messages'](
        makeReq('PUT', '/api/chats/messages', { chatId: id, messages: [...stale, { role: 'agent', text: 'answer' }] }),
        res,
      );

      assert.equal(res.status, 200);
      assert.deepEqual(sg.getChat(id).messages.map(message => message.role), ['user', 'event', 'agent']);
    } finally {
      await sg.flushChatWrites();
      sg.flush();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('POST /api/chats/get can return chat metadata without messages', async () => {
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-chat-meta-route-'));
    let { StateGraph } = await import('../../src/node/state-graph.js');
    let { createProjectRoutes } = await import('../../src/node/server/api-routes-projects.js');
    let sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
      chatCacheLimit: 1,
    });

    try {
      let routes = createProjectRoutes({ ...makeRoutes(tmpDir), stateGraph: sg });
      let { id } = sg.createChat({ name: 'Metadata chat', adapter: 'pool' }, 'test');
      sg.appendChatMessage(id, { role: 'user', text: 'first' });
      sg.appendChatMessage(id, { role: 'agent', text: 'second' });

      let metaRes = makeRes();
      await routes['POST /api/chats/get'](
        makeReq('POST', '/api/chats/get', { id, includeMessages: false }),
        metaRes,
      );

      assert.equal(metaRes.status, 200);
      assert.equal(metaRes.json().id, id);
      assert.equal(metaRes.json().messageCount, 2);
      assert.equal('messages' in metaRes.json(), false);

      let aliasRes = makeRes();
      await routes['POST /api/chats/get'](
        makeReq('POST', '/api/chats/get', { chatId: id, includeMessages: false }),
        aliasRes,
      );

      assert.equal(aliasRes.status, 200);
      assert.equal(aliasRes.json().id, id);
      assert.equal(aliasRes.json().messageCount, 2);

      let fullRes = makeRes();
      await routes['POST /api/chats/get'](
        makeReq('POST', '/api/chats/get', { id }),
        fullRes,
      );

      assert.equal(fullRes.status, 200);
      assert.deepEqual(fullRes.json().messages.map((msg) => msg.text), ['first', 'second']);
    } finally {
      await sg.flushChatWrites();
      sg.flush();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists Codex execution settings when chats are created and updated', async () => {
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-chat-codex-settings-'));
    let { StateGraph } = await import('../../src/node/state-graph.js');
    let { createProjectRoutes } = await import('../../src/node/server/api-routes-projects.js');
    let sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });

    try {
      let routes = createProjectRoutes({ ...makeRoutes(tmpDir), stateGraph: sg });
      let createRes = makeRes();
      await routes['POST /api/chats'](
        makeReq('POST', '/api/chats', {
          name: 'Codex settings',
          adapter: 'codex',
          provider: 'codex',
          model: 'gpt-5.6-sol',
          reasoningEffort: 'ultra',
          serviceTier: 'priority',
        }),
        createRes,
      );
      let chatId = createRes.json().id;
      assert.equal(sg.getChat(chatId).reasoningEffort, 'ultra');
      assert.equal(sg.listChats().find(chat => chat.id === chatId).serviceTier, 'priority');

      let updateRes = makeRes();
      await routes['POST /api/chats/update'](
        makeReq('POST', '/api/chats/update', {
          id: chatId,
          reasoningEffort: 'max',
          serviceTier: null,
        }),
        updateRes,
      );

      assert.equal(updateRes.status, 200);
      assert.equal(sg.getChat(chatId).reasoningEffort, 'max');
      assert.equal(sg.getChat(chatId).serviceTier, null);
    } finally {
      await sg.flushChatWrites();
      sg.flush();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('POST /api/ui rejects non-UI state paths', async () => {
    let { createRoutes } = await import('../../src/node/server/api-routes.js');

    let routes = createRoutes(makeRoutes());

    let req = {
      on(event, cb) {
        if (event === 'data') cb(JSON.stringify({ path: 'settings/mcpServers', value: {} }));
        if (event === 'end') cb();
      },
    };
    let status;
    let payload;
    let res = {
      writeHead(code) { status = code; },
      end(body) { payload = JSON.parse(body); },
    };

    await routes['POST /api/ui'](req, res);

    assert.equal(status, 400);
    assert.match(payload.error, /Invalid UI state path/);
  });

  it('POST /api/agent-portal/file only writes editable public markdown or JSON content', async () => {
    let oldMemoryRoot = process.env.AGENT_PORTAL_MEMORY_ROOT;
    let { createRoutes } = await import('../../src/node/server/api-routes.js');
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-agent-tree-'));
    let memoryRoot = path.join(tmpDir, '.agent-portal');
    process.env.AGENT_PORTAL_MEMORY_ROOT = memoryRoot;
    let routes = createRoutes(makeRoutes(tmpDir));

    try {
      let okReq = makeReq('POST', '/api/agent-portal/file', {
        path: 'skills/code/example.md',
        content: '# Example\n',
      });
      let okRes = makeRes();
      await routes['POST /api/agent-portal/file'](okReq, okRes);

      assert.equal(okRes.status, 200);
      assert.equal(await fs.readFile(path.join(memoryRoot, 'skills/code/example.md'), 'utf8'), '# Example\n');

      let workspaceReq = makeReq('POST', '/api/agent-portal/file', {
        path: 'workspace/demo/context.md',
        content: '# Demo\n',
      });
      let workspaceRes = makeRes();
      await routes['POST /api/agent-portal/file'](workspaceReq, workspaceRes);

      assert.equal(workspaceRes.status, 200);
      assert.equal(await fs.readFile(path.join(memoryRoot, 'workspace/demo/context.md'), 'utf8'), '# Demo\n');

      let deniedReq = makeReq('POST', '/api/agent-portal/file', {
        path: 'runtime/state.json',
        content: '{}',
      });
      let deniedRes = makeRes();
      await routes['POST /api/agent-portal/file'](deniedReq, deniedRes);

      assert.equal(deniedRes.status, 400);
      assert.match(deniedRes.json().error, /not editable public|local portal state/);

      let unsafeReq = makeReq('POST', '/api/agent-portal/file', {
        path: 'skills/code/unsafe.md',
        content: `# Unsafe\n\n${['Bearer', 'abcdefghijklmnopqrstuvwxyz123456'].join(' ')}\n`,
      });
      let unsafeRes = makeRes();
      await routes['POST /api/agent-portal/file'](unsafeReq, unsafeRes);

      assert.equal(unsafeRes.status, 400);
      assert.match(unsafeRes.json().error, /bearer token|secrets or local paths/);
    } finally {
      if (oldMemoryRoot === undefined) delete process.env.AGENT_PORTAL_MEMORY_ROOT;
      else process.env.AGENT_PORTAL_MEMORY_ROOT = oldMemoryRoot;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects team-memory file symlinks that escape the configured root', async () => {
    let oldMemoryRoot = process.env.AGENT_PORTAL_MEMORY_ROOT;
    let { createRoutes } = await import('../../src/node/server/api-routes.js');
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-agent-symlink-'));
    let outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-agent-outside-'));
    let memoryRoot = path.join(tmpDir, '.agent-portal');
    let skillDir = path.join(memoryRoot, 'skills/code');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, 'secret.md'), '# secret\n');
    await fs.symlink(path.join(outsideDir, 'secret.md'), path.join(skillDir, 'leak.md'));
    process.env.AGENT_PORTAL_MEMORY_ROOT = memoryRoot;

    try {
      let routes = createRoutes(makeRoutes(tmpDir));
      let readReq = makeReq('GET', '/api/agent-portal/file?path=skills%2Fcode%2Fleak.md');
      let readRes = makeRes();
      await routes['GET /api/agent-portal/file'](readReq, readRes);

      assert.equal(readRes.status, 400);
      assert.match(readRes.json().error, /must stay inside configured root/);

      let writeReq = makeReq('POST', '/api/agent-portal/file', {
        path: 'skills/code/leak.md',
        content: '# overwritten\n',
      });
      let writeRes = makeRes();
      await routes['POST /api/agent-portal/file'](writeReq, writeRes);

      assert.equal(writeRes.status, 400);
      assert.match(writeRes.json().error, /symbolic link/);
      assert.equal(await fs.readFile(path.join(outsideDir, 'secret.md'), 'utf8'), '# secret\n');
    } finally {
      if (oldMemoryRoot === undefined) delete process.env.AGENT_PORTAL_MEMORY_ROOT;
      else process.env.AGENT_PORTAL_MEMORY_ROOT = oldMemoryRoot;
      await fs.rm(tmpDir, { recursive: true, force: true });
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('POST /api/agent-portal/open-library/install rejects non-public targets', async () => {
    let oldOpenLibrary = process.env.AGENT_PORTAL_OPEN_LIBRARY_DIR;
    let oldMemoryRoot = process.env.AGENT_PORTAL_MEMORY_ROOT;
    let { createRoutes } = await import('../../src/node/server/api-routes.js');
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-agent-install-'));
    let libDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-open-library-'));
    process.env.AGENT_PORTAL_OPEN_LIBRARY_DIR = libDir;
    process.env.AGENT_PORTAL_MEMORY_ROOT = path.join(tmpDir, '.agent-portal');
    await fs.mkdir(path.join(libDir, 'skills/code'), { recursive: true });
    await fs.writeFile(path.join(libDir, 'skills/code/example.md'), '# Example\n');
    let unsafeLocalPath = ['# Unsafe', '', ['', 'Users', 'alice', 'private'].join('/')].join('\n');
    await fs.writeFile(path.join(libDir, 'skills/code/unsafe.md'), `${unsafeLocalPath}\n`);

    try {
      let routes = createRoutes(makeRoutes(tmpDir));
      let req = makeReq('POST', '/api/agent-portal/open-library/install', {
        sourcePath: 'skills/code/example.md',
        targetPath: 'messages/example.md',
      });
      let res = makeRes();
      await routes['POST /api/agent-portal/open-library/install'](req, res);

      assert.equal(res.status, 400);
      assert.match(res.json().error, /not editable public|local portal state/);

      let unsafeReq = makeReq('POST', '/api/agent-portal/open-library/install', {
        sourcePath: 'skills/code/unsafe.md',
      });
      let unsafeRes = makeRes();
      await routes['POST /api/agent-portal/open-library/install'](unsafeReq, unsafeRes);

      assert.equal(unsafeRes.status, 400);
      assert.match(unsafeRes.json().error, /local home path|secrets or local paths/);
    } finally {
      if (oldOpenLibrary === undefined) delete process.env.AGENT_PORTAL_OPEN_LIBRARY_DIR;
      else process.env.AGENT_PORTAL_OPEN_LIBRARY_DIR = oldOpenLibrary;
      if (oldMemoryRoot === undefined) delete process.env.AGENT_PORTAL_MEMORY_ROOT;
      else process.env.AGENT_PORTAL_MEMORY_ROOT = oldMemoryRoot;
      await fs.rm(tmpDir, { recursive: true, force: true });
      await fs.rm(libDir, { recursive: true, force: true });
    }
  });

  it('POST /api/agent-portal/open-library/install rejects source symlinks that escape the library root', async () => {
    let oldOpenLibrary = process.env.AGENT_PORTAL_OPEN_LIBRARY_DIR;
    let oldMemoryRoot = process.env.AGENT_PORTAL_MEMORY_ROOT;
    let { createRoutes } = await import('../../src/node/server/api-routes.js');
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-agent-install-symlink-'));
    let libDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-open-library-symlink-'));
    let outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-open-library-outside-'));
    process.env.AGENT_PORTAL_OPEN_LIBRARY_DIR = libDir;
    process.env.AGENT_PORTAL_MEMORY_ROOT = path.join(tmpDir, '.agent-portal');
    await fs.mkdir(path.join(libDir, 'skills/code'), { recursive: true });
    await fs.writeFile(path.join(outsideDir, 'secret.md'), '# secret\n');
    await fs.symlink(path.join(outsideDir, 'secret.md'), path.join(libDir, 'skills/code/leak.md'));

    try {
      let routes = createRoutes(makeRoutes(tmpDir));
      let req = makeReq('POST', '/api/agent-portal/open-library/install', {
        sourcePath: 'skills/code/leak.md',
      });
      let res = makeRes();
      await routes['POST /api/agent-portal/open-library/install'](req, res);

      assert.equal(res.status, 400);
      assert.match(res.json().error, /must stay inside configured root/);
    } finally {
      if (oldOpenLibrary === undefined) delete process.env.AGENT_PORTAL_OPEN_LIBRARY_DIR;
      else process.env.AGENT_PORTAL_OPEN_LIBRARY_DIR = oldOpenLibrary;
      if (oldMemoryRoot === undefined) delete process.env.AGENT_PORTAL_MEMORY_ROOT;
      else process.env.AGENT_PORTAL_MEMORY_ROOT = oldMemoryRoot;
      await fs.rm(tmpDir, { recursive: true, force: true });
      await fs.rm(libDir, { recursive: true, force: true });
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('GET /api/project-graph-metadata returns missing sidecar metadata', async () => {
    let { createRoutes } = await import('../../src/node/server/api-routes.js');
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-graph-metadata-'));
    let routes = createRoutes(makeRoutes(tmpDir));
    let req = makeReq('GET', '/api/project-graph-metadata');
    let res = makeRes();

    await routes['GET /api/project-graph-metadata'](req, res);

    assert.equal(res.status, 200);
    assert.deepEqual(res.json(), {
      ok: true,
      found: false,
      path: path.join(tmpDir, '.portal', 'project-graph.json'),
      metadata: { version: 1 },
    });
  });

  it('POST /api/project-graph-metadata validates and writes normalized metadata', async () => {
    let { createRoutes } = await import('../../src/node/server/api-routes.js');
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-graph-metadata-'));
    let routes = createRoutes(makeRoutes(tmpDir));
    let metadata = {
      version: 1,
      clusters: [
        { label: 'Web UI', color: '#7cc7ff', paths: ['web/'] },
      ],
    };
    let postReq = makeReq('POST', '/api/project-graph-metadata', { metadata });
    let postRes = makeRes();

    await routes['POST /api/project-graph-metadata'](postReq, postRes);

    assert.equal(postRes.status, 200);
    assert.equal(postRes.json().metadata.clusters[0].id, 'web-ui');

    let written = JSON.parse(await fs.readFile(path.join(tmpDir, '.portal', 'project-graph.json'), 'utf8'));
    assert.equal(written.clusters[0].id, 'web-ui');

    let getReq = makeReq('GET', '/api/project-graph-metadata');
    let getRes = makeRes();
    await routes['GET /api/project-graph-metadata'](getReq, getRes);
    assert.equal(getRes.json().found, true);
    assert.equal(getRes.json().metadata.clusters[0].label, 'Web UI');
  });

  it('POST /api/project-graph-metadata accepts MCP-compatible singular match fields', async () => {
    let { createRoutes } = await import('../../src/node/server/api-routes.js');
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-graph-metadata-'));
    let routes = createRoutes(makeRoutes(tmpDir));
    let req = makeReq('POST', '/api/project-graph-metadata', {
      metadata: { clusters: [{ label: 'Web UI', path: 'web/' }] },
    });
    let res = makeRes();

    await routes['POST /api/project-graph-metadata'](req, res);

    assert.equal(res.status, 200);
    assert.deepEqual(res.json().metadata.clusters[0].paths, ['web/']);
  });

  it('POST /api/project-graph-metadata writes normalized stories', async () => {
    let { createRoutes } = await import('../../src/node/server/api-routes.js');
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-graph-metadata-'));
    let routes = createRoutes(makeRoutes(tmpDir));
    let req = makeReq('POST', '/api/project-graph-metadata', {
      metadata: {
        stories: [
          {
            title: 'Compact Flow',
            beats: [
              {
                title: 'UI Request',
                description: 'Browser requests compact context.',
                cluster: 'web-dashboard',
                path: 'web/app.js',
                nodes: ['web/app.js'],
              },
            ],
          },
        ],
      },
    });
    let res = makeRes();

    await routes['POST /api/project-graph-metadata'](req, res);

    assert.equal(res.status, 200);
    assert.deepEqual(res.json().metadata.stories[0].beats[0], {
      id: 'ui-request',
      label: 'UI Request',
      narrative: 'Browser requests compact context.',
      nodes: ['web/app.js'],
      edges: [],
      clusterId: 'web-dashboard',
      focusPath: 'web/app.js',
    });
  });

  it('POST /api/project-graph-metadata rejects invalid story beats', async () => {
    let { createRoutes } = await import('../../src/node/server/api-routes.js');
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-graph-metadata-'));
    let routes = createRoutes(makeRoutes(tmpDir));
    let req = makeReq('POST', '/api/project-graph-metadata', {
      metadata: {
        stories: [
          {
            label: 'Bad Flow',
            beats: [{ label: 'Bad Beat', nodes: [42] }],
          },
        ],
      },
    });
    let res = makeRes();

    await routes['POST /api/project-graph-metadata'](req, res);

    assert.equal(res.status, 400);
    assert.match(res.json().error, /beats\[0\]\.nodes must be an array/);
  });

  it('POST /api/project-graph-metadata rejects invalid cluster definitions', async () => {
    let { createRoutes } = await import('../../src/node/server/api-routes.js');
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-graph-metadata-'));
    let routes = createRoutes(makeRoutes(tmpDir));
    let req = makeReq('POST', '/api/project-graph-metadata', {
      metadata: { clusters: [{ label: 'Missing Paths' }] },
    });
    let res = makeRes();

    await routes['POST /api/project-graph-metadata'](req, res);

    assert.equal(res.status, 400);
    assert.match(res.json().error, /must define at least one path/);
  });

  it('POST /api/project-graph-metadata rejects non-root project paths', async () => {
    let { createRoutes } = await import('../../src/node/server/api-routes.js');
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-graph-metadata-'));
    let nestedDir = path.join(tmpDir, 'packages', 'project-graph-mcp');
    let routes = createRoutes(makeRoutes(tmpDir));
    let req = makeReq('POST', '/api/project-graph-metadata', {
      projectPath: nestedDir,
      metadata: { clusters: [{ label: 'Nested', paths: ['src/'] }] },
    });
    let res = makeRes();

    await routes['POST /api/project-graph-metadata'](req, res);

    assert.equal(res.status, 400);
    assert.match(res.json().error, /projectPath must match/);
    await assert.rejects(
      fs.readFile(path.join(nestedDir, '.portal', 'project-graph.json'), 'utf8'),
      /ENOENT/,
    );
  });

  it('GET /api/project-graph-metadata rejects non-root projectPath query', async () => {
    let { createRoutes } = await import('../../src/node/server/api-routes.js');
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-graph-metadata-'));
    let nestedDir = path.join(tmpDir, 'packages', 'project-graph-mcp');
    let routes = createRoutes(makeRoutes(tmpDir));
    let req = makeReq(
      'GET',
      `/api/project-graph-metadata?projectPath=${encodeURIComponent(nestedDir)}`,
    );
    let res = makeRes();

    await routes['GET /api/project-graph-metadata'](req, res);

    assert.equal(res.status, 400);
    assert.match(res.json().error, /projectPath must match/);
  });

  it('GET /api/project-graph-metadata accepts root path query with trailing slash', async () => {
    let { createRoutes } = await import('../../src/node/server/api-routes.js');
    let tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-graph-metadata-'));
    let routes = createRoutes(makeRoutes(tmpDir));
    let req = makeReq(
      'GET',
      `/api/project-graph-metadata?path=${encodeURIComponent(`${tmpDir}/`)}`,
    );
    let res = makeRes();

    await routes['GET /api/project-graph-metadata'](req, res);

    assert.equal(res.status, 200);
    assert.equal(res.json().path, path.join(tmpDir, '.portal', 'project-graph.json'));
  });
});
