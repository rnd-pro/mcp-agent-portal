import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-portal-project-root-'));
process.env.PORTAL_CONFIG_PATH = path.join(tmpDir, 'agent-portal.json');
process.env.PORTAL_STATE_DIR = path.join(tmpDir, 'state');
process.env.PORTAL_STATE_PATH = path.join(tmpDir, 'state', 'state.json');
process.env.PORTAL_WAL_PATH = path.join(tmpDir, 'state', 'state.wal');
process.env.PORTAL_CHATS_DIR = path.join(tmpDir, 'state', 'chats');

let { getStateGraph } = await import('../../src/node/state-graph.js');
let { createSettingsRoutes } = await import('../../src/node/server/routes/settings-routes.js');
let { createProjectRootRoutes, validateProjectsRoot, resolvePickerStart } = await import('../../src/node/server/routes/project-root-routes.js');
let { createProjectRoutes } = await import('../../src/node/server/api-routes-projects.js');
let { resumeChatTool } = await import('../../src/node/proxy/mcp-multiplexer.js');

let projectsRoot = path.join(tmpDir, 'projects');
let alphaDir = path.join(projectsRoot, 'alpha');
let betaDir = path.join(projectsRoot, 'beta');
fs.mkdirSync(alphaDir, {
  recursive: true,
});
fs.mkdirSync(betaDir, {
  recursive: true,
});
let plainFile = path.join(tmpDir, 'not-a-folder.txt');
fs.writeFileSync(plainFile, 'x');

after(async () => {
  let sg = getStateGraph();
  await sg.flushChatWrites();
  sg.flush();
  fs.rmSync(tmpDir, {
    recursive: true,
    force: true,
  });
});

/**
 * @param {string} method
 * @param {string} url
 * @param {any} [body]
 * @param {{ headers?: Record<string, string>, remoteAddress?: string }} [opts]
 */
