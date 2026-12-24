import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { reportDisplacedWrite } from '../../src/node/tracker-queue/displaced-writes.js';
import { createJsonFileTaskSource, registerTaskSourceType } from '../../src/node/tracker-queue/task-sources.js';
import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';
import { trackerBudget } from './fixtures/tracker-host.js';
import * as plugin from '../../src/node/plugins/tracker-queue/index.js';
import { createTrackerQueueRoutes } from '../../src/node/server/routes/tracker-queue-routes.js';

const PAUSE_ROUTE = 'POST /api/tracker-queue/pause';
const RESUME_ROUTE = 'POST /api/tracker-queue/resume';
const RESTORE_ROUTE = 'POST /api/tracker-queue/restore';

function fakeDispatcher(statuses = new Map()) {
  return {
    statuses,
    async start(task) {
      statuses.set(`session-${task.taskId}`, 'running');
      return {
        sessionId: `session-${task.taskId}`,
      };
    },
    async status(sessionId) {
      return statuses.get(sessionId) ?? 'unknown';
    },
  };
}

function fakeResponse() {
  return {
    statusCode: null,
    body: null,
    writeHead(status) {
      this.statusCode = status;
    },
    end(body) {
      this.body = JSON.parse(body);
    },
  };
}

function request(site) {
  return {
    socket: {
      remoteAddress: '127.0.0.1',
    },
    headers: site ? { 'sec-fetch-site': site } : {},
  };
}

