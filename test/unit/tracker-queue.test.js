import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createJsonFileTaskSource } from '../../src/node/tracker-queue/task-sources.js';
import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';
import { trackerBudget } from './fixtures/tracker-host.js';
import { formatClaim, parseClaim } from '../../src/node/tracker-queue/tracker-rows.js';
import { createInstallationClock } from './fixtures/fake-google-sheets.js';
import { createRowCheck } from '../../src/node/tracker-queue/row-collisions.js';
import { createTrackerAlert } from '../../src/node/tracker-queue/tracker-alert.js';

// Read and write delays run in the installation that reads or writes (see withInstallationDelays).
function memorySource(records, timing = {}) {
  return {
    id: 'memory:test',
    records,
    delays: {
      read: timing.readDelay ?? (() => 0),
      write: timing.writeDelay ?? (() => 0),
    },
    async listRows() {
      return records.map((record, index) => ({
        rowKey: String(index + 1),
        fields: {
          ...record,
        },
      }));
    },
    async updateRow(rowKey, patch) {
      Object.assign(records[Number(rowKey) - 1], patch);
    },
  };
}

// The source as one installation sees it: its delays wait on that installation's clock, so they move it.
function withInstallationDelays(source, sleep) {
  if (!source.delays) return source;
  return {
    ...source,
    async listRows(...args) {
      await sleep(source.delays.read());
      return source.listRows(...args);
    },
    async updateRow(...args) {
      await sleep(source.delays.write());
      return source.updateRow(...args);
    },
  };
}

function fakeDispatcher(statuses = new Map()) {
  let starts = [];
  return {
    starts,
    statuses,
    async start(task) {
      starts.push(task.taskId);
      statuses.set(`session-${task.taskId}`, statuses.get(`session-${task.taskId}`) ?? 'running');
      return {
        sessionId: `session-${task.taskId}`,
      };
    },
    async status(sessionId) {
      return statuses.get(sessionId) ?? 'unknown';
    },
  };
}

