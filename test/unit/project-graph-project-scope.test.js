import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { resolveProjectScopedToolParams } from '../../src/node/project-graph/project-scoped-args.js';
import { getStateGraph } from '../../src/node/state-graph.js';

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
  return {
    status: null,
    body: '',
    writeHead(status) {
      this.status = status;
    },
    end(body = '') {
      this.body = body;
    },
    json() {
      return JSON.parse(this.body);
    },
  };
}

describe('project-scoped Project Graph calls', () => {
  it('resolves a relative tool path inside the project named by projectId', () => {
    let projects = { p1: '/repos/storefront' };
    let projectDirFor = (id) => {
      if (!projects[id]) throw new Error(`Unknown project: ${id}`);
      return projects[id];
    };

    assert.deepEqual(
      resolveProjectScopedToolParams({ name: 'get_skeleton', arguments: { path: '.', projectId: 'p1' } }, projectDirFor).arguments,
      { path: '/repos/storefront', projectId: 'p1' },
    );
    assert.equal(
      resolveProjectScopedToolParams({ name: 'compact', arguments: { path: 'src/a.js', projectId: 'p1' } }, projectDirFor).arguments.path,
      '/repos/storefront/src/a.js',
    );
    let absolute = { name: 'get_skeleton', arguments: { path: '/other/root', projectId: 'p1' } };
    assert.equal(resolveProjectScopedToolParams(absolute, projectDirFor), absolute);
    let unscoped = { name: 'get_skeleton', arguments: { path: '.' } };
    assert.equal(resolveProjectScopedToolParams(unscoped, projectDirFor), unscoped);
    assert.throws(
      () => resolveProjectScopedToolParams({ name: 'get_skeleton', arguments: { path: '.', projectId: 'missing' } }, projectDirFor),
      /Unknown project: missing/,
    );
  });

  it('POST /api/mcp-call answers a skeleton request sent before the browser knew the project root', async () => {
    let { createRoutes } = await import('../../src/node/server/api-routes.js');
    let projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-graph-scope-'));
    let { id } = getStateGraph().addProject({ name: 'scoped', path: projectDir }, 'test');
    let calls = [];
    let routes = createRoutes({
      proxyManager: {
        servers: new Map(),
        config: {},
        getStatus() { return []; },
        async requestFromChild(serverName, method, params) {
          calls.push({ serverName, method, params });
          return { content: [] };
        },
      },
      projectRoot: os.tmpdir(),
    });
    let call = async (serverName, toolName) => {
      let res = makeRes();
      await routes['POST /api/mcp-call'](makeReq('POST', '/api/mcp-call', {
        serverName,
        method: 'tools/call',
        params: { name: toolName, arguments: { path: '.', projectId: id } },
      }), res);
      return res;
    };

    assert.equal((await call('project-graph', 'get_skeleton')).status, 200);
    assert.equal(calls[0].params.arguments.path, projectDir);
    // Another server's tool keeps its relative path; the browser allow-list admits list_tasks on agent-pool.
    assert.equal((await call('agent-pool', 'list_tasks')).status, 200);
    assert.equal(calls[1].params.arguments.path, '.');
    await fs.rm(projectDir, { recursive: true, force: true });
  });

  it('rechecks tree scope and identity before a conditional reply, including after the child returns', async t => {
    let { createOperationRoutes } = await import('../../src/node/server/routes/operation-routes.js');
    let original = process.env.PORTAL_UI_CYCLE;
    let base = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-tree-scope-'));
    t.after(async () => {
      if (original === undefined) delete process.env.PORTAL_UI_CYCLE;
      else process.env.PORTAL_UI_CYCLE = original;
      await fs.rm(base, { recursive: true, force: true });
    });
    process.env.PORTAL_UI_CYCLE = '1';
    let a = path.join(base, 'a');
    let b = path.join(base, 'b');
    await fs.mkdir(a);
    await fs.mkdir(b);
    let session = 'first';
    let registry = [{ id: 'a', path: a }, { id: 'b', path: b }];
    let stateGraph = { getProjectHistory: () => registry, getSettings: () => ({}) };
    let tree = { s: { files: 1 }, L: { A: 'App' } };
    let calls = 0;
    let onRead = () => {};
    let routes = createOperationRoutes({
      projectRoot: base,
      stateGraph,
      networkAuth: { identityFor: () => session },
      proxyManager: {
        async requestFromChild() {
          calls++;
          onRead();
          return { content: [{ text: JSON.stringify(tree) }] };
        },
      },
    });
    let request = async (treeRevision = '', root = a) => {
      let res = makeRes();
      await routes['POST /api/mcp-call'](makeReq('POST', '/api/mcp-call', {
        serverName: 'project-graph',
        method: 'tools/call',
        params: { name: 'get_skeleton', arguments: { path: root, projectId: 'a' } },
        treeRevision,
      }), res);
      return res;
    };

    let { treeRevision } = (await request()).json();
    assert.ok(treeRevision);
    assert.deepEqual((await request(treeRevision)).json(), { treeRevision, unchanged: true });
    assert.equal(calls, 2);
    assert.equal((await request(treeRevision, b)).status, 403);
    assert.equal(calls, 2);
    tree.L.A = 'Updated';
    let changed = (await request(treeRevision)).json();
    assert.notEqual(changed.treeRevision, treeRevision);
    assert.deepEqual(JSON.parse(changed.content[0].text), tree);
    session = 'second';
    let second = (await request(changed.treeRevision)).json();
    assert.ok(second.content);
    assert.notEqual(second.treeRevision, changed.treeRevision);
    onRead = () => { registry[0].path = b; };
    assert.equal((await request(second.treeRevision)).status, 403);
    registry[0].path = a;
    onRead = () => { session = null; };
    let refused = await request(second.treeRevision);
    assert.equal(refused.status, 403);
    assert.equal(refused.json().content, undefined);
    assert.equal((await request(second.treeRevision)).status, 403);
    assert.equal(calls, 6);
  });

  it('project graph metadata serves the registered project named by projectId and refuses other folders', async () => {
    let { createRoutes } = await import('../../src/node/server/api-routes.js');
    let portalRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-graph-root-'));
    let projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-graph-project-'));
    let strayDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-graph-stray-'));
    let { id } = getStateGraph().addProject({ name: 'registered', path: projectDir }, 'test');
    let routes = createRoutes({
      proxyManager: { servers: new Map(), config: {}, getStatus() { return []; } },
      projectRoot: portalRoot,
    });
    let get = async (query) => {
      let res = makeRes();
      await routes['GET /api/project-graph-metadata'](makeReq('GET', `/api/project-graph-metadata?${new URLSearchParams(query)}`), res);
      return res;
    };
    let post = async (body) => {
      let res = makeRes();
      await routes['POST /api/project-graph-metadata'](makeReq('POST', '/api/project-graph-metadata', {
        ...body,
        metadata: { clusters: [{ label: 'Web UI', paths: ['web/'] }] },
      }), res);
      return res;
    };
    let sidecar = (dir) => path.join(dir, '.portal', 'project-graph.json');

    assert.equal((await post({ projectId: id })).status, 200);
    let written = JSON.parse(await fs.readFile(sidecar(projectDir), 'utf8'));
    assert.equal(written.clusters[0].id, 'web-ui');
    assert.equal((await post({ projectId: id, projectPath: projectDir })).status, 200);

    let found = await get({ projectId: id });
    assert.equal(found.status, 200);
    assert.equal(found.json().found, true);
    assert.equal(found.json().path, sidecar(projectDir));
    assert.equal((await get({ projectId: id, projectPath: projectDir })).status, 200);

    for (let refused of [
      { projectId: id, projectPath: strayDir },
      { projectPath: strayDir },
      { projectPath: projectDir },
    ]) {
      let postRes = await post(refused);
      assert.equal(postRes.status, 400);
      assert.match(postRes.json().error, /projectPath must match/);
      let getRes = await get(refused);
      assert.equal(getRes.status, 400);
      assert.match(getRes.json().error, /projectPath must match/);
    }
    let unknownPost = await post({ projectId: 'missing-project' });
    assert.equal(unknownPost.status, 400);
    assert.match(unknownPost.json().error, /Unknown project/);
    let unknownGet = await get({ projectId: 'missing-project' });
    assert.equal(unknownGet.status, 400);
    assert.match(unknownGet.json().error, /Unknown project/);
    await assert.rejects(fs.readFile(sidecar(strayDir), 'utf8'), /ENOENT/);
    await assert.rejects(fs.readFile(sidecar(portalRoot), 'utf8'), /ENOENT/);

    for (let dir of [portalRoot, projectDir, strayDir]) await fs.rm(dir, { recursive: true, force: true });
  });
});
