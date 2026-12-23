import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';
import { trackerBudget } from './fixtures/tracker-host.js';
import { createInstallationClock } from './fixtures/fake-google-sheets.js';
import { formatClaim, parseClaim } from '../../src/node/tracker-queue/tracker-rows.js';
import { claimGeneration, createGenerationFence } from '../../src/node/runtime-continuity/generation.js';
import { pinnedInstallation } from '../../src/node/plugins/tracker-queue/index.js';

// Runtime continuity of tracker intake (M5, M6): a restart or a handover never stalls a task, never raises a
// requirement change nobody made, and never lets two generations or two owners work or close one row.

const SETTLE_MS = 40;

function memorySource(records) {
  let writes = [];
  return {
    id: 'memory:continuity',
    records,
    writes,
    async listRows() {
      return records.map((record, index) => ({
        rowKey: String(index + 1),
        fields: {
          ...record,
        },
      }));
    },
    async updateRow(rowKey, patch) {
      writes.push({
        rowKey,
        patch: {
          ...patch,
        },
      });
      Object.assign(records[Number(rowKey) - 1], patch);
    },
  };
}

function fakeDispatcher() {
  let statuses = new Map();
  let starts = [];
  let events = [];
  return {
    statuses,
    starts,
    events,
    async start(task) {
      starts.push(task.taskId);
      statuses.set(`session-${task.taskId}`, 'running');
      return {
        sessionId: `session-${task.taskId}`,
      };
    },
    async status(sessionId) {
      return statuses.get(sessionId) ?? 'unknown';
    },
    async applyEvent(sessionId, task, event) {
      events.push({
        sessionId,
        kind: event.kind,
        key: event.key,
      });
      return null;
    },
  };
}

function doneWrites(source) {
  return source.writes.filter(write => String(write.patch.status ?? '').toLowerCase() === 'done');
}

