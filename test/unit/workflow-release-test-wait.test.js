// A release test that waits for a host lease has no time limit, so it must not hold the single-flight
// reconcile tick: the other cards keep moving and the waiting card says what it waits for.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';

const TICK_LIMIT_MS = 5000;

describe('release tests outside the reconcile tick', () => {
  let tmpDir;
  let sg;
  let now;
  let started;
  let lease;
  let service;

  function git(args, cwd) {
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], {
      cwd,
      encoding: 'utf8',
    }).trim();
  }

  function createRepo(name) {
    let dir = path.join(tmpDir, name);
    fs.mkdirSync(dir);
    git(['init', '-q'], dir);
    git(['commit', '-q', '--allow-empty', '-m', 'base'], dir);
    fs.writeFileSync(path.join(dir, 'work.js'), 'export let value = 1;\n');
    return { dir, baseSha: git(['rev-parse', 'HEAD'], dir) };
  }

  // A card in quality-audit with a finished audit run an independent reviewer signed.
  function plantAuditedCard(id) {
    let { dir, baseSha } = createRepo(id);
    service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Work item.',
      columnId: 'in-progress',
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
      actor: 'test',
    });
    service.createOrUpdateCard({
      cardId: id,
      checks: { audit: 'passed' },
    }, humanPrincipal({ id: 'code-reviewer', label: 'code-reviewer' }));
    let card = service.getCard(id);
    sg.commit([
      {
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...card,
          columnId: 'quality-audit',
          lifecycle: 'idle',
          metadata: {
            ...card.metadata,
            worktree: { path: dir, branch: 'main', baseRef: 'main', baseSha, repoRoot: dir },
          },
        },
      },
      {
        op: 'set',
        path: `workflowRuns/run-${id}`,
        value: {
          schema: 'workflow-run/v1',
          id: `run-${id}`,
          boardId: DEFAULT_WORKFLOW_BOARD_ID,
          cardId: id,
          status: 'completed',
          taskIds: [`task-${id}`],
          startedAt: 900,
          updatedAt: 950,
          completedAt: 950,
          leaseOwner: 'code-reviewer',
        },
      },
    ], 'test:plant-audited');
    return dir;
  }

  async function tick() {
    let timer;
    let limit = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('the reconcile tick is blocked')), TICK_LIMIT_MS);
    });
    try {
      return await Promise.race([service.reconcileTick.tickOnce(), limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  let startsOf = id => started.filter(item => path.basename(item.cwd) === id);
  let pendingDecision = id => service.getCard(id).metadata.commitDecisionPending?.runId ?? null;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-test-wait-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    now = 1000;
    started = [];
    lease = {
      state: 'waiting',
      requestedAt: 1234,
      wait: { reason: 'host_memory', detail: 'memory pressure level 2' },
    };
    let idSeq = 0;
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: {
        requestFromChild: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
        chatWsServer: { taskChatMap: new Map() },
      },
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
      // The suite of `waits*` cards stays queued until the test settles it; any other suite passes at once.
      probeReleaseTests: (cwd, { signal, onStart } = {}) => new Promise((resolve) => {
        started.push({ cwd, resolve, signal });
        onStart?.(4000 + started.length);
        signal?.addEventListener('abort', () => resolve({ available: false }));
        if (!path.basename(cwd).startsWith('waits')) resolve({ available: true, passed: true });
      }),
      readReleaseTestLease: () => lease,
    });
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
  });

  afterEach(async () => {
    service.reconcileTick.stop();
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('keeps reconciling other cards while a release test waits for the host', async () => {
    plantAuditedCard('waits');
    plantAuditedCard('other');

    await tick();

    assert.equal(pendingDecision('other'), 'run-other');
    assert.equal(pendingDecision('waits'), null);
    let waiting = service.cardWaiting('waits');
    assert.equal(waiting.reason, 'capacity');
    assert.equal(waiting.cause, 'host_memory');
    assert.equal(waiting.waitClass, 'resource');
    assert.equal(waiting.since, 1234);
    assert.match(waiting.message, /memory pressure level 2/);
    assert.deepEqual(service.auditBoardLiveness(DEFAULT_WORKFLOW_BOARD_ID).frozen, []);
  });

  it('shows the wait through every service instance over the same board state', async () => {
    plantAuditedCard('waits');
    await tick();

    let httpService = createWorkflowBoardService({
      stateGraph: sg,
      projectRoot: tmpDir,
      readReleaseTestLease: () => lease,
    });
    assert.equal(httpService.cardWaiting('waits').cause, 'host_memory');
  });

  it('starts one test per card and revision and takes its result on a later tick', async () => {
    plantAuditedCard('waits');
    await tick();
    await tick();
    assert.equal(startsOf('waits').length, 1);

    lease = { state: 'running', requestedAt: 1234, startedAt: 2345, wait: null };
    assert.equal(service.cardWaiting('waits').reason, 'release_tests');

    startsOf('waits')[0].resolve({
      available: true,
      passed: false,
      failing: 1,
      failingNames: ['broken thing'],
      reason: 'unit tests failed (1 failing)',
    });
    await tick();

    assert.equal(startsOf('waits').length, 1);
    assert.equal(pendingDecision('waits'), 'run-waits');
    assert.deepEqual(service.getCard('waits').metadata.releaseTests.failingNames, ['broken thing']);
    assert.notEqual(service.cardWaiting('waits')?.reason, 'release_tests');
  });

  it('cancels a queued test of an older revision and starts one for the current work', async () => {
    let dir = plantAuditedCard('waits');
    await tick();
    fs.writeFileSync(path.join(dir, 'work.js'), 'export let value = 2;\n');
    await tick();

    let [old, current] = startsOf('waits');
    assert.equal(startsOf('waits').length, 2);
    assert.equal(old.signal.aborted, true);
    assert.equal(current.signal.aborted, false);
    assert.equal(service.cardWaiting('waits').reason, 'capacity');
    assert.equal(pendingDecision('waits'), null);
  });

  it('gives up a test that stays queued past the limit and records that it did not run', async () => {
    plantAuditedCard('waits');
    await tick();
    now += 15 * 60_000;
    await tick();
    await tick();

    assert.equal(startsOf('waits').length, 1);
    assert.equal(startsOf('waits')[0].signal.aborted, true);
    assert.equal(pendingDecision('waits'), 'run-waits');
    assert.equal(service.getCard('waits').metadata.releaseTests.status, 'not_run');
    assert.match(service.getCard('waits').metadata.releaseTests.reason, /memory pressure level 2/);
  });

  it('cancels the test of a card that left the audit column, and every test on stop', async () => {
    plantAuditedCard('waits');
    plantAuditedCard('waits-too');
    await tick();
    sg.commit([{
      op: 'set',
      path: 'workflowCards/waits',
      value: { ...service.getCard('waits'), columnId: 'done' },
    }], 'test:move');
    await tick();
    assert.equal(startsOf('waits')[0].signal.aborted, true);
    assert.equal(startsOf('waits-too')[0].signal.aborted, false);

    service.reconcileTick.stop();
    assert.equal(startsOf('waits-too')[0].signal.aborted, true);
  });
});