async function waitFor(predicate, attempts = 100) {
  for (let attempt = 0; attempt < attempts && !predicate(); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

describe('tracker queue owner pause', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-owner-pause-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  function writeRows(rows) {
    let filePath = path.join(tmpDir, 'tasks.json');
    fs.writeFileSync(filePath, JSON.stringify(rows));
    return filePath;
  }

  function readRows(filePath) {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  }

  function queueFor(filePath, held, statuses = new Map(), overrides = {}) {
    return createTrackerQueue({
      readBudget: trackerBudget,
      concurrency: 1,
      source: createJsonFileTaskSource({
        path: filePath,
      }),
      dispatcher: fakeDispatcher(statuses),
      workerId: 'worker-1',
      installationId: 'inst-a',
      stateDir: path.join(tmpDir, 'state'),
      settleMs: 40,
      maxWriteLagMs: 20,
      donePatch: {
        status: 'Done',
      },
      claimsHeld: () => held.value,
      ...overrides,
    });
  }

  it('holds new claims while held, lets a running task finish, and claims the ready row after release', async () => {
    let filePath = writeRows([
      {
        id: 'OPS-1',
        title: 'First',
        assignee: 'worker-1',
        status: 'To do',
      },
      {
        id: 'OPS-2',
        title: 'Second',
        assignee: 'worker-1',
        status: 'To do',
      },
    ]);
    let held = {
      value: false,
    };
    let statuses = new Map();
    let queue = queueFor(filePath, held, statuses);

    let first = await queue.poll();
    assert.deepEqual(first.claimed.map(item => item.taskId), ['OPS-1']);

    held.value = true;
    statuses.set('session-OPS-1', 'done');
    let paused = await queue.poll();
    assert.deepEqual(paused.finished.map(item => [item.taskId, item.state]), [['OPS-1', 'done']]);
    assert.equal(paused.claimed.length, 0, 'no ready row is claimed while held');
    let rows = readRows(filePath);
    assert.equal(rows[0].status, 'Done', 'the running task writes its result while held');
    assert.equal(rows[1].claim, undefined, 'the ready row keeps no claim while held');
    assert.equal(rows[1].session, undefined);

    held.value = false;
    let resumed = await queue.poll();
    assert.deepEqual(resumed.claimed.map(item => item.taskId), ['OPS-2']);
  });

  it('adopts a claim left from before a restart while paused, and still claims no other ready row', async () => {
    let filePath = writeRows([
      {
        id: 'OPS-1',
        title: 'First',
        assignee: 'worker-1',
        status: 'To do',
      },
      {
        id: 'OPS-2',
        title: 'Second',
        assignee: 'worker-1',
        status: 'To do',
      },
    ]);
    let held = {
      value: false,
    };
    let statuses = new Map();
    await queueFor(filePath, held, statuses).poll();

    let stateDir = path.join(tmpDir, 'state');
    let journalPath = path.join(stateDir, fs.readdirSync(stateDir).find(name => name.endsWith('.json')));
    let journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    let entry = journal.tasks['OPS-1'];
    journal.tasks['OPS-1'] = {
      ...entry,
      state: 'claiming',
      previous: {
        entry: null,
      },
    };
    fs.writeFileSync(journalPath, JSON.stringify(journal));

    held.value = true;
    let restarted = await queueFor(filePath, held, statuses).poll();
    assert.deepEqual(restarted.claimed.map(item => item.taskId), ['OPS-1'], 'the claim from before the restart is adopted while paused');
    assert.equal(readRows(filePath)[0].session, 'session-OPS-1', 'the row keeps the adopted claim');
    assert.equal(readRows(filePath)[1].claim, undefined, 'no ready row is claimed while paused');
    assert.ok(restarted.skipped.some(item => item.taskId === 'OPS-2' && item.reason === 'paused'));
  });

  it('starts the claim a runtime drain left unstarted while the owner pause holds, and still claims no other ready row', async () => {
    let filePath = writeRows([
      {
        id: 'OPS-1',
        title: 'First',
        assignee: 'worker-1',
        status: 'To do',
      },
      {
        id: 'OPS-2',
        title: 'Second',
        assignee: 'worker-1',
        status: 'To do',
      },
    ]);
    let held = {
      value: false,
    };
    let statuses = new Map();
    let draining = false;
    let source = createJsonFileTaskSource({
      path: filePath,
    });
    let drained = await queueFor(filePath, held, statuses, {
      source: {
        ...source,
        async compareAndSet(...args) {
          let won = await source.compareAndSet(...args);
          draining = true;
          return won;
        },
      },
      claimsHeld: () => draining,
      startsHeld: () => draining,
    }).poll();
    assert.deepEqual(drained.claimed, []);
    assert.equal(statuses.size, 0, 'a drain starts nothing');
    let claim = readRows(filePath)[0].claim;
    assert.ok(claim, 'the claim taken as the drain arrived stays on the row');

    held.value = true;
    let restarted = await queueFor(filePath, held, statuses).poll();
    assert.deepEqual(restarted.claimed.map(item => item.taskId), ['OPS-1']);
    assert.equal(readRows(filePath)[0].claim, claim);
    assert.equal(readRows(filePath)[1].claim, undefined, 'no ready row is claimed while paused');
  });
});

describe('tracker queue owner pause on the plugin and its routes', () => {
  let tmpDir;
  let previousStateDir;
  let previousConfigPath;
  let sg;
  let service;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-owner-pause-plugin-'));
    previousStateDir = process.env.PORTAL_STATE_DIR;
    previousConfigPath = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_STATE_DIR = path.join(tmpDir, 'portal');
    process.env.PORTAL_CONFIG_PATH = path.join(tmpDir, 'config', 'agent-portal.json');
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    let now = 1000;
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${now++}`,
      projectRoot: tmpDir,
    });
    service.ensureBoard(DEFAULT_WORKFLOW_BOARD_ID);
  });

  afterEach(async () => {
    await plugin.destroy();
    await sg.flushChatWrites();
    sg.flush();
    if (previousStateDir === undefined) delete process.env.PORTAL_STATE_DIR;
    else process.env.PORTAL_STATE_DIR = previousStateDir;
    if (previousConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = previousConfigPath;
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  function writeRows(rows) {
    let filePath = path.join(tmpDir, 'plugin-tasks.json');
    fs.writeFileSync(filePath, JSON.stringify(rows));
    return filePath;
  }

  function readRows(filePath) {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  }

  function startPlugin(filePath, type = 'json-file') {
    return plugin.init({
      mcpProxy: {
        workflowBoardService: service,
      },
    }, {
      workerId: 'worker-2',
      readBudget: trackerBudget,
      source: {
        type,
        path: filePath,
      },
    });
  }

  it('keeps the owner pause through a restart and a drain release, and claims the row once resumed', async () => {
    let filePath = writeRows([
      {
        id: 'OPS-8',
        title: 'Plugin task',
        assignee: 'someone-else',
      },
    ]);
    await startPlugin(filePath);
    await waitFor(() => plugin.queueStatus().lastPoll);

    await plugin.pauseOwnerIntake();
    assert.ok(plugin.queueStatus().ownerPause, 'the pause is reported');
    assert.ok(fs.existsSync(path.join(tmpDir, 'portal', 'tracker-queue', 'owner-pause.json')), 'the pause is saved');

    writeRows([
      {
        id: 'OPS-8',
        title: 'Plugin task',
        assignee: 'worker-2',
      },
    ]);
    await plugin.destroy();
    await startPlugin(filePath);
    await waitFor(() => plugin.queueStatus().lastPoll);
    assert.ok(plugin.queueStatus().ownerPause, 'the pause survives a restart');
    assert.equal(readRows(filePath)[0].session, undefined, 'a paused queue claims no row after a restart');

    plugin.pauseIntake('runtime drain');
    plugin.resumeIntake();
    assert.ok(plugin.queueStatus().ownerPause, 'a drain release does not resume the owner pause');

    await plugin.resumeOwnerIntake();
    assert.equal(plugin.queueStatus().ownerPause, null);
    assert.equal(fs.existsSync(path.join(tmpDir, 'portal', 'tracker-queue', 'owner-pause.json')), false);
    await waitFor(() => readRows(filePath)[0].session);
    assert.equal(readRows(filePath)[0].session, 'tracker-ops-8', 'resume claims the row without a restart');
  });

  it('claims no row when the plugin stops during a poll while paused', async () => {
    let filePath = writeRows([]);
    let gate = Promise.resolve();
    let reads = 0;
    registerTaskSourceType('gated-json-file', config => {
      let source = createJsonFileTaskSource(config);
      return {
        ...source,
        async listRows() {
          reads += 1;
          await gate;
          return source.listRows();
        },
      };
    });
    await startPlugin(filePath, 'gated-json-file');
    await waitFor(() => plugin.queueStatus().lastPoll);
    plugin.pauseOwnerIntake();
    writeRows([
      {
        id: 'OPS-7',
        title: 'Ready while paused',
        assignee: 'worker-2',
      },
    ]);
    let open;
    gate = new Promise(resolve => {
      open = resolve;
    });
    let before = reads;
    plugin.signedIn();
    await waitFor(() => reads > before);

    await plugin.destroy();
    open();
    await waitFor(() => plugin.queueStatus().lastPoll);
    assert.ok(plugin.queueStatus().lastPoll, 'the poll in flight ended');
    assert.equal(readRows(filePath)[0].claim, undefined);
    assert.equal(readRows(filePath)[0].session, undefined);
  });

  it('shows the last writes that hit another row, without their texts, also after a restart', async (t) => {
    let { mock } = t.mock.method(console, 'error', () => {});
    let sent = [];
    for (let at = 1; at <= 12; at += 1) {
      reportDisplacedWrite({
        stateDir: path.join(tmpDir, 'portal', 'tracker-queue'),
        taskId: 'OPS-1',
        report: {
          message: 'Notification: "a private text"',
          summary: 'row 4, Notification',
          rows: [
            {
              rowKey: '4',
              columns: [
                'Notification',
              ],
            },
          ],
        },
        onAlert: alert => sent.push(alert),
        now: () => at,
      });
    }
    let file = path.join(tmpDir, 'portal', 'tracker-queue', 'displaced-writes.json');
    fs.writeFileSync(file, JSON.stringify([null, 'x', { at: 13 }, ...JSON.parse(fs.readFileSync(file, 'utf8'))]));
    await startPlugin(writeRows([]));

    let { displacedWrites } = plugin.queueStatus();
    assert.deepEqual(displacedWrites.map(entry => entry.at), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    assert.deepEqual(displacedWrites.at(-1), {
      at: 12,
      taskId: 'OPS-1',
      rowKey: '4',
      columns: [
        'Notification',
      ],
    });
    assert.ok(!JSON.stringify([plugin.queueStatus(), sent]).includes('a private text'));
    assert.match(mock.calls[0].arguments[0], /a private text/);
  });

  it('refuses to start when the saved pause cannot be read, and claims nothing', async () => {
    let filePath = writeRows([
      {
        id: 'OPS-9',
        title: 'Unclaimed',
        assignee: 'worker-2',
      },
    ]);
    let pauseDir = path.join(tmpDir, 'portal', 'tracker-queue');
    fs.mkdirSync(pauseDir, {
      recursive: true,
    });
    fs.writeFileSync(path.join(pauseDir, 'owner-pause.json'), '{"since": ');

    await assert.rejects(startPlugin(filePath), /owner pause/);
    assert.equal(plugin.queueStatus().running, false);
    assert.equal(readRows(filePath)[0].session, undefined);
  });

  it('answers the pause and resume routes only from the portal page on this machine, and 409 without a queue', async () => {
    let routes = createTrackerQueueRoutes();

    let noQueue = fakeResponse();
    await routes[PAUSE_ROUTE](request('same-origin'), noQueue);
    assert.equal(noQueue.statusCode, 409);

    await startPlugin(writeRows([]));
    await waitFor(() => plugin.queueStatus().lastPoll);

    let crossSite = fakeResponse();
    routes[PAUSE_ROUTE](request('cross-site'), crossSite);
    assert.equal(crossSite.statusCode, 403);
    assert.equal(plugin.queueStatus().ownerPause, null);

    let paused = fakeResponse();
    routes[PAUSE_ROUTE](request('same-origin'), paused);
    assert.equal(paused.statusCode, 200);
    assert.ok(paused.body.queue.ownerPause);

    let resumed = fakeResponse();
    routes[RESUME_ROUTE](request('same-origin'), resumed);
    assert.equal(resumed.statusCode, 200);
    assert.equal(resumed.body.queue.ownerPause, null);
  });

  it('restores an archived row only for the portal page on this machine', async () => {
    let restore = createTrackerQueueRoutes()[RESTORE_ROUTE];
    async function answer(site) {
      let { socket, headers } = request(site);
      let req = Object.assign(Readable.from(['{"taskId":"T-1"}']), {
        socket,
        headers: {
          ...headers,
          'content-type': 'application/json',
        },
      });
      let res = fakeResponse();
      await restore(req, res);
      return res;
    }
    assert.equal((await answer('same-origin')).statusCode, 409);
    await startPlugin(writeRows([]));
    await waitFor(() => plugin.queueStatus().lastPoll);
    assert.equal((await answer('cross-site')).statusCode, 403);
    assert.equal((await answer()).statusCode, 403, 'a program without a page');
    let { statusCode, body } = await answer('same-origin');
    assert.equal(statusCode, 409);
    assert.deepEqual(body, {
      ok: false,
      reason: 'archive_unsupported',
    });
  });
});