describe('tracker queue', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-queue-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  // Each installation's clock moves only while it waits (the waits still take real time), so a loaded host that
  // stalls the test process between a claim's read and write cannot push the claim past maxWriteLagMs.
  function queueFor(source, overrides = {}) {
    let installationId = overrides.installationId ?? 'inst-a';
    let clock = createInstallationClock();
    return createTrackerQueue({
      readBudget: trackerBudget,
      source: withInstallationDelays(source, clock.sleep),
      dispatcher: overrides.dispatcher ?? fakeDispatcher(),
      workerId: 'worker-1',
      installationId,
      stateDir: path.join(tmpDir, `state-${installationId}`),
      settleMs: 40,
      maxWriteLagMs: 20,
      ...clock,
      ...overrides,
    });
  }

  function writeTaskFile(rows) {
    let filePath = path.join(tmpDir, 'tasks.json');
    fs.writeFileSync(filePath, JSON.stringify(rows));
    return filePath;
  }

  function readTaskFile(filePath) {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  }

  it('refuses a worker id with whitespace, whose claims could never be read back', () => {
    let source = memorySource([]);
    assert.throws(() => queueFor(source, {
      workerId: 'Portal pilot',
    }), /must not contain whitespace/);
    assert.ok(queueFor(source, {
      workerId: 'Portal-pilot',
    }));
  });

  it('claims an assigned task and writes the stable id, claim and session back', async () => {
    let filePath = writeTaskFile([
      {
        title: 'Not mine',
        assignee: 'someone-else',
      },
      {
        title: 'Build the thing',
        assignee: 'Worker-1',
        status: 'To do',
      },
      {
        title: 'Finished',
        assignee: 'worker-1',
        status: 'Done',
      },
    ]);
    let dispatcher = fakeDispatcher();
    let queue = queueFor(createJsonFileTaskSource({
      path: filePath,
    }), {
      dispatcher,
      claimedPatch: {
        status: 'In progress',
      },
    });

    let result = await queue.poll();

    assert.equal(result.claimed.length, 1);
    let row = readTaskFile(filePath)[1];
    assert.match(row.id, /^task-[0-9a-f]{12}$/);
    assert.equal(row.status, 'In progress');
    assert.equal(row.session, `session-${row.id}`);
    assert.equal(parseClaim(row.claim).owner, 'worker-1@inst-a');
    assert.deepEqual(dispatcher.starts, [
      row.id,
    ]);
    assert.equal(readTaskFile(filePath)[0].claim, undefined);
  });

  it('lets exactly one installation win a compare-and-set claim race', async () => {
    let filePath = writeTaskFile([
      {
        id: 'T-1',
        title: 'Contended',
        assignee: 'worker-1',
      },
    ]);
    let dispatchers = [];
    let queues = ['a', 'b', 'c', 'd'].map(name => {
      let dispatcher = fakeDispatcher();
      dispatchers.push(dispatcher);
      return queueFor(createJsonFileTaskSource({
        path: filePath,
      }), {
        installationId: `inst-${name}`,
        dispatcher,
      });
    });

    let results = await Promise.all(queues.map(queue => queue.poll()));

    assert.equal(results.flatMap(result => result.claimed).length, 1);
    assert.equal(dispatchers.flatMap(dispatcher => dispatcher.starts).length, 1);
  });

  it('lets exactly one installation win a timed claim race on a source without compare-and-set', async () => {
    for (let round = 0; round < 10; round += 1) {
      let source = memorySource([
        {
          id: `T-${round}`,
          title: 'Contended',
          assignee: 'worker-1',
        },
      ], {
        readDelay: () => Math.random() * 6,
        writeDelay: () => Math.random() * 6,
      });
      let queues = ['a', 'b', 'c', 'd', 'e'].map(name => queueFor(source, {
        installationId: `inst-${round}-${name}`,
      }));

      let results = await Promise.all(queues.map(queue => queue.poll()));

      let winners = results.flatMap(result => result.claimed);
      assert.equal(winners.length, 1, `round ${round}`);
      assert.equal(parseClaim(source.records[0].claim).owner.split('@')[1], queues
        .find((_, index) => results[index].claimed.length)?.owner.split('@')[1]);
    }
  });

  it('withdraws a claim whose write was too slow to trust', async () => {
    let alerts = [];
    let source = memorySource([
      {
        id: 'T-slow',
        title: 'Slow write',
        assignee: 'worker-1',
      },
    ], {
      writeDelay: () => 30,
    });
    let dispatcher = fakeDispatcher();
    let queue = queueFor(source, {
      dispatcher,
      onAlert: alert => alerts.push(alert),
    });

    let result = await queue.poll();

    assert.deepEqual(result.claimed, []);
    assert.equal(result.skipped[0].reason, 'claim_uncertain');
    assert.equal(source.records[0].claim, '');
    assert.equal(dispatcher.starts.length, 0);
    assert.equal(alerts[0].reason, 'claim_uncertain');
  });

  it('respects a live foreign claim and takes over an expired one', async () => {
    let source = memorySource([
      {
        id: 'T-live',
        title: 'Live claim',
        assignee: 'worker-1',
        claim: formatClaim({
          owner: 'worker-1@other',
          token: 'aa11',
          expiresAt: Date.now() + 60_000,
        }),
      },
      {
        id: 'T-stale',
        title: 'Expired claim',
        assignee: 'worker-1',
        claim: formatClaim({
          owner: 'worker-1@other',
          token: 'bb22',
          expiresAt: Date.now() - 1,
        }),
      },
    ]);
    let queue = queueFor(source, {
      concurrency: 2,
    });

    let result = await queue.poll();

    assert.deepEqual(result.claimed.map(item => item.taskId), [
      'T-stale',
    ]);
    assert.deepEqual(result.skipped, [
      {
        taskId: 'T-live',
        rowKey: '1',
        reason: 'claimed',
      },
    ]);
  });

  it('runs one row per stable id and never re-runs a finished task', async () => {
    let source = memorySource([
      {
        id: 'T-dup',
        title: 'Published twice',
        assignee: 'worker-1',
      },
      {
        id: 'T-dup',
        title: 'Published twice',
        assignee: 'worker-1',
      },
      {
        title: 'No id',
        description: 'same text',
        assignee: 'worker-1',
      },
      {
        title: 'No id',
        description: 'same text',
        assignee: 'worker-1',
      },
    ]);
    let dispatcher = fakeDispatcher();
    let queue = queueFor(source, {
      dispatcher,
      concurrency: 5,
      donePatch: {
        status: 'Done',
      },
    });

    let first = await queue.poll();

    assert.equal(first.claimed.length, 2);
    assert.equal(dispatcher.starts.length, 2);
    assert.deepEqual(first.skipped.map(item => [item.rowKey, item.reason, item.duplicateOf]), [
      ['2', 'duplicate', '1'],
      ['4', 'duplicate', '3'],
    ]);
    assert.equal(source.records[2].id, dispatcher.starts[1]);
    assert.equal(source.records[3].id, undefined);

    for (let sessionId of dispatcher.statuses.keys()) dispatcher.statuses.set(sessionId, 'done');
    let second = await queue.poll();
    assert.equal(second.finished.length, 2);
    assert.equal(source.records[0].status, 'Done');
    assert.equal(source.records[0].claim, '');

    // A copy re-published after the original is finished, then the original row removed.
    source.records.push({
      id: 'T-dup',
      title: 'Published twice',
      assignee: 'worker-1',
    });
    let third = await queue.poll();
    assert.equal(third.claimed.length, 0);
    assert.ok(third.skipped.some(item => item.rowKey === '5' && item.reason === 'duplicate'));

    source.records.splice(0, 2);
    let fourth = await queue.poll();
    assert.equal(fourth.claimed.length, 0);
    assert.ok(fourth.skipped.some(item => item.taskId === 'T-dup' && item.reason === 'already_done'));
    assert.equal(dispatcher.starts.length, 2);
  });

  it('raises a completion alert when a task is done, so the submitter resumes on it', async () => {
    let source = memorySource([
      {
        id: 'T-done',
        title: 'Finishes',
        assignee: 'worker-1',
      },
    ]);
    let dispatcher = fakeDispatcher();
    let alerts = [];
    let queue = queueFor(source, {
      dispatcher,
      onAlert: alert => alerts.push(alert),
    });
    await queue.poll();
    for (let sessionId of dispatcher.statuses.keys()) dispatcher.statuses.set(sessionId, 'done');
    await queue.poll();
    assert.deepEqual(alerts.map(alert => [alert.type, alert.reason, alert.taskId]), [['tracker', 'task_done', 'T-done']]);
  });

  it('uses the remaining agent budget with no static ceiling and drains on a reduction', async () => {
    let source = memorySource(['A', 'B', 'C', 'D', 'E'].map(id => ({
      id,
      title: id,
      assignee: 'worker-1',
      status: 'New',
    })));
    let dispatcher = fakeDispatcher();
    let budget = trackerBudget(0);
    let queue = queueFor(source, {
      dispatcher,
      readBudget: () => budget,
    });
    let claims = async () => (await queue.poll()).claimed.map(item => item.taskId);
    assert.deepEqual(await claims(), []);
    assert.ok(source.records.every(record => !record.claim));
    budget = trackerBudget(10);
    assert.deepEqual(await claims(), ['A']);
    let token = parseClaim(source.records[0].claim).token;
    dispatcher.statuses.set('session-A', { state: 'waiting', kind: 'decision' });
    assert.deepEqual(await claims(), ['B']);
    assert.equal(parseClaim(source.records[0].claim).token, token);
    budget = trackerBudget(100, 6);
    assert.deepEqual(await claims(), ['C', 'D']);
    budget = trackerBudget(10, 3);
    assert.deepEqual(await claims(), []);
    assert.deepEqual(dispatcher.starts, ['A', 'B', 'C', 'D']);
  });

  it('leaves an unmapped group waiting with a reason and admits another row in the same poll', async () => {
    let source = memorySource([
      { id: 'T-a', title: 'A', assignee: 'worker-1', status: 'New', group: 'missing' },
      { id: 'T-b', title: 'B', assignee: 'worker-1', status: 'New' },
    ]);
    let dispatcher = fakeDispatcher();
    let start = dispatcher.start;
    dispatcher.start = async (task) => {
      if (task.fields.group === 'missing') {
        let error = new Error('Resource group missing is unavailable');
        error.code = 'TRACKER_GROUP_REQUIRED';
        throw error;
      }
      return start(task);
    };
    let queue = queueFor(source, {
      dispatcher,
      concurrency: 1,
      fields: { notification: 'notice' },
      cardFields: { resourceGroup: 'group' },
    });
    assert.deepEqual((await queue.poll()).claimed.map(item => item.taskId), ['T-b']);
    let row = source.records[0];
    assert.equal(row.status, 'Waiting for user');
    assert.match(row.notice, /missing is unavailable/);
    assert.equal(parseClaim(row.claim), null);
    dispatcher.statuses.set('session-T-b', 'done');
    let waiting = await queue.poll();
    assert.equal(waiting.skipped.some(item => item.taskId === 'T-a'), false);
    assert.equal(waiting.claimed.length, 0);
    row.group = 'balanced';
    row.status = 'New';
    assert.deepEqual((await queue.poll()).claimed.map(item => item.taskId), ['T-a']);
  });

  it('runs no more than its explicit concurrency ceiling', async () => {
    let source = memorySource([
      {
        id: 'T-a',
        title: 'A',
        assignee: 'worker-1',
      },
      {
        id: 'T-b',
        title: 'B',
        assignee: 'worker-1',
      },
    ]);
    assert.throws(() => queueFor(source, { concurrency: 'invalid' }), /concurrency ceiling/);
    let queue = queueFor(source, { concurrency: 1 });

    let result = await queue.poll();

    assert.equal(result.claimed.length, 1);
    assert.equal(result.skipped[0].reason, 'at_capacity');
  });

  it('admits work when a reconciled run waits, while counting new and resumed runs', async () => {
    let source = memorySource([
      { id: 'T-a', title: 'A', assignee: 'worker-1' },
      { id: 'T-b', title: 'B', assignee: 'worker-1' },
      { id: 'T-c', title: 'C', assignee: 'worker-1' },
    ]);
    let dispatcher = fakeDispatcher();
    let queue = queueFor(source, { dispatcher, concurrency: 1 });
    await queue.poll();
    dispatcher.statuses.set('session-T-a', { state: 'waiting', kind: 'backoff' });
    let second = await queue.poll();
    assert.deepEqual(second.claimed.map(item => item.taskId), ['T-b']);
    assert.equal(second.skipped.find(item => item.taskId === 'T-c').reason, 'at_capacity');
    dispatcher.statuses.set('session-T-a', 'running');
    let third = await queue.poll();
    assert.equal(third.claimed.length, 0);
    assert.deepEqual(dispatcher.starts, ['T-a', 'T-b']);
  });

  it('reserves capacity for an unknown report during reconciliation', async () => {
    let source = memorySource([
      { id: 'T-a', title: 'A', assignee: 'worker-1' },
      { id: 'T-b', title: 'B', assignee: 'worker-1' },
    ]);
    let dispatcher = fakeDispatcher();
    let queue = queueFor(source, { dispatcher, concurrency: 1 });
    await queue.poll();
    dispatcher.statuses.set('session-T-a', 'unknown');
    let result = await queue.poll();
    assert.deepEqual(result.finished.map(item => [item.taskId, item.state, item.reason]), [
      ['T-a', 'failed', 'session_missing'],
    ]);
    assert.equal(result.claimed.length, 0);
    assert.equal(result.skipped.find(item => item.taskId === 'T-b').reason, 'at_capacity');
    assert.deepEqual((await queue.poll()).claimed.map(item => item.taskId), ['T-b']);
  });

  it('admits work while a locally paused task retains its claim', async () => {
    let source = memorySource([
      { id: 'T-a', title: 'A', assignee: 'worker-1', status: 'To do' },
      { id: 'T-b', title: 'B', assignee: 'worker-1', status: 'To do' },
    ]);
    let dispatcher = fakeDispatcher();
    dispatcher.applyEvent = async () => ({});
    let queue = queueFor(source, { dispatcher, concurrency: 1 });
    await queue.poll();
    source.records[0].status = 'Paused';
    let result = await queue.poll();
    assert.deepEqual(result.claimed.map(item => item.taskId), ['T-b']);
  });

  it('dispatches again after a crash between claim and session writeback', async () => {
    let source = memorySource([
      {
        id: 'T-crash',
        title: 'Crash',
        assignee: 'worker-1',
      },
    ]);
    let failNextSessionWrite = true;
    let updateRow = source.updateRow;
    source.updateRow = async (rowKey, patch) => {
      if (patch.session && failNextSessionWrite) {
        failNextSessionWrite = false;
        throw new Error('network down');
      }
      return updateRow(rowKey, patch);
    };
    let dispatcher = fakeDispatcher();
    let queue = queueFor(source, {
      dispatcher,
    });

    await assert.rejects(queue.poll(), /network down/);
    let result = await queue.poll();

    assert.deepEqual(result.claimed.map(item => item.taskId), [
      'T-crash',
    ]);
    assert.deepEqual(dispatcher.starts, [
      'T-crash',
      'T-crash',
    ]);
    assert.equal(source.records[0].session, 'session-T-crash');
  });

  it('renews its claim while running and reports a foreign claim on its task', async () => {
    let clock = Date.now();
    let alerts = [];
    let source = memorySource([
      {
        id: 'T-renew',
        title: 'Long task',
        assignee: 'worker-1',
      },
    ]);
    let queue = queueFor(source, {
      now: () => clock,
      leaseTtlMs: 1_000,
      onAlert: alert => alerts.push(alert),
    });
    await queue.poll();
    let firstClaim = parseClaim(source.records[0].claim);

    clock += 600;
    await queue.poll();
    let renewed = parseClaim(source.records[0].claim);
    assert.equal(renewed.token, firstClaim.token);
    assert.ok(renewed.expiresAt > firstClaim.expiresAt);

    source.records[0].claim = formatClaim({
      owner: 'worker-1@intruder',
      token: 'cc33',
      expiresAt: clock + 10_000,
    });
    await queue.poll();
    assert.equal(alerts[0].reason, 'claim_conflict');
    assert.equal(parseClaim(source.records[0].claim).owner, 'worker-1@intruder');
  });

  it('reports a busy poll while another process of the installation polls', async () => {
    let source = memorySource([
      {
        id: 'T-busy',
        title: 'Busy',
        assignee: 'worker-1',
      },
    ], {
      readDelay: () => 5,
    });
    let one = queueFor(source);
    let two = queueFor(source);

    let [first, second] = await Promise.all([
      one.poll(),
      two.poll(),
    ]);

    assert.deepEqual([first.busy, second.busy].sort(), [
      false,
      true,
    ]);
  });
});

