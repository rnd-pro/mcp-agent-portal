import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createArtifactRoutes } from '../../src/node/server/routes/artifact-routes.js';

const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const SHEET_ID = 'sheet_1234567890';

describe('results of agent tasks', () => {
  let root;
  let state;
  let routes;
  let server;
  let base;

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'artifacts-')));
    fs.mkdirSync(path.join(root, 'shop'));
    state = {
      workflowCards: {},
      workflowRuns: {},
      reviewSets: {},
    };
    let stateGraph = {
      get: name => state[name],
      getSettings: () => ({
        projectsRoot: root,
      }),
      getProjectHistory: () => [
        {
          id: 'p1',
          path: path.join(root, 'shop'),
        },
      ],
    };
    routes = createArtifactRoutes({
      stateGraph,
      projectRoot: path.join(root, 'shop'),
    });
    server = http.createServer((req, res) => {
      let handler = routes[`${req.method} ${new URL(req.url, 'http://localhost').pathname}`];
      if (handler) handler(req, res);
      else res.writeHead(404).end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, {
      recursive: true,
      force: true,
    });
  });

  function write(file, body) {
    fs.mkdirSync(path.dirname(file), {
      recursive: true,
    });
    fs.writeFileSync(file, body);
    return crypto.createHash('sha256').update(body).digest('hex');
  }

  function addCard(id, metadata = {}, fields = {}) {
    state.workflowCards[id] = {
      id,
      title: `Card ${id}`,
      projectId: 'p1',
      metadata,
      ...fields,
    };
  }

  function keep(cardId, files, dir = path.join(root, '.agent-workspaces/artifacts/shop', cardId)) {
    addCard(cardId, {
      outputs: {
        dir,
        files: Object.entries(files).map(([name, body]) => ({
          path: name,
          sha256: write(path.join(dir, name), body),
        })),
        runId: 'run-1',
        auditRunId: 'run-2',
        keptAt: 5000,
      },
    });
    return dir;
  }

  async function list(query = '') {
    let answer = await (await fetch(`${base}/api/artifacts${query}`)).json();
    assert.equal(answer.ok, true, JSON.stringify(answer));
    return answer.artifacts;
  }

  function open({ cardId, id }, extra = '') {
    return fetch(`${base}/api/artifacts/content?cardId=${cardId}&id=${id}${extra}`);
  }

  it('lists a kept file with its origin, size and access, and no path of this Mac', async () => {
    keep('a', {
      'tmp/report.md': 'findings\n',
    });
    state.workflowRuns['run-2'] = {
      id: 'run-2',
      cardId: 'a',
      auditRevision: {
        artifactRevision: 'abc123',
      },
    };
    let [artifact, ...rest] = await list();
    assert.deepEqual(rest, []);
    assert.partialDeepStrictEqual(artifact, {
      kind: 'file',
      label: 'report.md',
      cardId: 'a',
      cardTitle: 'Card a',
      taskId: 'a',
      runId: 'run-1',
      revision: 'abc123',
      size: 9,
      at: 5000,
      access: 'local',
      temporary: false,
      missing: false,
    });
    assert.equal(JSON.stringify(artifact).includes(root), false);
    assert.equal(await (await open(artifact)).text(), 'findings\n');
  });

  it('reads files that an earlier version kept inside the repository', async () => {
    keep('a', {
      'report.md': 'old\n',
    }, path.join(root, 'shop/.agent-portal-worktrees/evidence/a'));
    let [artifact] = await list();
    assert.equal(artifact.missing, false);
    assert.equal(await (await open(artifact)).text(), 'old\n');
  });

  it('lists remote results with the access their record gives', async () => {
    addCard('top', {
      tracker: {
        sourceId: `google-sheets:${SHEET_ID}/Sheet1`,
        taskId: 'task-1',
        taskNumber: '42',
      },
    });
    addCard('part', {
      rootCardId: 'top',
      publication: {
        commits: [
          {
            sha: 'f'.repeat(40),
            subject: 'feat(shop): add cart',
            at: 10,
          },
        ],
        preview: {
          state: 'published',
          link: 'https://site.example/p/abc/',
          title: 'Cart',
          sourceRevision: 'rev1',
          publishedAt: 20,
        },
      },
      resultDocument: {
        documentId: 'doc-1',
      },
      resultDelivery: {
        status: 'delivered',
        revision: '7',
        at: 30,
      },
    }, {
      parentCardId: 'top',
    });
    let artifacts = await list('?cardId=top');
    assert.deepEqual(artifacts.map(({ kind, access }) => [kind, access]), [
      ['document', 'people'],
      ['preview', 'link'],
      ['commit', null],
      ['tracker', 'people'],
    ]);
    assert.ok(artifacts.every(({ taskId, taskNumber }) => taskId === 'top' && taskNumber === '42'));
    assert.deepEqual((await list('?cardId=part')).map(({ kind }) => kind), ['document', 'preview', 'commit']);
    assert.deepEqual(await list('?projectId=other'), []);
  });

  it('hides a preview from the request to remove it until a later publication', async () => {
    let preview = {
      state: 'not_confirmed',
      link: 'https://previews.example/p/a/',
      publishedAt: 20,
      removalRequestedAt: 30,
    };
    addCard('a', {
      publication: {
        preview,
      },
    });
    assert.deepEqual(await list(), []);

    Object.assign(preview, {
      state: 'published',
      publishedAt: 40,
      removalRequestedAt: null,
    });
    assert.equal((await list()).length, 1);
  });

  it('answers without a body when the list has not changed', async () => {
    keep('a', {
      'report.md': 'text',
    });
    let first = await fetch(`${base}/api/artifacts`);
    let ask = () => fetch(`${base}/api/artifacts`, {
      headers: {
        'If-None-Match': first.headers.get('etag'),
      },
    });
    let same = await ask();
    assert.equal(same.status, 304);
    assert.equal(await same.text(), '');

    fs.rmSync(path.join(root, '.agent-workspaces/artifacts/shop/a/report.md'));
    assert.equal((await ask()).status, 200);
  });

  it('leaves out a removed preview, a document without a confirmed delivery and a label with a secret', async () => {
    addCard('a', {
      publication: {
        preview: {
          state: 'removed',
          link: null,
          publishedAt: 20,
          removedAt: 30,
        },
        commits: [
          {
            sha: 'e'.repeat(40),
            subject: `fix: drop ghp_${'a1B2'.repeat(9)}`,
          },
        ],
      },
      resultDocument: {
        documentId: 'private-doc',
      },
      resultDelivery: {
        status: 'failed',
      },
    });
    let artifacts = await list();
    assert.deepEqual(artifacts.map(({ kind, label }) => [kind, label]), [['commit', null]]);
  });

  it('marks a file of the worktree as temporary, and earlier deliveries as earlier', async () => {
    let dir = keep('a', {
      'report.md': 'one\n',
    });
    let { outputs } = state.workflowCards.a.metadata;
    let worktree = path.join(root, 'shop/.agent-portal-worktrees/a');
    write(path.join(worktree, 'tmp/next.md'), 'two\n');
    write(path.join(worktree, 'tmp/token.txt'), `ghp_${'a1B2'.repeat(9)}`);
    addCard('a', {
      worktree: {
        path: worktree,
      },
      outputs: {
        paths: ['tmp/next.md', 'tmp/token.txt'],
        runId: 'run-3',
        earlier: [outputs],
      },
    });
    let artifacts = await list();
    let byLabel = Object.fromEntries(artifacts.map(artifact => [artifact.label, artifact]));
    assert.partialDeepStrictEqual(byLabel['next.md'], {
      temporary: true,
      earlier: false,
    });
    assert.partialDeepStrictEqual(byLabel['report.md'], {
      temporary: false,
      earlier: true,
    });
    assert.equal(await (await open(byLabel['next.md'])).text(), 'two\n');
    assert.equal((await open(byLabel['token.txt'])).status, 404, 'a file with a secret is not sent');
    fs.rmSync(dir, {
      recursive: true,
    });
    assert.equal((await list()).find(({ label }) => label === 'report.md').missing, true);
  });

  it('sends no file outside the allowed folders, behind a link, changed or not in the list', async () => {
    let secret = path.join(root, 'elsewhere/secret.md');
    write(secret, 'private');
    keep('outside', {
      'secret.md': 'private',
    }, path.dirname(secret));
    keep('climbing', {
      '../../../../elsewhere/secret.md': 'private',
    });
    let linked = keep('linked', {
      'secret.md': 'private',
    });
    fs.rmSync(linked, {
      recursive: true,
    });
    fs.symlinkSync(path.dirname(secret), linked);
    let changed = keep('changed', {
      'report.md': 'audited',
    });
    fs.writeFileSync(path.join(changed, 'report.md'), 'other');
    let artifacts = await list();
    assert.equal(artifacts.length, 4);
    for (let artifact of artifacts) assert.equal((await open(artifact)).status, 404, artifact.cardId);
    assert.equal(artifacts.find(({ cardId }) => cardId === 'outside').missing, true);
    assert.equal((await open({ cardId: 'changed', id: '../report.md' })).status, 404);
    assert.equal((await open({ cardId: '__proto__', id: 'x' })).status, 404);
  });

  it('never lets a file run in the origin of the app', async () => {
    keep('a', {
      'page.html': '<script>alert(1)</script>',
      'code.js': 'alert(1)',
      'drawing.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      'shot.png': PIXEL,
      'data.bin': Buffer.from([0, 1, 2]),
    });
    let headers = {};
    for (let artifact of await list()) headers[artifact.label] = (await open(artifact)).headers;
    assert.match(headers['page.html'].get('content-type'), /^text\/plain/);
    assert.match(headers['code.js'].get('content-type'), /^text\/plain/);
    assert.equal(headers['drawing.svg'].get('content-type'), 'image/svg+xml');
    assert.equal(headers['shot.png'].get('content-type'), 'image/png');
    assert.match(headers['data.bin'].get('content-disposition'), /^attachment/);
    for (let sent of Object.values(headers)) {
      assert.match(sent.get('content-security-policy'), /^sandbox; default-src 'none'/);
      assert.equal(sent.get('x-content-type-options'), 'nosniff');
    }
    let [artifact] = await list();
    assert.match((await open(artifact, '&download')).headers.get('content-disposition'), /^attachment/);
  });

  it('answers only a person at this Portal', async () => {
    for (let route of ['GET /api/artifacts', 'GET /api/artifacts/content', 'GET /api/image']) {
      let status = null;
      await routes[route]({
        url: route.slice(4),
        headers: {},
        socket: {
          remoteAddress: '192.0.2.10',
        },
      }, {
        writeHead: (code) => {
          status = code;
        },
        end: () => {},
      });
      assert.equal(status, 403, route);
    }
  });

  it('sends an image of a project and nothing else of it', async () => {
    let project = path.join(root, 'shop');
    write(path.join(project, 'docs/img/a.png'), PIXEL);
    write(path.join(project, 'notes.md'), 'private');
    write(path.join(project, '.private/b.png'), PIXEL);
    write(path.join(root, 'outside.png'), PIXEL);
    fs.symlinkSync(path.join(root, 'outside.png'), path.join(project, 'link.png'));
    let image = (name, projectId = 'p1') => fetch(`${base}/api/image?projectId=${projectId}&path=${encodeURIComponent(name)}`);
    let sent = await image('docs/img/a.png');
    assert.equal(sent.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await sent.arrayBuffer()), PIXEL);
    assert.equal((await image('docs/../docs/img/a.png')).status, 200);
    assert.equal((await fetch(`${base}/api/image?path=docs/img/a.png`)).status, 200);
    for (let name of ['notes.md', '.private/b.png', '../outside.png', 'link.png', path.join(root, 'outside.png'), 'none.png', '']) {
      assert.equal((await image(name)).status, 404, name);
    }
    assert.equal((await image('docs/img/a.png', 'unknown')).status, 400);
  });
});
