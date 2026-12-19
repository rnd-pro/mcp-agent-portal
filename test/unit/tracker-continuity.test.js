import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';
import { trackerBudget } from './fixtures/tracker-host.js';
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

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-continuity-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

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
    assert.ok(written && written.expiresAt > Date.now(), 'the claim write landed before the stop');

    let dispatcher = fakeDispatcher();
    let restarted = queueFor(source, {
      dispatcher,
    });
    let startedAt = Date.now();
    let result = await restarted.poll();
    let pickupMs = Date.now() - startedAt;

    assert.deepEqual(result.claimed.map(item => item.taskId), [source.records[0].id], 'the restarted backend runs the task');
    assert.equal(dispatcher.starts.length, 1);
    assert.equal(parseClaim(source.records[0].claim)?.token, written.token, 'the claim written before the stop is the claim it runs under');
    assert.ok(pickupMs < 5_000, `picked up in ${pickupMs} ms, not after the lease`);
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
      expiresAt: Date.now() + 60 * 60_000,
    });
    await queue.poll();
    assert.deepEqual(dispatcher.events.map(event => event.kind), ['reassignment'], 'the run here is stopped as on a reassignment');
    assert.equal(journalOf().read().tasks[taskId].state, 'released');

    dispatcher.statuses.set(`session-${taskId}`, 'done');
    await queue.poll();
    assert.equal(doneWrites(source).length, 0, 'no completion from the owner that lost the claim');
  });

  it('refuses every row write of an older generation, so the new generation writes the completion once', async () => {
    let stateDir = path.join(tmpDir, 'portal-state');
    let identity = {
      commit: 'a'.repeat(40),
      version: '1.0.0',
      stateSchema: 1,
      releaseDir: tmpDir,
    };
    let first = claimGeneration({
      stateDir,
      identity,
    });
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
      fence: createGenerationFence({
        stateDir,
        generation: first.generation,
      }),
    });
    await oldQueue.poll();
    let taskId = source.records[0].id;

    // The successor claims the state while the old backend is inside a poll: its result arrives late.
    let second = claimGeneration({
      stateDir,
      identity,
    });
    oldDispatcher.statuses.set(`session-${taskId}`, 'done');
    let writesBefore = source.writes.length;
    try {
      await oldQueue.poll();
    } catch (error) {
      assert.equal(error.code, 'generation_fenced');
    }
    assert.equal(source.writes.length, writesBefore, 'the old generation writes nothing');

    let newDispatcher = fakeDispatcher();
    newDispatcher.statuses.set(`session-${taskId}`, 'done');
    let newQueue = queueFor(source, {
      dispatcher: newDispatcher,
      fence: createGenerationFence({
        stateDir,
        generation: second.generation,
      }),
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
