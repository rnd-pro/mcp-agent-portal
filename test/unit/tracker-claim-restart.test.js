import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWriteCheck } from '../../src/node/tracker-queue/row-check.js';
import { WriteUnconfirmedError, assertRowGuard } from '../../src/node/tracker-queue/task-sources.js';
import { createTrackerQueue } from '../../src/node/tracker-queue/tracker-queue.js';
import { formatClaim, parseClaim } from '../../src/node/tracker-queue/tracker-rows.js';
import { trackerBudget } from './fixtures/tracker-host.js';

// A claim left on a row by a stop, on a source without compareAndSet: it is taken back only with journal proof
// that its write was in time, and is otherwise withdrawn, so a task never starts on two installations.

const MAX_WRITE_LAG_MS = 5_000;
const SETTLE_MS = 15_000;
const POLL_MS = 60_000;

describe('claims left by a restart', () => {
  let tmpDir;
  let clock;
  let row;
  let log;
  let alerts;
  let onWrite;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-claim-restart-'));
    clock = Date.UTC(2026, 0, 1);
    row = {
      id: 'A',
      title: 'Build the thing',
      assignee: 'worker-1',
      status: 'New',
    };
    log = [];
    alerts = [];
    onWrite = null;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  // The guard check and the write are two steps, as in a sheet; `onWrite` acts once between them.
  let source = {
    id: 'memory:claim-restart',
    async listRows() {
      return [
        {
          rowKey: '1',
          fields: {
            ...row,
          },
        },
      ];
    },
    async updateRow(rowKey, patch, guard) {
      assertRowGuard(rowKey, row, guard);
      let act = onWrite;
      onWrite = null;
      let land = () => Object.assign(row, patch);
      if (act) await act(land);
      else land();
    },
  };

  function queueFor(installationId, overrides = {}) {
    return createTrackerQueue({
      readBudget: trackerBudget,
      source,
      workerId: 'worker-1',
      installationId,
      stateDir: path.join(tmpDir, installationId),
      settleMs: SETTLE_MS,
      maxWriteLagMs: MAX_WRITE_LAG_MS,
      now: () => clock,
      sleep: async ms => {
        clock += ms;
      },
      onAlert: alert => alerts.push(alert.reason),
      dispatcher: {
        async start() {
          log.push(`start ${installationId}`);
          return {
            sessionId: `session-${installationId}`,
          };
        },
        async status() {
          return 'running';
        },
        async applyEvent(sessionId, task, event) {
          log.push(`${event.kind} ${installationId}`);
          return null;
        },
      },
      ...overrides,
    });
  }

  function stopInSettleTime() {
    return queueFor('a', {
      sleep: async () => {
        throw new Error('stopped');
      },
    });
  }

  function editJournal(edit) {
    let dir = path.join(tmpDir, 'a');
    let file = path.join(dir, fs.readdirSync(dir).find(name => name.endsWith('.json')));
    let state = JSON.parse(fs.readFileSync(file, 'utf8'));
    edit(state.tasks.A);
    fs.writeFileSync(file, JSON.stringify(state));
  }

  async function stopAfterWrite() {
    onWrite = land => {
      land();
      throw new Error('stopped');
    };
    await assert.rejects(queueFor('a').poll(), /stopped/);
    assert.equal(parseClaim(row.claim)?.owner, 'worker-1@a', 'the claim landed before the stop');
  }

  it('starts the task once when a late claim write overwrote another installation and its writer restarted', async () => {
    let other = queueFor('b');
    onWrite = async land => {
      await other.poll();
      clock += 1_000;
      land();
    };
    await assert.rejects(stopInSettleTime().poll(), /stopped/);
    assert.equal(parseClaim(row.claim)?.owner, 'worker-1@a', 'the late write landed over the claim of b');

    clock += POLL_MS;
    let restarted = queueFor('a');
    await restarted.poll();
    await other.poll();
    clock += POLL_MS;
    await restarted.poll();
    await other.poll();
    assert.deepEqual(log, ['start b'], 'the run of b is neither repeated nor stopped');
    assert.equal(parseClaim(row.claim)?.owner, 'worker-1@b');
    assert.deepEqual(alerts, ['claim_uncertain']);
  });

  it('withdraws a claim when the stop came between its write and the journal entry, then claims again', async () => {
    await stopAfterWrite();
    let left = parseClaim(row.claim).token;
    let restarted = queueFor('a');
    await restarted.poll();
    assert.equal(row.claim, '');
    assert.deepEqual(log, []);

    clock += POLL_MS;
    await restarted.poll();
    assert.deepEqual(log, ['start a']);
    assert.notEqual(parseClaim(row.claim).token, left);
  });

  it('claims at once when the stop came before the claim write', async () => {
    onWrite = () => {
      throw new Error('stopped');
    };
    await assert.rejects(queueFor('a').poll(), /stopped/);
    assert.equal(row.claim, undefined);
    await queueFor('a').poll();
    assert.deepEqual(log, ['start a']);
    assert.deepEqual(alerts, []);
  });

  it('withdraws a claim that lands only after the restart', async () => {
    let landLate;
    onWrite = land => {
      landLate = land;
      throw new Error('stopped');
    };
    await assert.rejects(queueFor('a').poll(), /stopped/);
    let restarted = queueFor('a', {
      sleep: async ms => {
        clock += ms;
        landLate?.();
        landLate = null;
      },
    });
    await restarted.poll();
    clock += POLL_MS;
    await restarted.poll();
    assert.deepEqual(log, ['start a']);
  });

  it('withdraws a claim whose journal comes from a build without the write proof', async () => {
    await assert.rejects(stopInSettleTime().poll(), /stopped/);
    editJournal(entry => {
      assert.equal(entry.state, 'claiming');
      delete entry.writtenAt;
    });
    let restarted = queueFor('a');
    await restarted.poll();
    assert.equal(row.claim, '');
    assert.deepEqual(log, []);
    clock += POLL_MS;
    await restarted.poll();
    assert.deepEqual(log, ['start a']);
  });

  it('withdraws an unproven claim from a row that no longer asks to run', async () => {
    await stopAfterWrite();
    row.status = 'Paused';
    row.assignee = 'worker-2';
    await queueFor('a').poll();
    assert.equal(row.claim, '');
    assert.equal(row.status, 'Paused');
    assert.deepEqual(log, []);
  });

  it('keeps the text below a withdrawn claim and an edit made during the withdrawal', async () => {
    let fields = {
      claim: 'note',
      notification: 'note',
    };
    onWrite = land => {
      land();
      throw new Error('stopped');
    };
    await assert.rejects(queueFor('a', { fields }).poll(), /stopped/);
    row.note += '\nCall me first';
    let edited = false;
    let restarted = queueFor('a', {
      fields,
      source: {
        ...source,
        async updateRow(...args) {
          if (!edited) row.description = 'Edited by the owner';
          edited = true;
          return source.updateRow(...args);
        },
      },
    });
    await restarted.poll();
    assert.ok(parseClaim(row.note), 'a changed row is left for the next poll');
    await restarted.poll();
    assert.equal(row.note, 'Call me first');
    assert.equal(row.description, 'Edited by the owner');
    assert.deepEqual(log, []);
  });

  for (let stored of [
    true,
    false,
  ]) {
    it(`holds only its own row when a withdrawal that was ${stored ? 'stored' : 'lost'} is not confirmed`, async () => {
      await stopAfterWrite();
      let other = {
        id: 'B',
        title: 'Another task',
        assignee: 'worker-1',
        status: 'New',
      };
      let rows = [
        row,
        other,
      ];
      let listRows = async () => rows.map((fields, index) => ({
        rowKey: String(index + 1),
        fields: {
          ...fields,
        },
      }));
      let answered = false;
      let started = [];
      let restarted = queueFor('a', {
        source: {
          ...source,
          listRows,
          async updateRow(rowKey, patch, guard, identity) {
            let target = rows[Number(rowKey) - 1];
            assertRowGuard(rowKey, target, guard);
            let check = createWriteCheck({
              rowKey,
              identity,
              patch,
              guard,
              rows: await listRows(),
            });
            let lost = target === row && !answered;
            if (!lost || stored) Object.assign(target, patch);
            if (!lost) return;
            answered = true;
            throw new WriteUnconfirmedError({
              ...check,
              unanswered: true,
            });
          },
        },
        dispatcher: {
          async start(task) {
            started.push(task.taskId);
            return {
              sessionId: `session-${task.taskId}`,
            };
          },
          async status() {
            return 'running';
          },
        },
      });
      let result = await restarted.poll();
      assert.deepEqual(started, ['B'], 'the poll goes on with the other row');
      assert.deepEqual(result.skipped.map(item => [item.taskId, item.reason]), [['A', 'write_unconfirmed']]);

      for (let polls = 0; polls < 2; polls++) {
        clock += POLL_MS;
        await restarted.poll();
      }
      assert.deepEqual(started, ['B', 'A'], 'the held row is claimed again once the withdrawal is settled');
    });
  }

  it('never clears the claim of another installation', async () => {
    await stopAfterWrite();
    let foreign = formatClaim({
      owner: 'worker-1@b',
      token: 'b0b0b0b0b0b0b0b0',
      expiresAt: clock + 60 * POLL_MS,
    });
    row.claim = foreign;
    let restarted = queueFor('a');
    await restarted.poll();
    await restarted.poll();
    assert.equal(row.claim, foreign);
    assert.deepEqual(log, []);
  });

  it('waits the settle time from the claim write, not from the intent', async () => {
    onWrite = land => {
      clock += MAX_WRITE_LAG_MS;
      land();
    };
    let written = clock + MAX_WRITE_LAG_MS;
    await assert.rejects(stopInSettleTime().poll(), /stopped/);
    let left = parseClaim(row.claim).token;
    await queueFor('a').poll();
    assert.equal(clock, written + SETTLE_MS);
    assert.deepEqual(log, ['start a']);
    assert.equal(parseClaim(row.claim).token, left, 'a claim proven in time is taken back');
  });

  it('claims afresh when a proven claim ran out before the restart', async () => {
    await assert.rejects(stopInSettleTime().poll(), /stopped/);
    let left = parseClaim(row.claim);
    clock = left.expiresAt + 1;
    await queueFor('a').poll();
    assert.deepEqual(log, ['start a']);
    assert.notEqual(parseClaim(row.claim).token, left.token);
  });

  it('continues a started task after a restart without claiming it again', async () => {
    await queueFor('a').poll();
    let claim = row.claim;
    clock += POLL_MS;
    let result = await queueFor('a').poll();
    assert.deepEqual(result.claimed, []);
    assert.deepEqual(log, ['start a']);
    assert.equal(row.claim, claim);
    assert.deepEqual(alerts, []);
  });
});
