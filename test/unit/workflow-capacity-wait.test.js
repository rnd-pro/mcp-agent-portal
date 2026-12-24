import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { classifyAdmissionRefusal, isHostWideRefusal } from '../../src/node/admission-refusal.js';

// Agent Pool refusal texts and structured refusals as packages/agent-pool-mcp returns them.
const HOST_CPU_TEXT = '⏸️ Host is constrained (cpu: load 1.8 per CPU). Task not started; it can start when the host recovers.';
const LEGACY_HOST_TEXT = '⏸️ Host is constrained (cpu). Recommended parallel tasks: 7. Task not started.';
const CONCURRENCY_TEXT = '⚠️ Concurrency limit reached (4/4 active tasks). Wait for existing tasks to complete or cancel them first.';
const COOLDOWN_UNTIL = 50_000_000;
const COOLDOWN_TEXT = `⏸️ Provider "claude" cooldown active until ${new Date(COOLDOWN_UNTIL).toISOString()} after a 429/rate-limit response. Task not started.`;
const GROUP_TEXT = '⚠️ Resource group `impl` is at capacity (1/1 active tasks).';

function refusalResult(text, admission = null) {
  return {
    isError: true,
    content: [{ type: 'text', text }],
    ...(admission ? { structuredContent: { admission: { notStarted: true, message: text, ...admission } } } : {}),
  };
}

// An Agent Pool stub whose admission answer the test switches; every accepted delegate starts a task.
function makePool() {
  let pool = {
    answer: null,
    calls: [],
    proxy: {
      requestFromChild: async (server, _method, payload) => {
        if (server !== 'agent-pool') return { content: [{ type: 'text', text: JSON.stringify({ ok: true, files: [] }) }] };
        if (payload?.name !== 'delegate_task') return { content: [{ type: 'text', text: 'ok' }] };
        pool.calls.push(payload.arguments);
        let answer = typeof pool.answer === 'function' ? pool.answer(payload.arguments) : pool.answer;
        if (answer) return answer;
        let taskId = `${String(pool.calls.length).padStart(8, '0')}-0000-4000-8000-000000000000`;
        return { content: [{ type: 'text', text: `Started task ${taskId}` }] };
      },
      chatWsServer: { taskChatMap: new Map() },
    },
  };
  return pool;
}

describe('classifying Agent Pool admission refusals', () => {
  it('reads the structured refusal first and the text of an older pool as a fallback', () => {
    let structured = classifyAdmissionRefusal({ error: 'x', admission: { notStarted: true, reason: 'host_processes', message: 'limit', until: null, retryAfterMs: null, load: { parallelLimit: 3 } } });
    assert.equal(structured.reason, 'host_processes');
    assert.equal(structured.load.parallelLimit, 3);
    assert.equal(classifyAdmissionRefusal(LEGACY_HOST_TEXT).reason, 'host_cpu');
    assert.equal(classifyAdmissionRefusal(CONCURRENCY_TEXT).reason, 'concurrency');
    let cooldown = classifyAdmissionRefusal(COOLDOWN_TEXT, COOLDOWN_UNTIL - 1_000);
    assert.equal(cooldown.reason, 'cooldown');
    assert.equal(cooldown.until, COOLDOWN_UNTIL);
    assert.equal(cooldown.retryAfterMs, 1_000);
    assert.equal(classifyAdmissionRefusal(GROUP_TEXT).reason, 'group_capacity');
    let disabled = {
      error: 'Provider "codex" is disabled on this installation. Task not started; it will not start on this provider.',
      admission: {
        notStarted: true,
        terminal: true,
        reason: 'provider_disabled',
        message: 'disabled',
        until: null,
        retryAfterMs: null,
      },
    };
    assert.equal(classifyAdmissionRefusal(disabled), null, 'a disabled provider fails the run instead of waiting');
    assert.equal(classifyAdmissionRefusal('❌ Agent \'x\' could not be resolved.'), null);
    assert.equal(isHostWideRefusal({ reason: 'host_cpu' }), true);
    assert.equal(isHostWideRefusal({ reason: 'group_capacity' }), false);
    assert.equal(isHostWideRefusal({ reason: 'cooldown' }), false);
    assert.equal(isHostWideRefusal({ reason: 'orchestrator_busy' }), false);
  });
});