describe('row check of each poll', () => {
  const IDENTITY = {
    id: 'Task ID',
    number: 'Task #',
  };
  const FIELDS = {
    title: 'Task',
    status: 'Status',
    description: 'Details',
  };
  const ROW_KEYS = {
    'Task ID': '',
    'Task #': '',
    Status: '',
    Task: '',
    Details: '',
  };
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'row-check-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  const task = (rowKey, values) => ({
    rowKey,
    fields: {
      ...ROW_KEYS,
      ...values,
    },
  });

  const listing = (working, archived = []) => ({
    tasks: working,
    archive: {
      tasks: archived,
    },
  });

  function checkerAt(clock, events) {
    let alert = createTrackerAlert(event => events.push(event));
    return createRowCheck({
      filePath: path.join(tmpDir, 'source.row-memory.json'),
      identity: IDENTITY,
      fields: FIELDS,
      alert,
      now: () => clock.at,
    });
  }

  it('reports a Task ID whose row was replaced by hand once, names the replacing task and keeps the secrets column out', (t) => {
    let logged = [];
    t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
    let clock = { at: 0 };
    let events = [];
    let check = checkerAt(clock, events);
    let first = task('2', { 'Task ID': 'T-1', 'Task #': '39', Status: 'New', Task: 'First' });
    let draft = task('39', {
      'Task ID': 'T-9',
      'Task #': '40',
      Status: 'Draft',
      Task: 'Example draft task',
      Details: 'Draft text',
      Secrets: 'sk-test-secret',
    });
    check.check(listing([first, draft]));
    clock.at = 10_000;
    let replaced = task('39', { 'Task ID': 'T-10', 'Task #': '40', Status: 'New', Task: 'Replacement' });
    check.check(listing([first, replaced]));
    clock.at = 20_000;
    check.check(listing([first, replaced]));
    assert.deepEqual(events, []);
    clock.at = 41_000;
    check.check(listing([first, replaced]));
    clock.at = 70_000;
    check.check(listing([first, replaced]));
    clock.at = 200_000;
    checkerAt(clock, events).check(listing([first, replaced]));
    assert.equal(events.length, 1);
    assert.equal(events[0].reason, 'row_task_lost');
    for (let text of ['T-9', 'Example draft task', 'Draft', 'T-10', 'Replacement', 'New']) {
      assert.match(events[0].message, new RegExp(text));
    }
    assert.equal(events[0].message.includes('sk-test-secret'), false);
    assert.equal(logged.join('\n').includes('sk-test-secret'), false);
    assert.match(logged.join('\n'), /Example draft task/);
    let memoryFile = fs.readFileSync(path.join(tmpDir, 'source.row-memory.json'), 'utf8');
    assert.equal(memoryFile.includes('sk-test-secret'), false);
    assert.match(memoryFile, /Example draft task/);
  });

  it('keeps a reported finding through a poll that cannot judge the tabs, and reports it again only after it really ended', (t) => {
    t.mock.method(console, 'error', () => {});
    let clock = { at: 0 };
    let events = [];
    let check = checkerAt(clock, events);
    let first = task('2', { 'Task ID': 'T-1', 'Task #': '1', Task: 'First' });
    let draft = task('3', { 'Task ID': 'T-9', 'Task #': '2', Status: 'Draft', Task: 'Draft' });
    let history = [task('8', { 'Task ID': 'T-5', 'Task #': '5' })];
    check.check(listing([first, draft], history));
    let replaced = task('3', { 'Task ID': 'T-10', 'Task #': '2', Status: 'New', Task: 'Replacement' });
    clock.at = 10_000;
    check.check(listing([first, replaced], history));
    clock.at = 41_000;
    check.check(listing([first, replaced], history));
    assert.equal(events.length, 1);
    clock.at = 60_000;
    check.check({ tasks: [first, replaced], archive: null });
    let memoryFile = JSON.parse(fs.readFileSync(path.join(tmpDir, 'source.row-memory.json'), 'utf8'));
    assert.ok(memoryFile.reported['lost:T-9']);
    clock.at = 80_000;
    check.check(listing([first, replaced], history));
    assert.equal(events.length, 1);
    let duplicate = task('4', { 'Task ID': 'T-7', 'Task #': '5', Task: 'Shared number' });
    clock.at = 90_000;
    check.check(listing([first, replaced, duplicate], history));
    clock.at = 125_000;
    check.check(listing([first, replaced, duplicate], history));
    assert.equal(events.length, 2);
    clock.at = 140_000;
    check.check({ tasks: [first, replaced, duplicate], archive: null });
    clock.at = 150_000;
    check.check(listing([first, replaced, duplicate], history));
    assert.equal(events.length, 2);
    clock.at = 160_000;
    check.check(listing([first, replaced], history));
    clock.at = 170_000;
    check.check(listing([first, replaced, duplicate], history));
    clock.at = 205_000;
    check.check(listing([first, replaced, duplicate], history));
    assert.equal(events.length, 3);
    assert.equal(events[2].reason, 'row_number_twice');
  });

  it('reports a Task # held by two rows once, after two polls about 30 s apart', (t) => {
    t.mock.method(console, 'error', () => {});
    let clock = { at: 0 };
    let events = [];
    let check = checkerAt(clock, events);
    let rows = [
      task('2', { 'Task ID': 'T-2', 'Task #': '2' }),
      task('3', { 'Task ID': 'T-3', 'Task #': '2' }),
    ];
    check.check(listing(rows));
    clock.at = 29_000;
    check.check(listing(rows));
    assert.deepEqual(events, []);
    clock.at = 31_000;
    check.check(listing(rows));
    clock.at = 90_000;
    check.check(listing(rows));
    assert.equal(events.length, 1);
    assert.equal(events[0].reason, 'row_number_twice');
  });

  it('reports a Task ID held by two rows of the two tabs once', (t) => {
    t.mock.method(console, 'error', () => {});
    let clock = { at: 0 };
    let events = [];
    let check = checkerAt(clock, events);
    let working = [task('2', { 'Task ID': 'T-5', 'Task #': '5' })];
    let archived = [task('9', { 'Task ID': 'T-5', 'Task #': '7' })];
    check.check(listing(working, archived));
    clock.at = 31_000;
    check.check(listing(working, archived));
    clock.at = 62_000;
    check.check(listing(working, archived));
    assert.equal(events.length, 1);
    assert.equal(events[0].reason, 'row_id_twice');
    assert.equal(events[0].taskId, 'T-5');
  });

  it('stays silent when rows are sorted, moved to the history tab or edited', (t) => {
    t.mock.method(console, 'error', () => {});
    let clock = { at: 0 };
    let events = [];
    let check = checkerAt(clock, events);
    check.check(listing([
      task('2', { 'Task ID': 'T-1', 'Task #': '1', Task: 'First' }),
      task('3', { 'Task ID': 'T-2', 'Task #': '2', Task: 'Second' }),
      task('4', { 'Task ID': 'T-3', 'Task #': '3', Task: 'Third' }),
      task('7', { 'Task #': '9', Status: 'Draft', Task: 'Typed draft' }),
    ]));
    clock.at = 10_000;
    check.check(listing([
      task('2', { 'Task ID': 'T-3', 'Task #': '3', Task: 'Third' }),
      task('3', { 'Task ID': 'T-1', 'Task #': '1', Task: 'First, renamed' }),
    ], [
      task('8', { 'Task ID': 'T-2', 'Task #': '2', Task: 'Second' }),
    ]));
    clock.at = 80_000;
    check.check(listing([
      task('2', { 'Task ID': 'T-3', 'Task #': '3', Task: 'Third' }),
      task('3', { 'Task ID': 'T-1', 'Task #': '1', Task: 'First, renamed' }),
    ], [
      task('8', { 'Task ID': 'T-2', 'Task #': '2', Task: 'Second' }),
    ]));
    assert.deepEqual(events, []);
  });

  it('names a task typed into a cleared row in a later poll, and reports the loss once', (t) => {
    let logged = [];
    t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
    let clock = { at: 0 };
    let events = [];
    let check = checkerAt(clock, events);
    let first = task('2', { 'Task ID': 'T-1', 'Task #': '1', Task: 'First' });
    let typed = task('39', { 'Task ID': 'T-10', 'Task #': '40', Status: 'New', Task: 'Replacement' });
    check.check(listing([first, task('39', { 'Task ID': 'T-9', 'Task #': '40', Status: 'Draft', Task: 'Example draft task' })]));
    clock.at = 10_000;
    check.check(listing([first]));
    clock.at = 20_000;
    check.check(listing([first, typed]));
    clock.at = 41_000;
    check.check(listing([first, typed]));
    clock.at = 80_000;
    check.check(listing([first, typed]));
    assert.equal(events.length, 1);
    assert.match(events[0].message, /T-9/);
    assert.match(events[0].message, /T-10/);
    assert.match(events[0].message, /Replacement/);
    assert.match(logged.join('\n'), /Example draft task/);
  });

  it('keeps a candidate seen while a loss is open and names the replacement that appears later', (t) => {
    t.mock.method(console, 'error', () => {});
    let clock = { at: 0 };
    let events = [];
    let check = checkerAt(clock, events);
    let first = task('2', { 'Task ID': 'T-1', 'Task #': '1', Task: 'First' });
    let draft = task('39', { 'Task ID': 'T-9', 'Task #': '40', Status: 'Draft', Task: 'Example draft task' });
    let other = task('8', { 'Task ID': 'T-7', 'Task #': '7', Task: 'Other' });
    let typed = task('39', { 'Task ID': 'T-10', 'Task #': '40', Status: 'New', Task: 'Replacement' });
    check.check(listing([first, draft]));
    clock.at = 10_000;
    check.check(listing([first, other]));
    clock.at = 20_000;
    check.check(listing([first, other, typed]));
    clock.at = 41_000;
    check.check(listing([first, other, typed]));
    assert.equal(events.length, 1);
    assert.match(events[0].message, /T-10/);
    assert.match(events[0].message, /Replacement/);
  });

  it('names a labelless row that takes the lost Task #', (t) => {
    t.mock.method(console, 'error', () => {});
    let clock = { at: 0 };
    let events = [];
    let check = checkerAt(clock, events);
    let first = task('2', { 'Task ID': 'T-1', 'Task #': '1', Task: 'First' });
    let draft = task('39', { 'Task ID': 'T-9', 'Task #': '40', Status: 'Draft', Task: 'Example draft task' });
    let typed = task('39', { 'Task #': '40', Status: 'Draft', Task: 'Typed by hand' });
    check.check(listing([first, draft]));
    clock.at = 10_000;
    check.check(listing([first, typed]));
    clock.at = 41_000;
    check.check(listing([first, typed]));
    assert.equal(events.length, 1);
    assert.match(events[0].message, /no Task ID/);
    assert.match(events[0].message, /T-9/);
  });

  it('names a replacement that appears while the history tab is unreadable, once the tab is readable again', (t) => {
    t.mock.method(console, 'error', () => {});
    let clock = { at: 0 };
    let events = [];
    let check = checkerAt(clock, events);
    let first = task('2', { 'Task ID': 'T-1', 'Task #': '1', Task: 'First' });
    let draft = task('39', { 'Task ID': 'T-9', 'Task #': '40', Status: 'Draft', Task: 'Example draft task' });
    let typed = task('39', { 'Task ID': 'T-10', 'Task #': '40', Status: 'New', Task: 'Replacement' });
    check.check(listing([first, draft]));
    clock.at = 10_000;
    check.check({ tasks: [first, typed], archive: null });
    clock.at = 20_000;
    check.check(listing([first, typed]));
    clock.at = 51_000;
    check.check(listing([first, typed]));
    assert.equal(events.length, 1);
    assert.match(events[0].message, /T-10/);
    assert.match(events[0].message, /Replacement/);
  });

  it('reports a Task # shared by a row without a Task ID and a task once', (t) => {
    t.mock.method(console, 'error', () => {});
    let clock = { at: 0 };
    let events = [];
    let check = checkerAt(clock, events);
    let first = task('2', { 'Task ID': 'T-1', 'Task #': '1', Task: 'First' });
    let typedDraft = task('5', { 'Task #': '2', Status: 'Draft', Task: 'Typed draft' });
    let second = task('6', { 'Task ID': 'T-2', 'Task #': '2', Task: 'Second' });
    check.check(listing([first, typedDraft]));
    clock.at = 10_000;
    check.check(listing([first, typedDraft, second]));
    clock.at = 41_000;
    check.check(listing([first, typedDraft, second]));
    clock.at = 80_000;
    check.check(listing([first, typedDraft, second]));
    assert.equal(events.length, 1);
    assert.equal(events[0].reason, 'row_number_twice');
    assert.match(events[0].message, /no Task ID/);
    assert.match(events[0].message, /T-2/);
  });

  it('does not judge lost tasks while the history tab cannot be read', (t) => {
    t.mock.method(console, 'error', () => {});
    let clock = { at: 0 };
    let events = [];
    let check = checkerAt(clock, events);
    check.check(listing([
      task('2', { 'Task ID': 'T-1', 'Task #': '1' }),
      task('3', { 'Task ID': 'T-2', 'Task #': '2' }),
    ]));
    clock.at = 60_000;
    check.check({
      tasks: [task('2', { 'Task ID': 'T-2', 'Task #': '2' })],
      archive: null,
    });
    assert.deepEqual(events, []);
  });
});
