// Independent work proceeds as resources allow. Pool capacity, explicit stage limits,
// dependencies and the queue still hold. The pool is a stub with a switchable host limit; no CLI is spawned.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cardEvidence } from '../../src/iso/workflow-card-facts.js';
import { persistTaskResult } from '../../packages/agent-pool-mcp/src/runner/result-store.js';
import { SlotLedger } from '../../packages/agent-pool-mcp/src/runner/slot-ledger.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import {
  clearFormerParallelLimits,
  createDefaultWorkflowBoard,
  DEFAULT_WORKFLOW_BOARD_ID as BOARD,
} from '../../src/iso/workflow-board.js';

describe('dynamic board concurrency', () => {
  let dir;
  let sg;
  let clock;
  let ids;
  let pool;
  let service;

  function refusal(reason, message) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: message,
        },
      ],
      structuredContent: {
        admission: {
          notStarted: true,
          reason,
          message,
          until: null,
          retryAfterMs: null,
          load: null,
        },
      },
    };
  }

  function makePool() {
    let next = {
      limit: Infinity,
      reason: 'host_processes',
      refuse: null,
      tasks: new Map(),
      asked: 0,
      running: () => [...next.tasks.values()].filter(task => task.status === 'running').length,
    };
    next.proxy = {
      requestFromChild: async (server, _method, payload) => {
        let text = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
        if (server !== 'agent-pool') return text({ ok: true, files: [] });
        if (payload?.name === 'list_tasks') return text({ tasks: [...next.tasks.values()] });
        if (payload?.name !== 'delegate_task') return text('ok');
        next.asked += 1;
        let refused = next.refuse?.(payload.arguments);
        if (refused) return refused;
        if (next.running() >= next.limit) return refusal(next.reason, 'Host is at its agent limit. Task not started.');
        let id = `${String(next.tasks.size + 1).padStart(8, '0')}-0000-4000-8000-000000000000`;
        next.tasks.set(id, {
          id,
          status: 'running',
          admissionId: payload.arguments.admission_id,
          startedAt: clock,
        });
        return { content: [{ type: 'text', text: `Started task ${id}` }] };
      },
      chatWsServer: { taskChatMap: new Map() },
    };
    return next;
  }

  function makeService(worktreeOps) {
    return createWorkflowBoardService({
      stateGraph: sg,
      ledgerDir: dir,
      worktreeOps,
      now: () => clock++,
      makeId: prefix => `${prefix}-${++ids}`,
      projectRoot: dir,
      proxyManager: pool.proxy,
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-dynamic-concurrency-'));
    sg = new StateGraph({
      snapshotPath: path.join(dir, 'state.json'),
      walPath: path.join(dir, 'state.wal'),
      chatsDir: path.join(dir, 'chats'),
    });
    clock = 1_000;
    ids = 0;
    pool = makePool();
    service = makeService();
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function addCard(id, overrides = {}) {
    return service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Work item.',
      columnId: 'in-progress',
      projectId: 'site',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
      actor: 'test',
      ...overrides,
    }).card;
  }

  function queueCards(count, overrides = {}, prefix = 'card') {
    service.updateWorkflowBoard({ patch: { mode: 'armed' }, reason: 'test' });
    return Array.from({ length: count }, (_, index) => {
      let card = addCard(`${prefix}-${String(index).padStart(2, '0')}`, overrides);
      service.enqueueWorkItem(service.ensureBoard(), service.getCard(card.id));
      return card.id;
    });
  }

  function lifecycles(cardIds) {
    let counts = {};
    for (let id of cardIds) {
      let { lifecycle } = service.getCard(id);
      counts[lifecycle] = (counts[lifecycle] ?? 0) + 1;
    }
    return counts;
  }

  let entryOf = cardId => service.listQueueEntries(BOARD).find(entry => entry.cardId === cardId) ?? null;

  function limitStage(columnId, parallelLimit) {
    service.updateWorkflowColumn({ columnId, patch: { automation: { parallelLimit } }, reason: 'test' });
  }

  function finishOne() {
    let task = [...pool.tasks.values()].find(item => item.status === 'running');
    task.status = 'completed';
    task.completedAt = clock;
    task.events = [{ text: 'Done.' }];
    sg.commit([{ op: 'set', path: `tasks/${task.id}`, value: task }], 'test');
  }

  it('starts every eligible card while the host admits, beyond the former limits of 4, 8 and one pass', async () => {
    let cards = queueCards(40);
    await service.reconcileTick.tickOnce();
    assert.deepEqual(lifecycles(cards), { running: 40 });
    assert.equal(pool.running(), 40);
  });

  it('queues the excess with the host reason, asks once per pass while full, and resumes by itself', async () => {
    pool.limit = 5;
    pool.reason = 'host_cpu';
    let cards = queueCards(14);
    await service.reconcileTick.tickOnce();
    assert.deepEqual(lifecycles(cards), { running: 5, queued: 9 });
    for (let id of cards.filter(card => entryOf(card))) {
      assert.equal(entryOf(id).capacityWait.reason, 'host_cpu');
      assert.equal(service.getWorkflowCardDetail({ cardId: id }).card.waiting.reason, 'capacity');
    }

    let asked = pool.asked;
    await service.reconcileTick.tickOnce();
    assert.equal(pool.asked, asked + 1, 'a full host is asked once, not once per card');

    pool.limit = 9;
    await service.reconcileTick.tickOnce();
    assert.deepEqual(lifecycles(cards), { running: 9, queued: 5 });
    pool.limit = Infinity;
    await service.reconcileTick.tickOnce();
    assert.deepEqual(lifecycles(cards), { running: 14 });
    assert.equal(pool.tasks.size, 14, 'each card started once');
  });

  it('asks the next card when Agent Pool ranks another waiter ahead', async () => {
    let cards = queueCards(3);
    let ahead = entryOf(cards[2]).admissionId;
    pool.limit = 1;
    pool.refuse = args => (args.admission_id === ahead || pool.running() ? null : refusal('queued', '1 waiting request is ahead.'));
    await service.drainWorkflowQueue(BOARD, {});
    assert.equal(service.getCard(cards[2]).lifecycle, 'running');
    assert.equal(entryOf(cards[0]).capacityWait.reason, 'queued');
  });

  it('does not turn an unknown local admission refusal into a host outage', async () => {
    let [one, two] = queueCards(2);
    let key = entryOf(one).admissionId;
    pool.refuse = args => args.admission_id === key ? refusal('tool_busy', 'Tool is busy.') : null;
    await service.drainWorkflowQueue(BOARD, {});
    assert.equal(entryOf(one).capacityWait.reason, 'tool_busy');
    assert.equal(service.getCard(two).lifecycle, 'running');
  });

  it('honours an explicit stage limit: the rest waits with a reason, asks nothing and starts as runs end', async () => {
    let cards = queueCards(6);
    limitStage('in-progress', 2);
    await service.reconcileTick.tickOnce();
    assert.deepEqual(lifecycles(cards), { running: 2, queued: 4 });
    assert.equal(pool.asked, 2);
    let queued = cards.filter(id => entryOf(id));
    for (let id of queued) assert.equal(entryOf(id).capacityWait.reason, 'concurrency');
    assert.match(entryOf(queued[0]).capacityWait.message, /2 active runs and capacity 2\. It starts when a run ends/);

    finishOne();
    await service.reconcileTick.tickOnce();
    assert.equal(cards.filter(id => entryOf(id)).length, 3, 'the ended run let one more card start');

    limitStage('in-progress', null);
    assert.equal('parallelLimit' in service.ensureBoard().columns.find(column => column.id === 'in-progress').automation, false);
    await service.reconcileTick.tickOnce();
    assert.equal(cards.filter(id => entryOf(id)).length, 0, 'a removed limit no longer holds anything');
  });

  it('honours an explicit board limit, also equal to a former default, and lets it be removed', async () => {
    let cards = queueCards(12);
    service.updateWorkflowBoard({ patch: { automation: { globalParallelLimit: 8 } }, reason: 'test' });
    service = makeService();
    await service.reconcileTick.tickOnce();
    assert.deepEqual(lifecycles(cards), { running: 8, queued: 4 });
    service.updateWorkflowBoard({ patch: { automation: { globalParallelLimit: null } }, reason: 'test' });
    await service.reconcileTick.tickOnce();
    assert.deepEqual(lifecycles(cards), { running: 12 });
    assert.equal(pool.asked, 12);
  });

  it('admits independent projects without a board override and never duplicates them on restart', async () => {
    let [one] = queueCards(1);
    let [two] = queueCards(1, { projectId: 'other' }, 'other');
    await service.reconcileTick.tickOnce();
    assert.deepEqual(lifecycles([one, two]), { running: 2 });
    service = makeService();
    await service.reconcileTick.tickOnce();
    assert.equal(pool.asked, 2);
  });

  it('protects a file through a pending pause across project aliases without blocking a separate directory', async () => {
    let base = fs.mkdtempSync(path.join(dir, 'base-'));
    let alias = path.join(dir, 'alias');
    fs.symlinkSync(base, alias, 'dir');
    let other = fs.mkdtempSync(path.join(dir, 'other-'));
    let files = ['src/new.js'];
    let [first] = queueCards(1, { cwd: base, files });
    addCard('alias', { projectId: 'second', cwd: alias, files });
    addCard('independent', { cwd: other, files });
    await service.orchestrateWorkItem({ cardId: first });
    await assert.rejects(service.orchestrateWorkItem({ cardId: 'alias' }), /file scope overlaps/);
    await service.controlWorkItem({ cardId: first, action: 'pause', reason: 'Pause at checkpoint' });
    await assert.rejects(service.orchestrateWorkItem({ cardId: 'alias' }), /file scope overlaps/);
    await service.orchestrateWorkItem({ cardId: 'independent' });
    assert.equal(pool.asked, 2);
  });

  it('sees a competing writer that started during the runtime check', async () => {
    let [one, two] = queueCards(2, { files: ['src/shared.js'] });
    sg.commit([{ op: 'set', path: 'workflowRuns/prior', value: {
      id: 'prior', boardId: BOARD, cardId: one, status: 'completed', taskIds: [], roleRouting: { stage: 'execute' },
    } }], 'test');
    let request = pool.proxy.requestFromChild;
    pool.proxy.requestFromChild = async (...args) => {
      if (args[2].name === 'list_tasks') {
        sg.commit([{ op: 'set', path: 'workflowRuns/peer', value: {
          id: 'peer', boardId: BOARD, cardId: two, status: 'running', taskIds: ['peer-task'],
        } }], 'test');
      }
      return request(...args);
    };
    await assert.rejects(service.orchestrateWorkItem({ cardId: one }), /file scope overlaps/);
    assert.equal(pool.asked, 0);
  });

  it('serializes publishing to the same repository without holding another project', async () => {
    let base = fs.mkdtempSync(path.join(dir, 'base-'));
    let alias = path.join(dir, 'alias');
    fs.symlinkSync(base, alias, 'dir');
    let [one] = queueCards(1, { cwd: base, columnId: 'commit-publish' });
    let [two] = queueCards(1, { projectId: 'alias', cwd: alias, columnId: 'commit-publish' }, 'alias');
    let other = fs.mkdtempSync(path.join(dir, 'other-'));
    let [three] = queueCards(1, { projectId: 'other', cwd: other, columnId: 'commit-publish' }, 'other');
    await service.reconcileTick.tickOnce();
    assert.deepEqual(lifecycles([one, two]), { running: 1, queued: 1 });
    assert.equal(service.getCard(three).lifecycle, 'running');
  });

  function setSingleSlot() {
    service.updateWorkflowBoard({ patch: { automation: { globalParallelLimit: 1 } }, reason: 'Explicit single slot' });
  }

  it('retains an explicit single slot across restart and wakes exactly one waiter on completion', async () => {
    setSingleSlot();
    let cards = queueCards(3);
    await service.reconcileTick.tickOnce();
    assert.deepEqual(lifecycles(cards), { running: 1, queued: 2 });
    service = makeService();
    await service.reconcileTick.tickOnce();
    assert.equal(pool.asked, 1);
    finishOne();
    await service.reconcileTick.tickOnce();
    await service.reconcileTick.tickOnce();
    assert.equal(pool.asked, 2);
    assert.equal(pool.running(), 1);
  });

  it('rechecks the slot after concurrent preflight and queues the current card with its reply', async () => {
    let { promise, resolve } = Promise.withResolvers();
    service = makeService({ isGitRepo: () => promise });
    service.updateWorkflowBoard({
      patch: { mode: 'autonomous', automation: { worktreeIsolation: true, globalParallelLimit: 1 } }, reason: 'Check admission race',
    });
    addCard('one');
    addCard('two');
    let first = service.orchestrateWorkItem({ cardId: 'one' });
    let second = service.orchestrateWorkItem({ cardId: 'two' });
    let metadata = service.getCard('two').metadata;
    sg.merge('workflowCards/two', { metadata: { ...metadata, returns: [{ id: 'late-reply' }] } });
    resolve(false);
    let results = await Promise.all([first, second]);
    assert.equal(results[1].waiting, true);
    assert.equal(pool.asked, 1);
    assert.equal(service.getCard('two').metadata.returns[0].id, 'late-reply');
  });

  it('starts a card that a person starts again also when the last slot fills during the preflight', async () => {
    let { promise, resolve } = Promise.withResolvers();
    let checks = 0;
    service = makeService({
      isGitRepo: () => {
        checks += 1;
        return promise;
      },
    });
    service.updateWorkflowBoard({
      patch: {
        mode: 'autonomous',
        automation: {
          worktreeIsolation: true,
          globalParallelLimit: 2,
        },
      },
      reason: 'Check admission race',
    });
    addCard('one');
    addCard('two');
    sg.merge('workflowCards/two', {
      metadata: {
        ...service.getCard('two').metadata,
        orchestratorBlock: {
          cause: 'stopped_by_person',
          byControl: true,
          detail: 'Stopped by the owner.',
          at: 1,
        },
      },
    });
    let second = service.orchestrateWorkItem({ cardId: 'two' });
    assert.ok(checks > 0);
    service.updateWorkflowBoard({ patch: { automation: { globalParallelLimit: 1 } }, reason: 'One slot' });
    sg.merge('workflowRuns/peer', { id: 'peer', boardId: BOARD, cardId: 'one', status: 'running', taskIds: ['peer-task'] });
    resolve(false);
    assert.equal((await second).waiting, true);
    assert.equal(service.getCard('two').metadata.orchestratorBlock, undefined, 'the stop is lifted while the card waits');
    assert.ok(entryOf('two'));
  });

  it('keeps a live slot through a pause request and scopes force to the requested card', async () => {
    setSingleSlot();
    let [first, second] = queueCards(2);
    await service.drainWorkflowQueue(BOARD, { force: true });
    assert.equal(pool.asked, 1);
    let same = await service.orchestrateWorkItem({ cardId: first, force: true });
    assert.equal(same.idempotent, true);
    let forced = await service.orchestrateWorkItem({ cardId: second, force: true });
    assert.equal(forced.waiting, true);
    await service.controlWorkItem({ cardId: first, action: 'pause', reason: 'Pause at checkpoint' });
    await service.drainWorkflowQueue(BOARD, {});
    assert.equal(pool.asked, 1);
    assert.equal(entryOf(second).capacityWait.reason, 'concurrency');
    finishOne();
    await service.reconcileTick.tickOnce();
    assert.equal(pool.asked, 2);
    let paused = Object.values(sg.get('workflowRuns')).find(run => run.cardId === first);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.suspension.reachedAt, null);
    assert.ok(paused.suspension.settledAt);
    assert.match(cardEvidence({ runs: [paused] }).find(item => item.kind === 'suspension').detail, /task finished/);
  });

  it('keeps the slot while a paused dispatch is still waiting for its task ID', async () => {
    setSingleSlot();
    let [first, second] = queueCards(2);
    let request = pool.proxy.requestFromChild;
    let waiting;
    pool.proxy.requestFromChild = async (...args) => {
      if (args[2]?.name === 'delegate_task' && waiting === undefined) {
        waiting = false;
        await service.controlWorkItem({ cardId: first, action: 'pause', reason: 'Pause during dispatch' });
        waiting = (await service.orchestrateWorkItem({ cardId: second })).waiting;
      }
      return request(...args);
    };
    await service.orchestrateWorkItem({ cardId: first });
    assert.equal(waiting, true);
    assert.equal(pool.asked, 1);
  });

  it('retries a lost pause request after late acknowledgement without delegating again', async () => {
    let [first] = queueCards(1);
    let request = pool.proxy.requestFromChild;
    let calls = 0;
    pool.proxy.requestFromChild = async (...args) => {
      if (args[2].name === 'delegate_task') {
        await service.controlWorkItem({ cardId: first, action: 'pause', reason: 'Pause during dispatch' });
      }
      if (args[2].name === 'suspend_task') {
        if (++calls === 1) throw new Error('Connection closed');
        return { content: [{ type: 'text', text: JSON.stringify({ requested: true }) }] };
      }
      return request(...args);
    };
    let { run } = await service.orchestrateWorkItem({ cardId: first });
    assert.equal(sg.get(`workflowRuns/${run.id}`).suspension.pendingRequest, true);
    await service.reconcileTick.tickOnce();
    await service.reconcileTick.tickOnce();
    assert.equal(calls, 2);
    assert.equal(pool.asked, 1);
    assert.equal(sg.get(`workflowRuns/${run.id}`).suspension.pendingRequest, undefined);
  });

  it('keeps the cause and delay of a direct capacity refusal on the original queue entry', async () => {
    let [cardId] = queueCards(1);
    let key = entryOf(cardId).admissionId;
    let denied = refusal('host_memory', 'Waiting for memory.');
    denied.structuredContent.admission.until = clock + 4000;
    pool.refuse = () => denied;
    await service.orchestrateWorkItem({ cardId });
    let entry = entryOf(cardId);
    assert.equal(entry.admissionId, key);
    assert.equal(entry.capacityWait?.reason, 'host_memory');
    assert.equal(entry.notBefore, denied.structuredContent.admission.until);
    pool.refuse = null;
    await service.drainWorkflowQueue(BOARD);
    assert.equal(pool.asked, 1);
    clock += 4000;
    await service.drainWorkflowQueue(BOARD);
    assert.equal(pool.asked, 2);
    assert.equal(entryOf(cardId), null);
  });

  for (let direct of [true, false]) {
    it(`preserves control before a late ${direct ? 'direct' : 'queued'} admission refusal`, async () => {
      let [cardId] = queueCards(1);
      let old = entryOf(cardId).admissionId;
      let replacement;
      let action = direct ? 'stop' : 'cancel';
      pool.refuse = async () => {
        pool.refuse = null;
        await service.controlWorkItem({ cardId, action, reason: 'Withdraw the pending request.' });
        if (direct) replacement = await service.orchestrateWorkItem({ cardId });
        return refusal('host_memory', 'The first request did not start.');
      };
      if (direct) await service.orchestrateWorkItem({ cardId });
      else await service.drainWorkflowQueue(BOARD);
      await service.drainWorkflowQueue(BOARD);
      let original = service.getRunsForCard(cardId).find(run => run.admissionId === old);
      assert.equal(original?.status, direct ? 'stopped' : 'cancelled');
      assert.equal(entryOf(cardId), null);
      assert.ok(!sg.get(`workflowAdmissions/${old}`));
      assert.equal(pool.asked, direct ? 2 : 1);
      if (direct) {
        assert.notEqual(replacement.run.admissionId, old);
        assert.equal(sg.get(`workflowLeases/${cardId}`)?.runId, replacement.run.id);
        assert.equal(service.getCard(cardId).lifecycle, 'running');
      } else {
        assert.equal(service.getCard(cardId).lifecycle, 'idle');
      }
    });
  }

  it('attaches a late start to the stopped run and keeps its replacement live', async () => {
    let [cardId] = queueCards(1);
    let old = entryOf(cardId).admissionId;
    let request = pool.proxy.requestFromChild;
    let stopped = [];
    let replacement;
    pool.proxy.requestFromChild = async (server, method, payload) => {
      if (payload?.name === 'delegate_task' && payload.arguments.admission_id === old && !replacement) {
        await service.controlWorkItem({ cardId, action: 'stop' });
        replacement = await service.orchestrateWorkItem({ cardId });
      }
      if (payload?.name === 'finish_task') {
        stopped.push(payload.arguments.task_id);
        return {
          content: [],
          structuredContent: {
            stop: {
              ended: true,
              reason: null,
              processes: [],
            },
          },
        };
      }
      return request(server, method, payload);
    };
    await service.orchestrateWorkItem({ cardId });
    let original = service.getRunsForCard(cardId).find(run => run.admissionId === old);
    assert.equal(original.status, 'stopped');
    assert.equal(original.taskIds.length, 1);
    assert.deepEqual(stopped, original.taskIds);
    assert.notDeepEqual(stopped, replacement.run.taskIds);
    assert.equal(sg.get(`workflowLeases/${cardId}`).runId, replacement.run.id);
    assert.equal(service.getCard(cardId).lifecycle, 'running');
    assert.equal(entryOf(cardId), null);
  });

  it('keeps the same admission when a direct start waits for resources', async () => {
    service.updateWorkflowBoard({ patch: { mode: 'armed' }, reason: 'test' });
    let card = addCard('direct');
    let key;
    pool.refuse = args => {
      key = args.admission_id;
      let peer = addCard('peer');
      service.enqueueWorkItem(service.ensureBoard(), peer, { notBefore: clock + 60_000 });
      return refusal('host_processes', 'No free slot');
    };
    await service.orchestrateWorkItem({ cardId: card.id });
    assert.ok(key);
    assert.equal(entryOf(card.id).admissionId, key);
    pool.refuse = null;
    await service.reconcileTick.tickOnce();
    assert.equal([...pool.tasks.values()][0].admissionId, key);
  });

  async function reloadDispatch(direct = false, pause = true, overrides = {}) {
    setSingleSlot();
    let [first, second] = queueCards(2, overrides);
    let request = pool.proxy.requestFromChild;
    let suspended = [];
    let ledger = new SlotLedger({ dir });
    let original = sg;
    let interrupted = false;
    pool.proxy.requestFromChild = async (...args) => {
      let payload = args[2];
      if (payload.name === 'suspend_task') {
        suspended.push(payload.arguments.task_id);
        return { content: [{ type: 'text', text: JSON.stringify({ requested: true }) }] };
      }
      if (payload.name === 'delegate_task' && !interrupted) {
        interrupted = true;
        if (pause) await service.controlWorkItem({ cardId: first, action: 'pause', reason: 'Hold dispatch' });
        await sg.flushChatWrites();
        sg.flush();
        fs.copyFileSync(path.join(dir, 'state.json'), path.join(dir, 'reload.json'));
        sg = new StateGraph({
          snapshotPath: path.join(dir, 'reload.json'),
          walPath: path.join(dir, 'reload.wal'),
          chatsDir: path.join(dir, 'reloaded-chats'),
        });
        sg.load();
        service = makeService();
      }
      return request(...args);
    };
    if (direct) await service.orchestrateWorkItem({ cardId: first });
    else await service.drainWorkflowQueue(BOARD, { maxAdmissions: 1 });
    await original.flushChatWrites();
    original.flush();
    let run = Object.values(sg.get('workflowRuns')).find(item => item.cardId === first);
    assert.equal(run.taskIds.length, 0);
    let task = [...pool.tasks.values()][0];
    assert.ok(task.admissionId);
    assert.equal(run.admissionId, task.admissionId);
    let attempt = await service.orchestrateWorkItem({ cardId: second });
    assert.equal(attempt.waiting, true);
    suspended.length = 0;
    clock += pause ? 3_600_000 : 660_000;
    if (pause) await service.reconcileWorkflowAdmissions({ boardId: BOARD });
    assert.equal(Boolean(sg.get(`workflowAdmissions/${run.admissionId}`)), !direct);
    await ledger.acquire({ admissionId: task.admissionId, groupKey: 'test', limit: 1 });
    await ledger.redeem({ admissionId: task.admissionId, taskId: task.id, pid: process.pid });
    return { first, run, task, ledger, suspended };
  }

  it('keeps the original dispatch when the owner resumes before its task is identified', async () => {
    let { first, run, task, suspended } = await reloadDispatch();
    service.resumeWorkItem({ cardId: first, reason: 'Hold dispatch' });
    sg.commit([{ op: 'set', path: `tasks/${task.id}`, value: { id: task.id, status: 'running' } }], 'test');
    await service.reconcileTick.tickOnce();
    await service.reconcileTick.tickOnce();
    assert.deepEqual(suspended, []);
    assert.deepEqual(sg.get(`workflowRuns/${run.id}`).taskIds, [task.id]);
    assert.equal(pool.asked, 1);
    assert.equal(entryOf(first), null);
  });

  async function checkEarlyCompletion(resumeEarly, direct = false) {
    let { first, run, task, ledger, suspended } = await reloadDispatch(direct);
    task.status = 'completed';
    persistTaskResult({
      taskId: task.id, admissionId: task.admissionId, status: 'done', completedAt: clock++, result: { response: 'Done' },
    }, { dir });
    await ledger.release({ admissionId: task.admissionId });
    if (resumeEarly) service.resumeWorkItem({ cardId: first, reason: 'Hold dispatch' });
    await service.reconcileTick.tickOnce();
    assert.equal(sg.get(`tasks/${task.id}`).continuity.outcome, 'adopted');
    assert.deepEqual(suspended, []);
    // A fresh return to the orchestrator may already be queued, but the dispatch itself must be retired.
    assert.ok(!sg.get(`workflowQueueEntries/${run.admissionId}`));
    if (entryOf(first)) assert.equal(entryOf(first).launch.trigger, 'return');
    assert.ok(!sg.get(`workflowAdmissions/${run.admissionId}`));
    assert.ok(!sg.get(`workflowAdmissionResolution/${first}`));
    if (!resumeEarly) {
      assert.ok(sg.get(`workflowRuns/${run.id}`).suspension.settledAt);
      service.resumeWorkItem({ cardId: first, reason: 'Hold dispatch' });
    }
    await service.reconcileTick.tickOnce();
    assert.equal(sg.get(`workflowRuns/${run.id}`).status, 'completed');
    assert.equal(pool.asked, 2);
    assert.equal(service.getCard('card-01').lifecycle, 'running');
  }

  it('pins the audit inputs before an unpaused dispatch can lose its callback', async () => {
    let { run, task } = await reloadDispatch(false, false, { columnId: 'quality-audit' });
    assert.equal(run.roleRouting.stage, 'audit');
    assert.ok(run.auditRevision?.scopeRevision);
    await service.reconcileWorkflowAdmissions({ boardId: BOARD });
    let recovered = sg.get(`workflowRuns/${run.id}`);
    assert.deepEqual(recovered.taskIds, [task.id]);
    assert.deepEqual(recovered.auditRevision, run.auditRevision);
    assert.ok(!service.getCard(run.cardId).metadata.executedByAgents?.includes(run.leaseOwner));
  });

  it('preserves an acknowledged unpaused run after restart before queue promotion', async () => {
    let { first, run, task } = await reloadDispatch(false, false);
    // The run and task were persisted, but the queue promotion did not commit.
    sg.commit([
      { op: 'set', path: `workflowRuns/${run.id}`, value: { ...run, status: 'running', taskIds: [task.id] } },
      { op: 'set', path: `tasks/${task.id}`, value: { id: task.id, workflowRunId: run.id, status: 'running' } },
    ], 'test');
    await service.reconcileWorkflowAdmissions({ boardId: BOARD });
    assert.equal(sg.get(`workflowRuns/${run.id}`).status, 'running');
    assert.equal(service.getCard(first).lifecycle, 'running');
    assert.ok(!sg.get(`workflowAdmissions/${run.admissionId}`));
    assert.equal(entryOf(first), null);
    assert.equal(pool.asked, 1);
  });

  it('links an unpaused running slot and later adopts its receipt without a callback', async () => {
    let { run, task, ledger } = await reloadDispatch(false, false);
    await service.reconcileWorkflowAdmissions({ boardId: BOARD });
    assert.deepEqual(sg.get(`workflowRuns/${run.id}`).taskIds, [task.id]);
    assert.equal(pool.asked, 1);
    pool.tasks.delete(task.id);
    persistTaskResult({
      taskId: task.id, admissionId: task.admissionId, status: 'done', completedAt: clock++, result: { response: 'Done' },
    }, { dir });
    await ledger.release({ admissionId: task.admissionId });
    await service.reconcileTick.tickOnce();
    assert.equal(sg.get(`workflowRuns/${run.id}`).status, 'completed');
  });

  for (let direct of [false, true]) {
    it('recovers an unpaused ' + (direct ? 'direct' : 'queued') + ' completion before retry after restart', async () => {
      let { first, run, task, ledger, suspended } = await reloadDispatch(direct, false);
      task.status = 'completed';
      persistTaskResult({
        taskId: task.id, admissionId: task.admissionId, status: 'done', completedAt: clock++, result: { response: 'Done' },
      }, { dir });
      await ledger.release({ admissionId: task.admissionId });
      await service.reconcileWorkflowAdmissions({ boardId: BOARD });
      await service.reconcileTick.tickOnce();
      await service.reconcileTick.tickOnce();
      let settled = sg.get(`workflowRuns/${run.id}`);
      assert.equal(settled.status, 'completed');
      assert.deepEqual(settled.taskIds, [task.id]);
      assert.ok(!settled.suspension);
      let metadata = service.getCard(first).metadata;
      assert.ok(run.dispatchPrincipal && metadata.executedBy.includes(run.dispatchPrincipal));
      assert.ok(metadata.executedByAgents.includes(run.leaseOwner));
      assert.ok(metadata.implementedByAgents.includes(run.leaseOwner));
      assert.deepEqual(suspended, []);
      assert.ok(!sg.get(`workflowQueueEntries/${run.admissionId}`));
      assert.equal(service.getRunsForCard(first).filter(item => item.admissionId === task.admissionId).length, 1);
    });
  }

  it('adopts completion after a direct start of an already queued card', () => checkEarlyCompletion(true, true));
  it('adopts completion after release while the card remains paused', () => checkEarlyCompletion(false));
  it('adopts completion after release when resumed before the first poll', () => checkEarlyCompletion(true));

  it('reloads a pause before dispatch acknowledgement and links only the original task', async () => {
    let { first, run, task, ledger, suspended } = await reloadDispatch();
    sg.commit([{ op: 'set', path: `tasks/${task.id}`, value: { id: task.id, status: 'running' } }], 'test');
    await service.reconcileTick.tickOnce();
    await service.reconcileTick.tickOnce();
    assert.deepEqual(suspended, [task.id]);
    assert.deepEqual(sg.get(`workflowRuns/${run.id}`).taskIds, [task.id]);
    assert.equal(pool.asked, 1);
    assert.equal(entryOf(first), null);
    assert.ok(!sg.get(`workflowAdmissions/${run.admissionId}`));
    await ledger.release({ admissionId: task.admissionId });
    finishOne();
    await service.reconcileTick.tickOnce();
    assert.equal(sg.get(`workflowRuns/${run.id}`).status, 'paused');
    assert.ok(sg.get(`workflowRuns/${run.id}`).suspension.settledAt);
    assert.equal(pool.asked, 2);
    service.resumeWorkItem({ cardId: first, reason: 'Hold dispatch' });
    await service.reconcileTick.tickOnce();
    assert.equal(pool.asked, 2);
    assert.equal(sg.get(`workflowRuns/${run.id}`).status, 'completed');
  });

  it('queues a direct start over an explicit board limit instead of failing it', async () => {
    setSingleSlot();
    let [first, second] = queueCards(1).concat(addCard('direct').id);
    await service.drainWorkflowQueue(BOARD, {});
    assert.equal(service.getCard(first).lifecycle, 'running');
    let result = await service.orchestrateWorkItem({ cardId: second, mode: 'manual' });
    assert.equal(result.waiting, true);
    assert.equal(result.queueEntry.capacityWait.reason, 'concurrency');
    assert.equal(service.getCard(second).lifecycle, 'queued');
  });

  it('does not lose an audit that entered its stage while an explicit limit was full', async () => {
    service.updateWorkflowBoard({ patch: { mode: 'armed' }, reason: 'test' });
    limitStage('quality-audit', 1);
    let cards = ['audit-a', 'audit-b', 'audit-c'];
    for (let id of cards) {
      let card = addCard(id);
      await service.requestWorkflowTransition({
        cardId: id,
        fromColumnId: 'in-progress',
        toColumnId: 'quality-audit',
        expectedVersion: card.version,
        reason: 'Ready for audit.',
      });
    }
    assert.deepEqual(lifecycles(cards), { running: 1, queued: 2 });
    limitStage('quality-audit', null);
    await service.drainWorkflowQueue(BOARD, {});
    assert.deepEqual(lifecycles(cards), { running: 3 });
  });

  it('lets a card start behind more waiting cards than one pass takes', async () => {
    let limited = queueCards(40, {}, 'limited');
    limitStage('in-progress', 1);
    let [audit] = queueCards(1, { columnId: 'quality-audit' }, 'audit');
    await service.drainWorkflowQueue(BOARD, {});
    assert.deepEqual(lifecycles(limited), { running: 1, queued: 39 });
    assert.equal(service.getCard(audit).lifecycle, 'running');

    let turns = queueCards(40, { columnId: 'ready', projectId: 'docs' }, 'turn');
    let [work] = queueCards(1, { columnId: 'quality-audit', projectId: 'docs' }, 'work');
    await service.drainWorkflowQueue(BOARD, {});
    assert.deepEqual(lifecycles(turns), { running: 1, queued: 39 }, 'one orchestrator turn per project session');
    assert.equal(service.getCard(work).lifecycle, 'running');
  });

  it('keeps a dependent card behind its upstream with ample capacity', async () => {
    let [upstream] = queueCards(1);
    addCard('dependent');
    service.linkDependency({ cardId: 'dependent', dependsOn: [upstream] });
    await service.reconcileTick.tickOnce();
    assert.equal(service.getCard(upstream).lifecycle, 'running');
    assert.equal(service.getCard('dependent').lifecycle, 'blocked');
  });

  it('clears the former defaults of a persisted board once, keeps other values and records it', () => {
    let stored = createDefaultWorkflowBoard({ now: 1 });
    stored.automation.globalParallelLimit = 8;
    let former = {
      ready: 4,
      'in-progress': 3,
      'quality-audit': 2,
      'commit-publish': 1,
    };
    for (let column of stored.columns) {
      if (former[column.id]) column.automation.parallelLimit = former[column.id];
    }
    let custom = {
      ...stored,
      id: 'custom',
      automation: { ...stored.automation, globalParallelLimit: 5 },
      columns: stored.columns.map(column => (column.id === 'ready'
        ? { ...column, automation: { ...column.automation, action: 'classify' } }
        : { ...column, automation: { ...column.automation, parallelLimit: undefined } })),
    };
    sg.commit([
      { op: 'set', path: `workflowBoards/${BOARD}`, value: stored },
      { op: 'set', path: 'workflowBoards/custom', value: custom },
      { op: 'set', path: 'workflowSchema', value: { version: 2 } },
    ], 'seed');

    let limits = board => Object.fromEntries(board.columns
      .filter(column => column.automation.parallelLimit)
      .map(column => [column.id, column.automation.parallelLimit]));
    let board = service.ensureBoard();
    assert.equal(board.automation.globalParallelLimit, undefined);
    assert.deepEqual(limits(board), { 'in-progress': 3, 'commit-publish': 1 });
    let other = sg.get('workflowBoards/custom');
    assert.equal(other.automation.globalParallelLimit, 5);
    assert.deepEqual(limits(other), { ready: 4 }, 'the same number on another stage was never a default');
    let events = service.listEvents({ eventTypes: ['board_update'] });
    assert.equal(events.length, 1);
    assert.match(events[0].reason, /board 8, ready 4, quality-audit 2/);

    limitStage('ready', 4);
    service = makeService();
    assert.equal(limits(service.ensureBoard()).ready, 4, 'a limit set after the migration stays');
    assert.deepEqual(clearFormerParallelLimits(createDefaultWorkflowBoard({ now: 1 })).cleared, []);
  });
});