describe('workflow board: resource waiting is not failure (F2)', () => {
  let tmpDir;
  let sg;
  let clock;
  let idSeq;
  let pool;
  let service;
  let board;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-capacity-wait-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    clock = 1_000;
    idSeq = 0;
    pool = makePool();
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => clock++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: pool.proxy,
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
    board = service.ensureBoard();
    service.updateWorkflowBoard({ patch: { automation: { globalParallelLimit: 99 } }, actor: 'test', reason: 'test' });
    service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { parallelLimit: 99 } }, actor: 'test', reason: 'test' });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function readyCard(id, overrides = {}) {
    return service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Work item.',
      columnId: 'ready',
      projectId: 'capacity',
      owner: 'orchestrator',
      provider: 'claude',
      model: 'claude-sonnet-5-5',
      acceptanceCriteria: ['Done'],
      actor: 'test',
      ...overrides,
    }).card;
  }

  function enqueue(card) {
    return service.enqueueWorkItem(service.ensureBoard(board.id), service.getCard(card.id), {});
  }

  function runsOf(cardId) {
    return Object.values(sg.get('workflowRuns') || {}).filter(run => run.cardId === cardId);
  }

  function blockedTransitions(cardId) {
    return Object.values(sg.get('workflowTransitions') || {}).filter(event => event.cardId === cardId && event.status === 'blocked');
  }

  function entryOf(cardId) {
    return service.listQueueEntries(board.id).find(entry => entry.cardId === cardId) ?? null;
  }

  function waitingOf(cardId) {
    let detail = service.getWorkflowCardDetail({ cardId });
    return detail.card.waiting ?? null;
  }

  it('drops a queued stage admission when a manual transition moves the card', () => {
    let card = readyCard('queued-audit', { columnId: 'quality-audit' });
    let updated = service.updateWorkItem({
      cardId: card.id,
      expectedVersion: card.version,
      checks: {
        audit: { status: 'pass', evidence: 'Audit approved.' },
        cleanDiff: { status: 'pass', evidence: 'Diff reviewed.' },
        hygiene: { status: 'pass', evidence: 'Hygiene reviewed.' },
      },
    });
    enqueue(updated.card);
    let queued = service.getCard(card.id);
    let audited = service.requestTransition({
      cardId: card.id, fromColumnId: 'quality-audit', toColumnId: 'commit-publish',
      expectedVersion: queued.version, reason: 'Audit approved.',
    });
    assert.equal(audited.status, 'accepted');
    assert.equal(service.getCard(card.id).columnId, 'commit-publish');
    assert.equal(service.getCard(card.id).lifecycle, 'idle');
    assert.equal(entryOf(card.id), null);

    let done = service.requestTransition({
      cardId: card.id, fromColumnId: 'commit-publish', toColumnId: 'done',
      expectedVersion: audited.card.version, reason: 'Closeout approved.',
    });
    assert.equal(done.status, 'accepted');
    assert.equal(service.getCard(card.id).columnId, 'done');
    assert.equal(service.getCard(card.id).version, done.card.version);
    assert.equal(entryOf(card.id), null);

    let execution = readyCard('queued-execution', { columnId: 'in-progress' });
    enqueue(execution);
    let review = service.requestTransition({
      cardId: execution.id, fromColumnId: 'in-progress', toColumnId: 'quality-audit',
      expectedVersion: service.getCard(execution.id).version, reason: 'Ready for audit.',
    });
    assert.equal(review.status, 'accepted');
    assert.equal(service.getCard(execution.id).columnId, 'quality-audit');
    assert.equal(service.getCard(execution.id).lifecycle, 'idle');
    assert.equal(entryOf(execution.id), null);
  });

  it('logs a refused start once with its reason', async () => {
    let warn = mock.method(console, 'warn', () => {});
    try {
      let card = readyCard('logged');
      enqueue(card);
      pool.answer = refusalResult(HOST_CPU_TEXT, { reason: 'host_cpu', until: null, retryAfterMs: null, load: null });
      for (let pass = 1; pass <= 3; pass += 1) await service.drainWorkflowQueue(board.id, {});
      let lines = warn.mock.calls.map(call => String(call.arguments[0])).filter(line => line.includes(`card ${card.id} refused`));
      assert.equal(lines.length, 1);
      assert.match(lines[0], /\(host_cpu\), next try at the next board tick: .*Host is constrained/);
    } finally {
      warn.mock.restore();
    }
  });

  it('keeps a host-refused card queued with no failed run, flag or blocked transition, and admits it after recovery', async () => {
    let card = readyCard('host');
    enqueue(card);
    pool.answer = refusalResult(HOST_CPU_TEXT, { reason: 'host_cpu', until: null, retryAfterMs: null, load: { loadRatio1m: 1.8 } });
    for (let pass = 1; pass <= 3; pass += 1) {
      let drain = await service.drainWorkflowQueue(board.id, {});
      assert.equal(drain.rolledBack.length, 1);
      assert.equal(drain.rolledBack[0].refusal.reason, 'host_cpu');
    }
    let current = service.getCard(card.id);
    assert.deepEqual(runsOf(card.id), []);
    assert.deepEqual(current.recoveryFlags, []);
    assert.equal(blockedTransitions(card.id).length, 0);
    assert.equal(current.lifecycle, 'queued');
    assert.equal(sg.get(`workflowLeases/${card.id}`), undefined);
    let entry = entryOf(card.id);
    assert.equal(entry.capacityWait.reason, 'host_cpu');
    assert.equal(entry.capacityWait.attempts, 3);
    assert.equal(entry.capacityWait.load.loadRatio1m, 1.8);
    assert.equal(waitingOf(card.id).reason, 'capacity');
    assert.equal(waitingOf(card.id).waitClass, 'resource');
    // One capacity queue (Agent Pool's ledger): every retry names the same slot key, project and priority.
    assert.deepEqual([...new Set(pool.calls.map(call => `${call.admission_id}|${call.admission_project}|${call.admission_priority}`))], [
      `${entry.admissionId}|capacity|1`,
    ]);
    // One chat, one goal and one prompt message across the attempts.
    let chat = sg.getChat(current.entityRefs.chatId);
    assert.equal(chat.messages.filter(message => message.role === 'user').length, 1);

    pool.answer = null;
    let drain = await service.drainWorkflowQueue(board.id, {});
    assert.equal(drain.admitted.length, 1);
    current = service.getCard(card.id);
    assert.equal(current.lifecycle, 'running');
    assert.deepEqual(runsOf(card.id).map(run => run.status), ['running']);
    assert.deepEqual(current.recoveryFlags, []);
    assert.equal(entryOf(card.id), null);
    assert.equal(current.entityRefs.chatId, chat.id);
  });

  it('keeps a concurrency-limit refusal queued', async () => {
    let limited = readyCard('limited');
    enqueue(limited);
    pool.answer = refusalResult(CONCURRENCY_TEXT);
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(service.getCard(limited.id).lifecycle, 'queued');
    assert.deepEqual(runsOf(limited.id), []);
    assert.deepEqual(service.getCard(limited.id).recoveryFlags, []);
    assert.equal(entryOf(limited.id).capacityWait.reason, 'concurrency');
    pool.answer = null;
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(service.getCard(limited.id).lifecycle, 'running');
  });

  it('keeps a 429 cooldown refusal queued until its window ends', async () => {
    let cooling = readyCard('cooling');
    enqueue(cooling);
    pool.answer = refusalResult(COOLDOWN_TEXT);
    clock = COOLDOWN_UNTIL - 10_000;
    await service.drainWorkflowQueue(board.id, {});
    let entry = entryOf(cooling.id);
    assert.equal(entry.capacityWait.reason, 'cooldown');
    assert.equal(entry.notBefore, COOLDOWN_UNTIL);
    assert.equal(service.getCard(cooling.id).lifecycle, 'queued');
    assert.deepEqual(runsOf(cooling.id), []);
    assert.equal(waitingOf(cooling.id).dueAt, COOLDOWN_UNTIL);
    service.replyToCard({ cardId: cooling.id, body: 'Additional context.', resolve: false });
    assert.equal(entryOf(cooling.id).notBefore, COOLDOWN_UNTIL);

    pool.answer = null;
    let callsBefore = pool.calls.length;
    let early = await service.drainWorkflowQueue(board.id, {});
    assert.ok(early.skipped.some(item => item.reason === 'not_before'));
    assert.equal(pool.calls.length, callsBefore, 'not asked again before the window ends');
    clock = COOLDOWN_UNTIL + 1;
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(service.getCard(cooling.id).lifecycle, 'running');
  });

  it('asks admission again within minutes, so a card starts soon after a person clears a long wait', async () => {
    let card = readyCard('cleared');
    enqueue(card);
    let until = clock + 5 * 3_600_000;
    pool.answer = refusalResult('claude quota window is used up', { reason: 'quota', until });
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(waitingOf(card.id).dueAt, until, 'the card shows the real reset');
    pool.answer = null;
    clock += 15 * 60_000;
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(service.getCard(card.id).lifecycle, 'running');
  });

  it('starts a card of another provider in the pass where one provider quota is used up', async () => {
    let limited = readyCard('limited', { priority: 'high', projectId: 'quota-a', provider: 'claude', model: 'claude-sonnet-5-5' });
    let other = readyCard('other', { priority: 'low', projectId: 'quota-b', provider: 'codex', model: 'gpt-5.5' });
    enqueue(limited);
    enqueue(other);
    pool.answer = args => (args.route?.provider ?? args.provider) === 'claude'
      ? refusalResult('quota window is used up', { reason: 'quota', until: COOLDOWN_UNTIL })
      : null;
    clock = COOLDOWN_UNTIL - 10_000;
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(entryOf(limited.id).capacityWait.reason, 'quota');
    assert.equal(service.getCard(other.id).lifecycle, 'running');
  });

  it('stops the pass on a host-wide refusal, keeping priority order and places', async () => {
    // Two projects: one project's cards share one orchestrator session and run one turn at a time.
    let low = readyCard('low', { priority: 'low', projectId: 'capacity-low' });
    let high = readyCard('high', { priority: 'high', projectId: 'capacity-high' });
    enqueue(low);
    enqueue(high);
    pool.answer = refusalResult(HOST_CPU_TEXT);
    let drain = await service.drainWorkflowQueue(board.id, {});
    assert.equal(pool.calls.length, 1, 'the second card is not asked while the host refuses');
    assert.equal(pool.calls[0].chat_id, service.getCard(high.id).entityRefs.chatId, 'the high-priority card was asked first');
    assert.ok(drain.skipped.some(item => item.reason === 'host_capacity'));
    assert.equal(service.listQueueEntries(board.id).length, 2);

    pool.answer = null;
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(service.getCard(high.id).lifecycle, 'running');
    assert.equal(service.getCard(low.id).lifecycle, 'running');
  });

  it('deduplicates the queue entry of a waiting card and keeps a dependent behind its upstream', async () => {
    let up = readyCard('up');
    let down = readyCard('down');
    service.linkDependency({ cardId: 'down', dependsOn: ['up'] });
    let first = enqueue(up);
    let second = enqueue(up);
    assert.equal(second.deduped, true);
    assert.equal(second.entry.admissionId, first.entry.admissionId);

    pool.answer = refusalResult(HOST_CPU_TEXT);
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(enqueue(up).deduped, true, 'a waiting card still has its one entry');
    assert.equal(service.getCard(down.id).lifecycle, 'blocked');
    assert.equal(service.listQueueEntries(board.id).length, 1);

    pool.answer = null;
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(service.getCard(up.id).lifecycle, 'running');
    assert.equal(service.getCard(down.id).lifecycle, 'blocked', 'the dependent still waits for its upstream to finish');
  });

  it('enqueues a card whose direct orchestration is refused, so it starts automatically', async () => {
    let card = readyCard('direct');
    pool.answer = refusalResult(HOST_CPU_TEXT);
    let result = await service.orchestrateWorkItem({ cardId: card.id, mode: 'manual' });
    assert.equal(result.ok, false);
    assert.equal(result.waiting, true);
    assert.equal(result.refusal.reason, 'host_cpu');
    assert.equal(result.queueEntry.capacityWait.reason, 'host_cpu');
    assert.equal(service.getCard(card.id).lifecycle, 'queued');
    assert.deepEqual(runsOf(card.id), []);
    assert.deepEqual(service.getCard(card.id).recoveryFlags, []);

    pool.answer = null;
    service.updateWorkflowBoard({ patch: { mode: 'autonomous' }, actor: 'test', reason: 'test' });
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(service.getCard(card.id).lifecycle, 'running');
  });

  it('still records a real delegation error as a failed run', async () => {
    let card = readyCard('broken');
    enqueue(card);
    pool.answer = refusalResult('❌ Agent \'ghost\' could not be resolved.');
    await service.drainWorkflowQueue(board.id, {});
    assert.deepEqual(runsOf(card.id).map(run => run.status), ['failed']);
    assert.deepEqual(service.getCard(card.id).recoveryFlags, ['needs_audit']);
    assert.equal(entryOf(card.id), null);
  });

  it('stops a card whose route is refused in its current stage, with no recovery or retry', async () => {
    let card = readyCard('guarded');
    enqueue(card);
    let message = '❌ Model claude-opus-5-5 is tier premium, above the allowed tier. Nothing was started.';
    pool.answer = {
      isError: true,
      content: [{ type: 'text', text: message }],
      structuredContent: { routing: { refused: true, kind: 'routing', reason: 'tier_guard', message, provider: 'claude', model: 'claude-opus-5-5', tier: 'premium', stage: 'orchestrate' } },
    };
    let drain = await service.drainWorkflowQueue(board.id, {});
    assert.equal(drain.admitted.length, 0);
    let current = service.getCard(card.id);
    assert.equal(current.columnId, 'ready');
    assert.equal(current.lifecycle, 'idle');
    assert.deepEqual(current.recoveryFlags, [], 'no needs_audit: recovery must not retry a refused route');
    assert.equal(current.metadata.orchestratorBlock.cause, 'orchestrator_route_refused');
    assert.match(current.metadata.orchestratorBlock.detail, /orchestrate run of guarded did not start \(routing tier_guard\): No standing owner approval covers role orchestrator, stage orchestrate, model claude-opus-5-5\. Agents cannot add one\. If the owner has already decided this, report it as a missing setting\./);
    assert.doesNotMatch(current.metadata.orchestratorBlock.detail, /add a model/);
    assert.equal(current.metadata.routeRefusal.reason, 'tier_guard');
    let [run] = runsOf(card.id);
    assert.equal(run.status, 'failed');
    assert.equal(run.routing.refused, true);
    assert.equal(run.routing.reason, 'tier_guard');
    assert.equal(entryOf(card.id), null);
    assert.equal(service.getWorkflowCardDetail({ cardId: card.id }).card.refusals[0].reason, 'tier_guard');

    pool.answer = null;
    clock += 10 * 60_000;
    await service.drainWorkflowQueue(board.id, {});
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, new Map(), { drive: true });
    clock += 10 * 60_000;
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, new Map(), { drive: true });
    assert.equal(pool.calls.length, 1, 'nothing is delegated again until new input');
    assert.equal(service.getCard(card.id).columnId, 'ready');
  });

  it('holds a card whose start was refused after extra usage, also once Agent Pool would admit it again', async () => {
    let card = readyCard('extra-usage');
    enqueue(card);
    pool.answer = refusalResult('❌ claude reported extra usage; charge not confirmed. Task not started.', {
      reason: 'paid_credits',
      terminal: true,
      provider: 'claude',
      until: null,
      retryAfterMs: null,
    });
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(service.getCard(card.id).metadata.orchestratorBlock.cause, 'orchestrator_route_refused');
    assert.equal(entryOf(card.id), null);

    pool.answer = null;
    clock += 10 * 60_000;
    await service.drainWorkflowQueue(board.id, {});
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, new Map(), { drive: true });
    assert.equal(pool.calls.length, 1, 'nothing is delegated again until new input');
  });

  for (let [state, answers, blocked] of [
    ['holds the card while the orchestrator is refused too', refused => refused, true],
    ['starts the orchestrator by itself once the refusal has ended', () => null, false],
  ]) {
    it(`returns an audit refused after extra usage to the orchestrator, and ${state}`, async () => {
      let card = readyCard('extra-usage-audit', {
        columnId: 'quality-audit',
        owner: 'qa-engineer',
      });
      let refused = refusalResult('❌ claude reported extra usage; charge not confirmed. Task not started.', {
        reason: 'paid_credits',
        terminal: true,
        provider: 'claude',
        until: null,
        retryAfterMs: null,
      });
      pool.answer = refused;
      await service.orchestrateWorkItem({
        cardId: card.id,
        mode: 'manual',
        force: true,
      });
      assert.equal(service.getCard(card.id).metadata.orchestratorReturns.cause, 'route_refused');

      pool.answer = answers(refused);
      service.updateWorkflowBoard({
        patch: {
          mode: 'autonomous',
        },
        actor: 'test',
        reason: 'test',
      });
      let drive = async () => {
        clock += 10 * 60_000;
        await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, new Map(), { drive: true });
        await service.reconcileWorkflowEscalations({ boardId: board.id });
        clock += 10 * 60_000;
        await service.drainWorkflowQueue(board.id, {});
      };
      await drive();
      assert.deepEqual(pool.calls.map(call => call.stage), [
        'audit',
        'orchestrate',
      ]);
      assert.equal(service.getCard(card.id).metadata.orchestratorBlock?.cause, blocked ? 'orchestrator_route_refused' : undefined);
      if (!blocked) return;
      pool.answer = null;
      await drive();
      assert.equal(pool.calls.length, 2, 'also held after the refusal has ended');
    });
  }

  it('returns an audit whose provider is disabled to the orchestrator instead of re-driving it', async () => {
    let card = readyCard('disabled', { columnId: 'quality-audit', owner: 'qa-engineer' });
    let message = '❌ Provider "codex" is disabled on this installation. Task not started; it will not start on this provider.';
    pool.answer = refusalResult(message, { reason: 'provider_disabled', terminal: true, provider: 'codex', until: null, retryAfterMs: null });
    await service.orchestrateWorkItem({ cardId: card.id, mode: 'manual', force: true });
    let current = service.getCard(card.id);
    assert.equal(current.columnId, 'quality-audit');
    assert.deepEqual(current.recoveryFlags, []);
    assert.equal(current.metadata.escalation.kind, 'rework');
    assert.equal(current.metadata.orchestratorReturns.cause, 'route_refused');
    assert.match(current.metadata.escalation.lastEscalation.detail, /refused the audit route of disabled \(provider provider_disabled\)/);
    assert.deepEqual(runsOf(card.id).map(run => [run.status, run.routing?.reason]), [['failed', 'provider_disabled']]);

    pool.answer = null;
    service.updateWorkflowBoard({ patch: { mode: 'autonomous' }, actor: 'test', reason: 'test' });
    clock += 10 * 60_000;
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, new Map(), { drive: true });
    await service.reconcileWorkflowEscalations({ boardId: board.id });
    clock += 10 * 60_000;
    await service.drainWorkflowQueue(board.id, {});
    assert.equal(service.getCard(card.id).columnId, 'quality-audit', 'the orchestrator turn runs where the card rests');
    assert.equal(pool.calls.filter(call => call.stage === 'audit').length, 1, 'the refused audit is not started again');
    assert.deepEqual(pool.calls.slice(1).map(call => call.stage), ['orchestrate'], 'the orchestrator decides the next route');
  });

  it('answers a completion wait when the card settles, without polling', async () => {
    let card = readyCard('settle');
    let immediate = await service.waitForCardSettlement({ cardId: card.id, timeoutMs: 1_000 });
    assert.equal(immediate.settled, false);
    assert.equal(immediate.cardId, card.id);

    let waiting = service.waitForCardSettlement({ cardId: card.id, timeoutMs: 60_000 });
    let doneColumn = service.ensureBoard(board.id).columns.find(column => column.automation?.action === 'close' && column.automation?.closeKind !== 'rejected');
    let current = service.getCard(card.id);
    sg.commit([{ op: 'set', path: `workflowCards/${card.id}`, value: { ...current, columnId: doneColumn.id, version: current.version + 1 } }], 'test');
    let settled = await waiting;
    assert.equal(settled.settled, true);
    assert.equal(settled.state, 'done');
    assert.equal(settled.columnId, doneColumn.id);
  });
});