function makeReq(method, url, body, opts = {}) {
  let req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = {
    'content-type': 'application/json',
    ...(opts.headers || {}),
  };
  req.socket = {
    remoteAddress: opts.remoteAddress || '127.0.0.1',
  };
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

/**
 * @param {Record<string, Function>} routes
 * @param {string} key
 * @param {any} [body]
 * @param {object} [opts]
 */
async function call(routes, key, body, opts) {
  let [method, url] = key.split(' ');
  let res = makeRes();
  await routes[key](makeReq(method, url, body, opts), res);
  return res;
}

describe('projects root setting', () => {
  it('accepts an existing absolute folder and normalizes it', () => {
    assert.equal(validateProjectsRoot(`${projectsRoot}/`), projectsRoot);
    assert.equal(validateProjectsRoot(`  ${projectsRoot}  `), projectsRoot);
    assert.equal(validateProjectsRoot(''), null);
    assert.equal(validateProjectsRoot(null), null);
  });

  it('rejects relative, missing and non-folder paths', () => {
    assert.throws(() => validateProjectsRoot('projects'), /absolute/);
    assert.throws(() => validateProjectsRoot(path.join(tmpDir, 'missing')), /does not exist/);
    assert.throws(() => validateProjectsRoot(plainFile), /not a directory/);
    assert.throws(() => validateProjectsRoot(42), /path string/);
  });

  it('is saved through the global settings and survives other settings writes', async () => {
    let routes = createSettingsRoutes();
    let saved = await call(routes, 'POST /api/settings', {
      projectsRoot: `${projectsRoot}/`,
    });
    assert.equal(saved.status, 200);
    let other = await call(routes, 'POST /api/settings', {
      telegramChatId: '-100',
    });
    assert.equal(other.status, 200);
    let read = await call(routes, 'GET /api/settings');
    assert.equal(read.json().projectsRoot, projectsRoot);
  });

  it('refuses an invalid root and keeps the saved one', async () => {
    let routes = createSettingsRoutes();
    let refused = await call(routes, 'POST /api/settings', {
      projectsRoot: 'relative/projects',
    });
    assert.equal(refused.status, 400);
    assert.match(refused.json().error, /absolute/);
    assert.equal(getStateGraph().getSettings().projectsRoot, projectsRoot);
  });
});

describe('projects root folder picker', () => {
  it('starts at the requested folder, else the root, else home', () => {
    assert.equal(resolvePickerStart(betaDir, projectsRoot), betaDir);
    assert.equal(resolvePickerStart(path.join(tmpDir, 'missing'), projectsRoot), projectsRoot);
    assert.equal(resolvePickerStart('', null), os.homedir());
  });

  it('opens the dialog at the configured root and the chosen folder opens as a project tab', async () => {
    let starts = [];
    let pickerRoutes = createProjectRootRoutes({
      folderDialog: {
        supported: true,
        choose: async (startDir) => {
          starts.push(startDir);
          return `${alphaDir}/`;
        },
      },
    });
    let picked = await call(pickerRoutes, 'POST /api/projects/choose-folder', {}, {
      headers: {
        'sec-fetch-site': 'same-origin',
      },
    });
    assert.equal(picked.status, 200);
    assert.deepEqual(starts, [
      projectsRoot,
    ]);
    assert.equal(picked.json().path, alphaDir);

    let projectRoutes = createProjectRoutes();
    let opened = await call(projectRoutes, 'POST /api/projects/open', {
      name: path.basename(picked.json().path),
      path: picked.json().path,
    });
    assert.equal(opened.status, 200);
    let history = (await call(projectRoutes, 'GET /api/projects/history')).json();
    let project = history.projects.find((item) => item.id === opened.json().id);
    assert.equal(project.path, alphaDir);
    assert.equal(project.name, 'alpha');
    assert.ok(history.activeIds.includes(opened.json().id));
  });

  it('reports a cancelled dialog as no folder', async () => {
    let routes = createProjectRootRoutes({
      folderDialog: {
        supported: true,
        choose: async () => null,
      },
    });
    let res = await call(routes, 'POST /api/projects/choose-folder', {});
    assert.equal(res.status, 200);
    assert.equal(res.json().path, null);
  });

  it('refuses remote and cross-site callers without opening the dialog', async () => {
    let opened = 0;
    let routes = createProjectRootRoutes({
      folderDialog: {
        supported: true,
        choose: async () => {
          opened += 1;
          return alphaDir;
        },
      },
    });
    let remote = await call(routes, 'POST /api/projects/choose-folder', {}, {
      remoteAddress: '192.168.1.20',
    });
    assert.equal(remote.status, 403);
    let crossSite = await call(routes, 'POST /api/projects/choose-folder', {}, {
      headers: {
        'sec-fetch-site': 'cross-site',
      },
    });
    assert.equal(crossSite.status, 403);
    let foreignOrigin = await call(routes, 'POST /api/projects/choose-folder', {}, {
      headers: {
        origin: 'https://example.com',
      },
    });
    assert.equal(foreignOrigin.status, 403);
    let formPost = await call(routes, 'POST /api/projects/choose-folder', {}, {
      headers: {
        'content-type': 'text/plain',
      },
    });
    assert.equal(formPost.status, 403);
    assert.equal(opened, 0);
  });

  it('reports a missing native dialog and a dialog already open', async () => {
    let unsupported = createProjectRootRoutes({
      folderDialog: {
        supported: false,
        choose: async () => alphaDir,
      },
    });
    let none = await call(unsupported, 'POST /api/projects/choose-folder', {});
    assert.equal(none.status, 501);
    assert.equal(none.json().error, 'unsupported');

    let release = null;
    let routes = createProjectRootRoutes({
      folderDialog: {
        supported: true,
        choose: () => new Promise((resolve) => {
          release = resolve;
        }),
      },
    });
    let first = call(routes, 'POST /api/projects/choose-folder', {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    let second = await call(routes, 'POST /api/projects/choose-folder', {});
    assert.equal(second.status, 409);
    release(betaDir);
    assert.equal((await first).json().path, betaDir);
  });
});

describe('agents across projects under the root', () => {
  it('a chat opened in one project tab can delegate work to another project', async () => {
    let sg = getStateGraph();
    let alpha = sg.addProject({
      name: 'alpha',
      path: alphaDir,
    }, 'test');
    let chat = sg.createChat({
      name: 'Cross-project chat',
      projectId: alpha.id,
    }, 'test');
    let calls = [];
    let proxyManager = {
      stateGraph: sg,
      projectRoot: tmpDir,
      broadcastMonitor() {},
      requestFromChild: async (_server, method, params) => {
        if (method === 'tools/call' && params.name === 'delegate_task') {
          calls.push(params.arguments);
          return {
            content: [
              {
                type: 'text',
                text: `Task ID: task-${calls.length}`,
              },
            ],
          };
        }
        return {
          content: [
            {
              type: 'text',
              text: '{}',
            },
          ],
        };
      },
    };
    await resumeChatTool(proxyManager, {
      chatId: chat.id,
      prompt: 'Work in the tab project',
    });
    await resumeChatTool(proxyManager, {
      chatId: chat.id,
      prompt: 'Work in the sibling project',
      cwd: betaDir,
    });
    assert.equal(calls[0].cwd, alphaDir);
    assert.equal(calls[1].cwd, betaDir);
  });
});