describe('tracker intake continuity', () => {
  let tmpDir;
  let clock;

  beforeEach(() => {
    clock = createInstallationClock();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-continuity-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  // The queues before and after a restart share one clock, which moves only while a queue waits: a loaded host that
  // stalls the test process between a claim's read and write cannot push the claim past maxWriteLagMs.
  function queueFor(source, overrides = {}) {
    let installationId = overrides.installationId ?? 'inst-a';
    return createTrackerQueue({
      readBudget: trackerBudget,
      source,
      dispatcher: overrides.dispatcher ?? fakeDispatcher(),
      workerId: 'worker-1',
      installationId,
      stateDir: path.join(tmpDir, `state-${installationId}`),
      settleMs: SETTLE_MS,
      maxWriteLagMs: 20,
      coalesceMs: 0,
      ...clock,
      donePatch: {
        status: 'Done',
      },
      ...overrides,
    });
  }

  function journalOf(installationId = 'inst-a') {
    let dir = path.join(tmpDir, `state-${installationId}`);
    let file = fs.readdirSync(dir).find(name => name.endsWith('.json'));
    return {
      file: path.join(dir, file),
      read() {
        return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      },
    };
  }

  it('takes its own claim back within one poll and the settle time after a restart inside the settle window', async () => {
    let source = memorySource([
      {
        title: 'Build the thing',
        assignee: 'worker-1',
        status: 'To do',
      },
    ]);
    // The backend stops while it waits out the settle time: the claim is on the row, the run never started.
    let stopped = queueFor(source, {
      sleep: async () => {
        throw new Error('backend stopped');
      },
    });
    await assert.rejects(stopped.poll(), /backend stopped/);
    let written = parseClaim(source.records[0].claim);
    assert.ok(written && written.expiresAt > clock.now(), 'the claim write landed before the stop');

    let dispatcher = fakeDispatcher();
    let restarted = queueFor(source, {
      dispatcher,
    });
    let startedAt = clock.now();
    let result = await restarted.poll();
    let pickupMs = clock.now() - startedAt;

    assert.deepEqual(result.claimed.map(item => item.taskId), [source.records[0].id], 'the restarted backend runs the task');
    assert.equal(dispatcher.starts.length, 1);
    assert.equal(parseClaim(source.records[0].claim)?.token, written.token, 'the claim written before the stop is the claim it runs under');
    assert.ok(pickupMs <= SETTLE_MS, `picked up in ${pickupMs} ms, not after the lease`);
  });

  it('raises no requirement change when an update reads one more input field, and still raises a real edit', async () => {
    let source = memorySource([
      {
        title: 'Build the thing',
        description: 'As stated',
        notes: 'Context the old build did not read',
        assignee: 'worker-1',
        status: 'To do',
      },
    ]);
    let oldBuild = queueFor(source);
    let claimed = await oldBuild.poll();
    assert.equal(claimed.claimed.length, 1);
    // The journal as a build before fingerprint versions left it.
    let journal = journalOf();
    let state = journal.read();
    for (let entry of Object.values(state.tasks)) {
      delete entry.fingerprintVersion;
      delete entry.inputFields;
    }
    fs.writeFileSync(journal.file, JSON.stringify(state));

    let dispatcher = fakeDispatcher();
    dispatcher.statuses.set(`session-${source.records[0].id}`, 'running');
    let upgraded = queueFor(source, {
      dispatcher,
      contextFields: ['notes'],
    });
    await upgraded.poll();
    await upgraded.poll();
    assert.deepEqual(dispatcher.events.map(event => event.kind), [], 'the upgrade alone is no requirement change');

    source.records[0].notes = 'The owner edits the new field';
    await upgraded.poll();
    await upgraded.poll();
    assert.deepEqual(dispatcher.events.map(event => event.kind), ['requirement_change']);
  });

  it('never takes a Paused row, even when the configuration lists it as eligible, and pauses a running task', async () => {
    let source = memorySource([
      {
        title: 'Held by the owner',
        assignee: 'worker-1',
        status: 'Paused',
      },
      {
        title: 'Running',
        assignee: 'worker-1',
        status: 'To do',
      },
    ]);
    let dispatcher = fakeDispatcher();
    let queue = queueFor(source, {
      dispatcher,
      skipStatuses: ['done'],
      eligibleStatuses: ['to do', 'paused'],
    });
    let result = await queue.poll();
    assert.deepEqual(result.claimed.map(item => item.taskId), [source.records[1].id]);
    assert.equal(source.records[0].claim ?? '', '', 'the Paused row is not claimed');

    source.records[1].status = 'Paused';
    await queue.poll();
    assert.deepEqual(dispatcher.events.map(event => event.kind), ['pause']);
  });

  it('pauses and resumes a task again each time the owner moves its row to Paused and back', async () => {
    let source = memorySource([
      {
        title: 'Paused twice',
        assignee: 'worker-1',
        status: 'To do',
      },
    ]);
    let dispatcher = fakeDispatcher();
    dispatcher.statuses.set(`session-${source.records[0].id}`, 'running');
    let queue = queueFor(source, {
      dispatcher,
    });
    await queue.poll();
    for (let status of [
      'Paused',
      'New',
      'Paused',
      'New',
    ]) {
      source.records[0].status = status;
      await queue.poll();
    }
    assert.deepEqual(dispatcher.events.map(event => event.kind), [
      'pause',
      'resume',
      'pause',
      'resume',
    ]);
  });

  it('stops the run here when another owner holds a live claim after this lease ran out', async () => {
    let source = memorySource([
      {
        title: 'Build the thing',
        assignee: 'worker-1',
        status: 'To do',
      },
    ]);
    let dispatcher = fakeDispatcher();
    let queue = queueFor(source, {
      dispatcher,
    });
    await queue.poll();
    let taskId = source.records[0].id;
    source.records[0].claim = formatClaim({
      owner: 'worker-1@inst-b',
      token: 'b0b0b0b0b0b0b0b0',
      expiresAt: clock.now() + 60 * 60_000,
    });
    await queue.poll();
    assert.deepEqual(dispatcher.events.map(event => event.kind), ['reassignment'], 'the run here is stopped as on a reassignment');
    assert.equal(journalOf().read().tasks[taskId].state, 'released');

    dispatcher.statuses.set(`session-${taskId}`, 'done');
    await queue.poll();
    assert.equal(doneWrites(source).length, 0, 'no completion from the owner that lost the claim');
  });

  function nextFence() {
    let stateDir = path.join(tmpDir, 'portal-state');
    let identity = {
      commit: 'a'.repeat(40),
      version: '1.0.0',
      stateSchema: 1,
      releaseDir: tmpDir,
    };
    let { generation } = claimGeneration({ stateDir, identity });
    return createGenerationFence({ stateDir, generation });
  }

  for (let point of ['settlement', 'start acknowledgement']) {
    it(`hands off during ${point} without a stale start or a second claim`, async () => {
      let source = memorySource([{ id: 'A', title: 'Check queue', assignee: 'worker-1', status: 'New' }]);
      let old = fakeDispatcher();
      let current = fakeDispatcher();
      let successor;
      let config = { claimedPatch: { status: 'In progress' }, eligibleStatuses: ['New'] };
      let handover = () => {
        successor = queueFor(source, { ...config, dispatcher: current, fence: nextFence() });
      };
      let update = source.updateRow;
      source.updateRow = async (key, patch) => {
        await update(key, patch);
        if (patch.status === 'In progress' && point === 'start acknowledgement') handover();
      };
      let queue = queueFor(source, {
        ...config,
        dispatcher: old,
        fence: nextFence(),
        sleep: async () => {
          if (point === 'settlement') handover();
        },
      });
      await assert.rejects(queue.poll(), { code: 'generation_fenced' });
      let expected = point === 'settlement' ? 'claiming' : 'claimed';
      assert.equal(journalOf().read().tasks.A.state, expected);
      assert.deepEqual(old.starts, []);
      let claim = source.records[0].claim;
      await successor.poll();
      assert.deepEqual(current.starts, ['A']);
      assert.equal(source.records[0].claim, claim);
      assert.equal(source.records[0].status, 'In progress');
      current.statuses.set('session-A', 'done');
      await successor.poll();
      await successor.poll();
      assert.equal(doneWrites(source).length, 1);
    });
  }

  it('retries an unwritten start status for the original claim only', async () => {
    let source = memorySource([{ id: 'A', title: 'Check queue', assignee: 'worker-1', status: 'New' }]);
    let update = source.updateRow;
    let dispatcher = fakeDispatcher();
    let config = { dispatcher, claimedPatch: { status: 'In progress' } };
    let queue = queueFor(source, { ...config, fence: nextFence() });
    source.updateRow = async (key, patch) => {
      if (patch.status) throw new Error('offline');
      await update(key, patch);
    };
    await assert.rejects(queue.poll(), /offline/);
    let claim = source.records[0].claim;
    assert.equal(source.records[0].status, 'New');
    assert.deepEqual(dispatcher.starts, []);
    source.updateRow = update;
    let successor = queueFor(source, { ...config, fence: nextFence() });
    let missing = source.records.pop();
    await successor.poll();
    assert.deepEqual(dispatcher.starts, []);
    assert.equal(journalOf().read().tasks.A.state, 'claimed');
    source.records.push(missing);
    await successor.poll();
    assert.equal(source.records[0].status, 'In progress');
    assert.equal(source.records[0].claim, claim);
    assert.deepEqual(dispatcher.starts, ['A']);
  });

  it('records an acknowledged result once after handover and holds conflicting evidence', async () => {
    let source = memorySource([{ id: 'A', title: 'Check queue', assignee: 'worker-1', status: 'New' }]);
    let dispatcher = fakeDispatcher();
    let deliveries = [];
    dispatcher.delivered = delivery => deliveries.push(delivery);
    let config = {
      dispatcher,
      fields: { claim: 'note', notification: 'note', session: 'answer', output: 'answer' },
    };
    let first = queueFor(source, { ...config, fence: nextFence() });
    await first.poll();
    let answer = 'The original\nresult.';
    dispatcher.statuses.set('session-A', { state: 'done', output: answer });
    let update = source.updateRow;
    let successor;
    source.updateRow = async (key, patch) => {
      await update(key, patch);
      successor = queueFor(source, { ...config, fence: nextFence() });
    };
    await assert.rejects(first.poll(), { code: 'generation_fenced' });
    let pending = journalOf().read().tasks.A;
    assert.equal(pending.state, 'running');
    assert.ok(!JSON.stringify(pending).includes('original'));
    assert.deepEqual(deliveries, []);
    let row = source.records[0];
    let unchanged = { ...row };
    let writes = source.writes.length;
    source.records.push({ ...unchanged });
    let duplicate = await successor.poll();
    assert.equal(duplicate.skipped[0].reason, 'delivery_unconfirmed');
    assert.deepEqual(deliveries, []);
    source.records.pop();
    for (let change of [
      { answer: answer.replace('\n', ' ') },
      { assignee: 'another' },
      { title: 'Changed' },
      { status: 'Paused' },
      { note: 'Manual edit' },
    ]) {
      Object.assign(row, unchanged, change);
      let result = await successor.poll();
      assert.equal(result.skipped[0].reason, 'delivery_unconfirmed');
      assert.deepEqual(deliveries, []);
    }
    Object.assign(row, unchanged);
    await successor.poll();
    await successor.poll();
    assert.equal(source.writes.length, writes);
    assert.equal(journalOf().read().tasks.A.state, 'done');
    assert.deepEqual(dispatcher.starts, ['A']);
    assert.deepEqual(deliveries, [{
      taskId: 'A',
      sessionId: 'session-A',
      revision: 1,
      state: 'done',
      output: answer,
    }]);
  });

  it('rejects an event observed before the handover and lets the next generation deliver it', async () => {
    let source = memorySource([{ id: 'A', title: 'Queue', assignee: 'worker-1', status: 'New' }]);
    let dispatcher = fakeDispatcher();
    let read = source.listRows;
    let successor;
    source.listRows = async () => {
      let rows = await read();
      if (rows[0].fields.status === 'Paused' && !successor) {
        successor = queueFor(source, { dispatcher, fence: nextFence() });
      }
      return rows;
    };
    let first = queueFor(source, { dispatcher, fence: nextFence() });
    await first.poll();
    source.records[0].status = 'Paused';
    await assert.rejects(first.poll(), { code: 'generation_fenced' });
    assert.deepEqual(dispatcher.events, []);
    await successor.poll();
    await successor.poll();
    assert.deepEqual(dispatcher.events.map(event => event.kind), ['pause']);
  });

  it('refuses row writes of an older generation and lets the next one finish once', async () => {
    let source = memorySource([
      {
        title: 'Build the thing',
        assignee: 'worker-1',
        status: 'To do',
      },
    ]);
    let oldDispatcher = fakeDispatcher();
    let oldQueue = queueFor(source, {
      dispatcher: oldDispatcher,
      fence: nextFence(),
    });
    await oldQueue.poll();
    let taskId = source.records[0].id;

    let fence = nextFence();
    oldDispatcher.statuses.set(`session-${taskId}`, 'done');
    let writesBefore = source.writes.length;
    assert.equal((await oldQueue.poll()).busy, true);
    assert.equal(source.writes.length, writesBefore, 'the old generation writes nothing');

    let newDispatcher = fakeDispatcher();
    newDispatcher.statuses.set(`session-${taskId}`, 'done');
    let newQueue = queueFor(source, {
      dispatcher: newDispatcher,
      fence,
    });
    await newQueue.poll();
    await newQueue.poll();
    assert.equal(doneWrites(source).length, 1, 'exactly one completion write');
  });

  it('pins the installation beside the settings and refuses a backend with another state directory', () => {
    let settingsDir = path.join(tmpDir, 'settings');
    let live = pinnedInstallation({
      settingsDir,
      stateDir: path.join(tmpDir, 'state-live'),
      env: {},
    });
    assert.equal(live.refused, null);
    let staged = pinnedInstallation({
      settingsDir,
      stateDir: path.join(tmpDir, 'state-live'),
      env: {},
    });
    assert.equal(staged.installationId, live.installationId, 'a staged build on the same state keeps the id');
    let separate = pinnedInstallation({
      settingsDir,
      stateDir: path.join(tmpDir, 'state-test-profile'),
      env: {},
    });
    assert.equal(separate.refused?.reason, 'state_dir_mismatch', 'a separate state would take the same tasks again');
  });
});
