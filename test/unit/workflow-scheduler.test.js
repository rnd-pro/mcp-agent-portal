import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID, checkPassed } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';

// A delegate stub that mirrors the agent-pool slot ledger: it reserves a capacity slot keyed by
// `admission_id` under a per-group limit, idempotent on admissionId (a re-drive of the same
// admissionId yields zero extra reservations), and returns the at-capacity rejection text the real
// agent-pool returns so the board's drain branches on it exactly. `release(admissionId)` frees a
// slot — used to prove the next drain admits one more. No real CLI is ever spawned.
function makeLedgerProxy({ groupLimits = {}, defaultLimit = Infinity } = {}) {
  let slots = new Map(); // admissionId -> { groupKey, taskId }
  let taskSeq = 0;
  let calls = [];
  function activeForGroup(groupKey) {
    let count = 0;
    for (let slot of slots.values()) if (slot.groupKey === groupKey) count += 1;
    return count;
  }
  let proxy = {
    requestFromChild: async (server, _method, payload) => {
      calls.push({ server, payload });
      if (server === 'project-graph') {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, skeleton: {}, files: [] }) }] };
      }
      if (server !== 'agent-pool') {
        return { content: [{ type: 'text', text: 'ok' }] };
      }
      let args = payload?.arguments ?? {};
      // release_slot: the reconcile-path release seam. The real agent-pool does not expose this tool
      // yet (the dead-pid sweep self-heals); the stub implements it so the test can prove the PARENT
      // release path frees the reservation when the tool IS wired (idempotent on admissionId).
      if (payload?.name === 'release_slot') {
        if (args.admission_id) slots.delete(args.admission_id);
        return { content: [{ type: 'text', text: 'released' }] };
      }
      let admissionId = args.admission_id;
      let groupKey = args.resource_group ?? 'default';
      let limit = Object.hasOwn(groupLimits, groupKey) ? groupLimits[groupKey] : defaultLimit;
      // Idempotent on admissionId (inv 41): an existing reservation returns its task, no new slot.
      if (admissionId && slots.has(admissionId)) {
        return { content: [{ type: 'text', text: `Reusing task ${slots.get(admissionId).taskId}` }] };
      }
      if (activeForGroup(groupKey) >= limit) {
        return {
          isError: true,
          content: [{ type: 'text', text: `⚠️ Resource group \`${groupKey}\` is at capacity (${activeForGroup(groupKey)}/${limit} active tasks).` }],
        };
      }
      let taskId = `${(++taskSeq).toString().padStart(8, '0')}-0000-4000-8000-000000000000`;
      if (admissionId) slots.set(admissionId, { groupKey, taskId });
      return { content: [{ type: 'text', text: `Started task ${taskId}` }] };
    },
    chatWsServer: { taskChatMap: new Map() },
  };
  return {
    proxy,
    calls,
    release(admissionId) { slots.delete(admissionId); },
    activeForGroup,
    slotCount() { return slots.size; },
    heldAdmissionIds() { return [...slots.keys()]; },
    heldInGroup(groupKey) { return [...slots.entries()].filter(([, s]) => s.groupKey === groupKey).map(([id]) => id); },
  };
}

describe('workflow admission scheduler (WS-B1)', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-scheduler-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    now = 1000;
    idSeq = 0;
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeService(proxyManager) {
    return createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: (prefix) => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager,
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
  }

  // Raise the board/stage pre-check limits high so the LEDGER (agent-pool stub) is the sole capacity
  // authority under test (AD-1: capacity is owned by the ledger, not the board pre-check).
  function relaxBoardPreChecks(service) {
    service.updateWorkflowBoard({
      patch: { automation: { globalParallelLimit: 999 } },
      actor: 'test',
      reason: 'test: ledger is the capacity authority',
    });
    service.updateWorkflowColumn({
      columnId: 'ready',
      patch: { automation: { parallelLimit: 999 } },
      actor: 'test',
      reason: 'test: ledger is the capacity authority',
    });
  }

  let projectSeq = 0;
  function makeReadyCard(service, overrides = {}) {
    let created = service.createOrUpdateCard({
      title: overrides.title ?? `Card ${++idSeq}`,
      body: 'Schedulable work item.',
      columnId: 'ready',
      // One project per card: cards of one project share its orchestrator session and run one turn at a
      // time, which would hide the ledger limits these tests exercise.
      projectId: overrides.projectId ?? `agent-portal-${++projectSeq}`,
      domain: 'backend',
      owner: 'orchestrator',
      assignedAgent: 'backend-engineer',
      resourceGroup: overrides.resourceGroup ?? 'impl',
      priority: overrides.priority,
      acceptanceCriteria: ['Admitted by the scheduler'],
      actor: 'test',
      ...overrides.card,
    });
    return created.card;
  }

  it('enqueues an auto-triggered card (lifecycle=queued, one durable entry, admissionId set); re-enqueue is a no-op (inv 31)', async () => {
    // Board mode 'manual' so the inline drain never admits — we observe the pure enqueue.
    let ledger = makeLedgerProxy();
    let service = makeService(ledger.proxy);
    service.updateWorkflowBoard({ patch: { mode: 'manual' }, actor: 'test', reason: 'observe enqueue' });
    let board = service.ensureBoard();
    let card = makeReadyCard(service);

    // Auto-trigger path: maybeAutoOrchestrateCard via createWorkItem is gated by mode; drive enqueue
    // directly (the same durable enqueue the reroute uses).
    let first = service.enqueueWorkItem(board, service.getCard(card.id), {});
    assert.equal(first.ok, true);
    assert.ok(first.entry.admissionId.startsWith('adm-'));
    assert.equal(service.getCard(card.id).lifecycle, 'queued');

    let entries = Object.values(sg.get('workflowQueueEntries') || {}).filter(e => e.cardId === card.id);
    assert.equal(entries.length, 1, 'exactly one live queue entry');
    assert.equal(entries[0].enqueuedAt, first.entry.enqueuedAt);
    assert.equal(entries[0].queueEpoch, first.entry.queueEpoch);

    // inv 31: re-enqueue of an already-queued card is a no-op returning the existing entry.
    let second = service.enqueueWorkItem(board, service.getCard(card.id), {});
    assert.equal(second.ok, true);
    assert.equal(second.deduped, true);
    assert.equal(second.entry.admissionId, first.entry.admissionId);
    assert.equal(Object.values(sg.get('workflowQueueEntries') || {}).filter(e => e.cardId === card.id).length, 1);
    // enqueuedAt/queueEpoch are immutable for the live entry.
    assert.equal(second.entry.enqueuedAt, first.entry.enqueuedAt);
  });

  it('admits exactly N of >N queued cards under a group limit; releasing a slot admits one more (inv 1, 5)', async () => {
    let ledger = makeLedgerProxy({ groupLimits: { impl: 2 } });
    let service = makeService(ledger.proxy);
    relaxBoardPreChecks(service);
    let board = service.ensureBoard();

    let cards = [];
    for (let i = 0; i < 4; i += 1) {
      let card = makeReadyCard(service, { title: `cap-${i}`, resourceGroup: 'impl' });
      service.enqueueWorkItem(board, service.getCard(card.id), {});
      cards.push(card);
    }

    let drain = await service.drainWorkflowQueue(board.id, {});
    assert.equal(drain.admitted.length, 2, 'exactly the group limit admitted');
    let running = cards.filter(c => service.getCard(c.id).lifecycle === 'running');
    let queued = cards.filter(c => service.getCard(c.id).lifecycle === 'queued');
    assert.equal(running.length, 2);
    assert.equal(queued.length, 2);
    assert.equal(ledger.activeForGroup('impl'), 2);

    // A second drain admits nothing more while the group is full.
    let drain2 = await service.drainWorkflowQueue(board.id, {});
    assert.equal(drain2.admitted.length, 0);
    assert.equal(drain2.rolledBack.length, 2, 'the two queued cards are capacity-rolled-back, not dropped');
    assert.equal(cards.filter(c => service.getCard(c.id).lifecycle === 'running').length, 2);

    // Release one held slot → the next drain admits exactly one more.
    let oneSlot = ledger.heldInGroup('impl')[0];
    ledger.release(oneSlot);

    let drain3 = await service.drainWorkflowQueue(board.id, {});
    assert.equal(drain3.admitted.length, 1, 'one freed slot admits exactly one more');
    assert.equal(cards.filter(c => service.getCard(c.id).lifecycle === 'running').length, 3);
    assert.equal(ledger.activeForGroup('impl'), 2, 'group is full again after the next admission');
  });

  it('admissionOrder is deterministic: group round-robin → priority → enqueuedAt → cardId (inv 6)', async () => {
    let ledger = makeLedgerProxy({ groupLimits: { ga: 1, gb: 1 } });
    let service = makeService(ledger.proxy);
    relaxBoardPreChecks(service);
    let board = service.ensureBoard();

    // Two groups, mixed priority. With a per-group limit of 1, a single drain admits one per group,
    // and group round-robin + priority desc decides which card in each group wins first.
    let aLow = makeReadyCard(service, { title: 'a-low', resourceGroup: 'ga', priority: 'low' });
    let aHigh = makeReadyCard(service, { title: 'a-high', resourceGroup: 'ga', priority: 'high' });
    let bNormal = makeReadyCard(service, { title: 'b-normal', resourceGroup: 'gb', priority: 'normal' });
    for (let c of [aLow, aHigh, bNormal]) service.enqueueWorkItem(board, service.getCard(c.id), {});

    let drain = await service.drainWorkflowQueue(board.id, {});
    // One admitted per group (limit 1 each): the HIGH-priority card wins group ga; gb admits its one.
    assert.equal(service.getCard(aHigh.id).lifecycle, 'running', 'high priority admitted in group ga');
    assert.equal(service.getCard(aLow.id).lifecycle, 'queued', 'low priority deferred in group ga');
    assert.equal(service.getCard(bNormal.id).lifecycle, 'running', 'group gb admitted its card');
    assert.equal(drain.admitted.length, 2);

    // Capacity-rejected card re-enqueues at the head of its class — its entry persisted, enqueuedAt
    // preserved (inv 2: never dropped).
    let lowEntry = Object.values(sg.get('workflowQueueEntries') || {}).find(e => e.cardId === aLow.id);
    assert.ok(lowEntry, 'low-priority card still has a live queue entry');
  });

  it('CAS fence: a stale-epoch admitter writes nothing, no double-admit (inv 36)', async () => {
    let ledger = makeLedgerProxy({ groupLimits: { impl: 5 } });
    let service = makeService(ledger.proxy);
    relaxBoardPreChecks(service);
    let board = service.ensureBoard();
    let card = makeReadyCard(service, { resourceGroup: 'impl' });
    service.enqueueWorkItem(board, service.getCard(card.id), {});

    // Capture the queue epoch BEFORE a concurrent write bumps it. Then advance the epoch (simulate a
    // concurrent drain/admission that committed) and confirm a commitCAS on the stale epoch is a
    // conflict that writes nothing.
    let staleEpoch = sg.get(`workflowQueueEpoch/${board.id}`) ?? 0;
    let bump = sg.commitCAS(`workflowQueueEpoch/${board.id}`, staleEpoch,
      [{ op: 'set', path: 'workflowProbe/x', value: 1 }], 'concurrent-admitter', { durable: true });
    assert.equal(bump.ok, true);

    let stale = sg.commitCAS(`workflowQueueEpoch/${board.id}`, staleEpoch,
      [{ op: 'set', path: 'workflowProbe/x', value: 2 }], 'stale-admitter', { durable: true });
    assert.equal(stale.ok, false);
    assert.equal(stale.conflict, true);
    assert.equal(sg.get('workflowProbe/x'), 1, 'stale-epoch write applied nothing');

    // A real drain still admits the card exactly once (no double-admit) and the ledger holds one slot.
    let drain = await service.drainWorkflowQueue(board.id, {});
    assert.equal(drain.admitted.length, 1);
    assert.equal(service.getCard(card.id).lifecycle, 'running');
    assert.equal(ledger.activeForGroup('impl'), 1, 'exactly one slot reserved');
  });

  it('recovery resolves a stranded admitting card, releases the slot, keeps a legitimately-queued card, and is idempotent (inv 25, 43)', async () => {
    let ledger = makeLedgerProxy({ groupLimits: { impl: 5 } });
    let service = makeService(ledger.proxy);
    relaxBoardPreChecks(service);
    let board = service.ensureBoard();

    // Card A: stranded in `admitting` with an expired/epoch-stale admission lease + a leaked slot.
    let stranded = makeReadyCard(service, { title: 'stranded', resourceGroup: 'impl' });
    let strandedEnq = service.enqueueWorkItem(board, service.getCard(stranded.id), {});
    let strandedAdmission = strandedEnq.entry.admissionId;
    // Manually plant the stranded state: lifecycle admitting + a durable admission record whose
    // startedAt is far in the past (grace elapsed) + a stale admission lease + a leaked ledger slot.
    let strandedCard = service.getCard(stranded.id);
    sg.commit([
      { op: 'set', path: `workflowCards/${stranded.id}`, value: { ...strandedCard, lifecycle: 'admitting' } },
      { op: 'set', path: `workflowAdmissions/${strandedAdmission}`, value: {
        schema: 'workflow-admission/v1', admissionId: strandedAdmission, cardId: stranded.id, boardId: board.id,
        groupKey: 'impl', leaseEpoch: 1, queueEpoch: 0, enqueuedAt: 10, startedAt: 10, phase: 'admitting',
      } },
      { op: 'set', path: `workflowAdmissionLease/${board.id}`, value: {
        schema: 'workflow-admission-lease/v1', owner: 'dead-admitter', leaseEpoch: 1, startedAt: 10, heartbeatAt: 10, ttlMs: 15000,
      } },
    ], 'test:plant-stranded', { durable: true });
    // Leak a ledger slot for the stranded admission (the reservation agent-pool made before the
    // admitter crashed) so we can prove recovery's releaseSlot frees it.
    await ledger.proxy.requestFromChild('agent-pool', 'tools/call', {
      name: 'delegate_task', arguments: { admission_id: strandedAdmission, resource_group: 'impl' },
    });
    assert.equal(ledger.activeForGroup('impl'), 1, 'leaked slot present before recovery');

    // Card B: legitimately queued (queued + live entry, no run) — recovery must keep it.
    let keep = makeReadyCard(service, { title: 'keep', resourceGroup: 'impl' });
    service.enqueueWorkItem(board, service.getCard(keep.id), {});

    // Advance the clock well past the grace window so the stranded admitting card is reclaimable.
    now += 10_000_000;

    let rec1 = await service.reconcileWorkflowAdmissions({ boardId: board.id }, { proxyManager: ledger.proxy });
    assert.ok(rec1.resolved.some(r => r.cardId === stranded.id && r.phase === 'cleared'), 'stranded card resolved to cleared');
    assert.equal(service.getCard(stranded.id).lifecycle, 'queued', 'stranded card returned to queued (head, enqueuedAt preserved)');
    assert.equal(sg.get(`workflowAdmissions/${strandedAdmission}`), undefined, 'admission record cleared');
    assert.equal(sg.get(`workflowAdmissionResolution/${stranded.id}`), undefined, 'resolution record cleared');
    assert.equal(ledger.activeForGroup('impl'), 0, 'recovery released the leaked slot — no leaked capacity');
    assert.ok(rec1.kept.some(k => k.cardId === keep.id), 'legitimately-queued card kept');

    // Idempotent: running recovery again changes nothing and does not throw.
    let rec2 = await service.reconcileWorkflowAdmissions({ boardId: board.id }, { proxyManager: ledger.proxy });
    assert.equal(service.getCard(stranded.id).lifecycle, 'queued');
    assert.ok(rec2.kept.some(k => k.cardId === stranded.id) || rec2.kept.some(k => k.cardId === keep.id));
  });

  it('escalation re-engagement enqueues with notBefore=nextAttemptAt and does not jump the queue (AD-17, inv 26)', async () => {
    let ledger = makeLedgerProxy({ groupLimits: { impl: 5 } });
    let service = makeService(ledger.proxy);
    relaxBoardPreChecks(service);
    // Enable auto recovery so the escalation loop re-engages.
    service.updateWorkflowBoard({ patch: { automation: { recovery: 'auto' } }, actor: 'test', reason: 'enable recovery' });
    let board = service.ensureBoard();

    // A card with an active escalation whose backoff window is in the FUTURE relative to `now`.
    let card = makeReadyCard(service, { title: 'escalated', resourceGroup: 'impl' });
    let base = service.getCard(card.id);
    let escalation = {
      schema: 'workflow-escalation-state/v1',
      kind: 'rework',
      detail: 'needs rework',
      attemptCount: 0,
      nextAttemptAt: null,
      lastEscalation: { kind: 'rework', detail: 'needs rework' },
    };
    sg.commit([{ op: 'set', path: `workflowCards/${card.id}`, value: {
      ...base, columnId: 'ready', metadata: { ...base.metadata, escalation },
    } }], 'test:seed-escalation', { durable: true });

    let before = now;
    let result = await service.reconcileWorkflowEscalations({ boardId: board.id }, { proxyManager: ledger.proxy });
    assert.equal(result.ok, true);
    assert.equal(result.reengaged.length, 1, 'one re-engagement this pass');

    // The re-engagement enqueued the card with notBefore = the accrued backoff window (in the future).
    let entry = Object.values(sg.get('workflowQueueEntries') || {}).find(e => e.cardId === card.id);
    assert.ok(entry, 'escalation re-engagement enqueued the card');
    assert.ok(entry.notBefore !== null && entry.notBefore > before, 'notBefore carries the backoff window (future)');

    // Because notBefore is in the future, a drain at the current clock must SKIP the card (no jump).
    let drain = await service.drainWorkflowQueue(board.id, {});
    assert.equal(drain.admitted.length, 0, 'card with future notBefore is not admitted (backoff honored)');
    assert.equal(service.getCard(card.id).lifecycle, 'queued');
    assert.ok(drain.skipped.some(s => s.admissionId === entry.admissionId && s.reason === 'not_before'));
  });

  it('AU20: an intake card carrying stale execution recovery flags is cleaned and flows, not frozen', async () => {
    let ledger = makeLedgerProxy({ groupLimits: { impl: 5 } });
    let service = makeService(ledger.proxy);
    relaxBoardPreChecks(service);
    service.updateWorkflowBoard({ mode: 'autonomous', automation: { publishMode: 'manual' } }, { gatedBy: 'board.control' });
    let board = service.ensureBoard();
    // A card in the classify column (ideas) carrying execution residue (needs_resume) — meaningless in an
    // intake column. Before the fix the inbox driver skipped it, recovery ignored it (non-execution
    // column), and the stale sweep exempted it (zero runs): frozen forever.
    let created = service.createOrUpdateCard({
      id: 'intake-residue', title: 'Rerouted idea', body: 'An idea that came back with residue flags.',
      columnId: 'ideas', projectId: 'agent-portal', owner: 'orchestrator', acceptanceCriteria: ['Done'], actor: 'test',
    });
    sg.commit([{ op: 'set', path: `workflowCards/${created.card.id}`, value: {
      ...service.getCard(created.card.id), recoveryFlags: ['needs_resume', 'recovering'],
    } }], 'test:seed-intake-residue', { durable: true });

    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true });

    let after = service.getCard('intake-residue');
    assert.equal(after.recoveryFlags.includes('needs_resume'), false, 'stale needs_resume is cleared');
    assert.equal(after.recoveryFlags.includes('recovering'), false, 'stale recovering is cleared');
    assert.notEqual(after.columnId, 'ideas', 'the card flowed out of the intake column instead of freezing');
  });

  it('rework backstop: past the orchestrator return cap the board raises one owner escalation', async () => {
    let ledger = makeLedgerProxy({ groupLimits: { impl: 5 } });
    let service = makeService(ledger.proxy);
    relaxBoardPreChecks(service);
    service.updateWorkflowBoard({ patch: { automation: { recovery: 'auto', orchestratorReturnCap: 4 } }, actor: 'test', reason: 'enable recovery' });
    let board = service.ensureBoard();

    let card = makeReadyCard(service, { title: 'rework-exhausted', resourceGroup: 'impl' });
    let base = service.getCard(card.id);
    let escalation = {
      schema: 'workflow-escalation-state/v1', kind: 'rework', detail: 'needs rework',
      attemptCount: 0, nextAttemptAt: null,
      lastEscalation: { kind: 'rework', detail: 'needs rework' },
    };
    // reworkCycles past the configured cap: the orchestrator has had its returns and the loop must not hang.
    // The board raises one owner escalation; needs_audit is cleared and the card leaves the pending-change
    // column (frees file scope).
    sg.commit([{ op: 'set', path: `workflowCards/${card.id}`, value: {
      ...base, columnId: 'ready', recoveryFlags: ['needs_audit'],
      metadata: { ...base.metadata, escalation, reworkCycles: 5 },
    } }], 'test:seed-exhausted-rework', { durable: true });

    let result = await service.reconcileWorkflowEscalations({ boardId: board.id }, { proxyManager: ledger.proxy });
    assert.equal(result.ok, true);

    let parked = service.getCard(card.id);
    assert.equal(parked.columnId, 'needs-decision', 'the owner escalation waits in the decision lane');
    assert.equal(parked.metadata.ownerEscalation.cause, 'return_cap');
    assert.ok((result.terminated || []).some(t => t.cardId === card.id && t.kind === 'owner_escalation'), 'reported as the owner escalation');
    assert.equal((parked.recoveryFlags || []).includes('needs_audit'), false, 'needs_audit cleared on park');
    assert.ok(Object.values(sg.get('workflowTransitions')).some(event => event.cardId === card.id
      && event.sideEffects?.some(effect => effect.channel === 'human_escalated')), 'the owner is notified once');
  });

  // F-SCH-1 regression: an idempotent existing ACTIVE run (orchestrateWorkItem returns
  // { ok:true, idempotent:true, run } when activeRunForCard finds a `requested`/`recovering`/`running`
  // run) must be treated as GRANTED. Pre-fix, a `requested` run gave granted=false + slotRejected=false
  // → the hard-failure branch deleted the entry+record and stranded the card in `admitting` forever
  // (recovery could not see it). Post-fix the card promotes to `running` via the idempotent grant.
  it('promotes (not strands) a card whose orchestrate returns an idempotent existing requested run (F-SCH-1)', async () => {
    let ledger = makeLedgerProxy({ groupLimits: { impl: 5 } });
    let service = makeService(ledger.proxy);
    relaxBoardPreChecks(service);
    let board = service.ensureBoard();
    let card = makeReadyCard(service, { resourceGroup: 'impl' });

    // Seed a pre-existing ACTIVE (requested) run so activeRunForCard short-circuits orchestrate into
    // the idempotent path with a non-`running` run.
    sg.commit([{ op: 'set', path: 'workflowRuns/run-pre', value: {
      schema: 'workflow-run/v1', id: 'run-pre', boardId: board.id, cardId: card.id,
      status: 'requested', taskIds: [], startedAt: 900, updatedAt: 901,
    } }], 'test:seed-requested', { durable: true });

    service.enqueueWorkItem(board, service.getCard(card.id), {});
    let drain = await service.drainWorkflowQueue(board.id, {});

    assert.notEqual(service.getCard(card.id).lifecycle, 'admitting', 'card is not stranded in admitting');
    assert.equal(service.getCard(card.id).lifecycle, 'running', 'idempotent active run is granted → running');
    assert.ok(drain.admitted.some(item => item.cardId === card.id), 'the idempotent grant counts as admitted');
    // The queue entry + admission record are dropped now that running is durable.
    assert.equal(Object.values(sg.get('workflowQueueEntries') || {}).filter(e => e.cardId === card.id).length, 0);
  });

  // AU02 regression: a PERMANENT pre-delegate orchestrate throw (here: the card sits in an ineligible
  // column) must NOT be misclassified as a transient capacity rejection and re-queued forever with zero
  // runs (invisible to every sweep). It takes the hard-failure branch, demotes to a recoverable idle,
  // and raises a rework escalation so the orchestrator sees it.
  it('AU02: a permanent pre-delegate admission error surfaces as a rework escalation, not a zero-run requeue', async () => {
    let ledger = makeLedgerProxy({ groupLimits: { impl: 5 } });
    let service = makeService(ledger.proxy);
    relaxBoardPreChecks(service);
    let board = service.ensureBoard();
    let card = makeReadyCard(service, { resourceGroup: 'impl' });
    // Move it to an ineligible column AFTER enqueue, so admitQueueEntry's orchestrateWorkItem throws the
    // permanent "not eligible for orchestration" error (untagged — not admissionTransient).
    service.enqueueWorkItem(board, service.getCard(card.id), {});
    let base = sg.get(`workflowCards/${card.id}`);
    sg.commit([{ op: 'set', path: `workflowCards/${card.id}`, value: { ...base, columnId: 'ideas', lifecycle: 'queued' } }], 'move-ineligible', { durable: true });

    let drain = await service.drainWorkflowQueue(board.id, {});
    assert.equal(drain.admitted.some(i => i.cardId === card.id), false, 'the permanent-error card is not admitted');

    let after = service.getCard(card.id);
    assert.notEqual(after.lifecycle, 'queued', 'it is NOT re-queued (no infinite zero-run loop)');
    assert.notEqual(after.lifecycle, 'admitting', 'and never stranded in admitting');
    assert.ok(after.metadata.escalation, 'the failure surfaces as an escalation (visible, not silent)');
    assert.equal(after.metadata.escalation.kind, 'rework');
    assert.equal(service.listQueueEntries(board.id).some(e => e.cardId === card.id), false, 'the queue entry is dropped');
    assert.equal(Object.values(sg.get('workflowRuns') || {}).filter(r => r.cardId === card.id).length, 0, 'no phantom run was recorded');
  });

  // F-SCH-2 regression: a hard (non-capacity) delegation failure must RELEASE the reserved ledger slot
  // before deleting the admission record. Pre-fix the record was deleted without releasing the slot,
  // orphaning capacity that recovery could no longer see (record gone).
  it('releases the reserved slot on a hard delegation failure (F-SCH-2)', async () => {
    // A ledger that ACCEPTS the delegate (reserves a slot) but whose run never reaches `running`: we
    // force a hard failure by making orchestrate's delegate path fail AFTER reservation. Simplest: a
    // proxy that reserves on delegate_task but returns a non-capacity hard error so the run fails,
    // while honoring release_slot. We drive the hard-failure branch directly via a controllable stub.
    let reserved = new Set();
    let released = new Set();
    let proxy = {
      requestFromChild: async (server, _method, payload) => {
        if (server === 'project-graph') {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, skeleton: {}, files: [] }) }] };
        }
        if (server !== 'agent-pool') return { content: [{ type: 'text', text: 'ok' }] };
        let args = payload?.arguments ?? {};
        if (payload?.name === 'release_slot') {
          if (args.admission_id) { released.add(args.admission_id); reserved.delete(args.admission_id); }
          return { content: [{ type: 'text', text: 'released' }] };
        }
        // delegate_task: reserve the slot, then return a NON-capacity hard error (run fails).
        if (args.admission_id) reserved.add(args.admission_id);
        return { isError: true, content: [{ type: 'text', text: 'Resource group `impl` not found.' }] };
      },
      chatWsServer: { taskChatMap: new Map() },
    };
    let service = makeService(proxy);
    relaxBoardPreChecks(service);
    let board = service.ensureBoard();
    let card = makeReadyCard(service, { resourceGroup: 'impl' });
    let enq = service.enqueueWorkItem(board, service.getCard(card.id), {});
    let admissionId = enq.entry.admissionId;

    let drain = await service.drainWorkflowQueue(board.id, {});
    assert.ok(drain.admitted.length === 0, 'a hard failure does not admit');
    // The reserved slot was released (idempotent) — no orphaned capacity.
    assert.ok(released.has(admissionId), 'the hard-failure branch released the reserved slot');
    assert.equal(reserved.size, 0, 'no slot remains reserved after the hard failure');
    // F-SCH-1 defense: the card is left in a recoverable lifecycle (idle), never stranded in admitting.
    assert.equal(service.getCard(card.id).lifecycle, 'idle', 'hard-failure card is recoverable (idle), not admitting');
    assert.equal(service.getCard(card.id).recoveryFlags.includes('needs_audit'), true, 'failed run keeps needs_audit');
  });

  // F-SCH-3 regression: the admission lease can be reclaimed mid-orchestrate (15s TTL ≪ 600s delegate
  // budget, no heartbeat during the await). A displaced admitter (a newer lease epoch took over) must
  // write NOTHING after the orchestrate await — the new holder / recovery owns the outcome.
  it('a displaced admitter (lease epoch bumped mid-orchestrate) writes nothing and does not strand (F-SCH-3)', async () => {
    let board;
    let cardId;
    // A proxy whose delegate_task BUMPS the admission lease epoch mid-await, simulating a second
    // admitter reclaiming the lease while THIS pass is blocked inside orchestrate.
    let proxy = {
      requestFromChild: async (server, _method, payload) => {
        if (server === 'project-graph') {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, skeleton: {}, files: [] }) }] };
        }
        if (server !== 'agent-pool') return { content: [{ type: 'text', text: 'ok' }] };
        if (payload?.name === 'delegate_task' && board) {
          // Displace the current lease: install a fresh lease under a higher epoch and a new owner.
          let lease = sg.get(`workflowAdmissionLease/${board.id}`);
          if (lease) {
            sg.commit([{ op: 'set', path: `workflowAdmissionLease/${board.id}`, value: {
              ...lease, owner: 'other-admitter', leaseEpoch: Number(lease.leaseEpoch) + 1, heartbeatAt: now,
            } }], 'test:displace', { durable: true });
          }
        }
        let taskId = '00000001-0000-4000-8000-000000000000';
        return { content: [{ type: 'text', text: `Started task ${taskId}` }] };
      },
      chatWsServer: { taskChatMap: new Map() },
    };
    let service = makeService(proxy);
    relaxBoardPreChecks(service);
    board = service.ensureBoard();
    let card = makeReadyCard(service, { resourceGroup: 'impl' });
    cardId = card.id;
    service.enqueueWorkItem(board, service.getCard(card.id), {});

    let drain = await service.drainWorkflowQueue(board.id, {});
    // The displaced admitter must NOT promote the card to running (it lost the lease mid-orchestrate).
    assert.equal(drain.admitted.length, 0, 'a displaced admitter admits nothing');
    assert.notEqual(service.getCard(cardId).lifecycle, 'running', 'displaced admitter did not promote the card');
    assert.ok(
      drain.skipped.some(s => s.displaced || s.reason === 'admission_lease_displaced')
      || !drain.admitted.length,
      'the displaced pass returns a benign result',
    );
  });

  // F-SCH-4 regression: the admissionOrder cardId tiebreak must be a deterministic code-unit compare,
  // not locale-sensitive localeCompare (restart-instability across hosts). Same group/priority/
  // enqueuedAt → strict code-unit ordering on cardId.
  it('admissionOrder cardId tiebreak is a deterministic code-unit compare (F-SCH-4)', async () => {
    let ledger = makeLedgerProxy({ groupLimits: { impl: 1 } });
    let service = makeService(ledger.proxy);
    relaxBoardPreChecks(service);
    let board = service.ensureBoard();

    // Two cards, same group, same priority. Force identical enqueuedAt so ONLY the cardId tiebreak
    // decides order. Code-unit order: 'card-AA' < 'card-aa' (uppercase 'A'=65 < lowercase 'a'=97),
    // the opposite of many locale collations which sort case-insensitively or place lowercase first.
    let cardLower = makeReadyCard(service, { resourceGroup: 'impl', card: { id: 'card-aa' } });
    let cardUpper = makeReadyCard(service, { resourceGroup: 'impl', card: { id: 'card-AA' } });
    let e1 = service.enqueueWorkItem(board, service.getCard(cardLower.id), {});
    let e2 = service.enqueueWorkItem(board, service.getCard(cardUpper.id), {});
    // Normalize enqueuedAt to be identical so the cardId tiebreak is the sole discriminator.
    let entries = sg.get('workflowQueueEntries');
    sg.commit([
      { op: 'set', path: `workflowQueueEntries/${e1.entry.admissionId}`, value: { ...entries[e1.entry.admissionId], enqueuedAt: 500 } },
      { op: 'set', path: `workflowQueueEntries/${e2.entry.admissionId}`, value: { ...entries[e2.entry.admissionId], enqueuedAt: 500 } },
    ], 'test:equal-enqueuedAt', { durable: true });

    // Group limit 1 → exactly one admitted; code-unit order admits 'card-AA' (uppercase sorts first).
    let drain = await service.drainWorkflowQueue(board.id, {});
    assert.equal(drain.admitted.length, 1);
    assert.equal(service.getCard('card-AA').lifecycle, 'running', 'code-unit tiebreak admits the uppercase id first');
    assert.equal(service.getCard('card-aa').lifecycle, 'queued');
  });

  // F-SCH-5 regression: when the last-admitted (cursor) group has drained and is absent from the
  // current groups, the round-robin cursor must continue from the NEXT group after the cursor
  // position, not reset to group 0 (which re-starves whatever was already served).
  it('round-robin cursor continues past a drained cursor group instead of resetting to group 0 (F-SCH-5)', async () => {
    let ledger = makeLedgerProxy({ groupLimits: { ga: 5, gb: 5, gc: 5 } });
    let service = makeService(ledger.proxy);
    relaxBoardPreChecks(service);
    let board = service.ensureBoard();

    // Persist a cursor naming group 'gb' as last-admitted, but 'gb' has since fully drained: only
    // 'ga' and 'gc' have queued entries now. Resetting to index 0 would re-serve 'ga' first;
    // continuing past 'gb' must serve 'gc' first (the group sorted after the drained cursor).
    sg.commit([{ op: 'set', path: `workflowQueueCursor/${board.id}`, value: { groupKey: 'gb' } }], 'test:cursor', { durable: true });
    let cardGa = makeReadyCard(service, { resourceGroup: 'ga', card: { id: 'card-ga' } });
    let cardGc = makeReadyCard(service, { resourceGroup: 'gc', card: { id: 'card-gc' } });
    let eGa = service.enqueueWorkItem(board, service.getCard(cardGa.id), {});
    let eGc = service.enqueueWorkItem(board, service.getCard(cardGc.id), {});
    // Equal enqueuedAt so group round-robin is the sole discriminator.
    let entries = sg.get('workflowQueueEntries');
    sg.commit([
      { op: 'set', path: `workflowQueueEntries/${eGa.entry.admissionId}`, value: { ...entries[eGa.entry.admissionId], enqueuedAt: 500 } },
      { op: 'set', path: `workflowQueueEntries/${eGc.entry.admissionId}`, value: { ...entries[eGc.entry.admissionId], enqueuedAt: 500 } },
    ], 'test:equal-enqueuedAt', { durable: true });

    let ordered = service.admissionOrder(board.id, service.listQueueEntries(board.id));
    // groups sorted: ['ga','gc']; cursor 'gb' would insert between them → continue at 'gc'.
    assert.equal(ordered[0].groupKey, 'gc', 'cursor continues past the drained group, not reset to ga');
    assert.equal(ordered[1].groupKey, 'ga');
  });

  it('a re-drive under a new lease epoch produces zero extra spawns: admissionId is deterministic (inv 41)', async () => {
    let ledger = makeLedgerProxy({ groupLimits: { impl: 5 } });
    let service = makeService(ledger.proxy);
    relaxBoardPreChecks(service);
    let board = service.ensureBoard();
    let card = makeReadyCard(service, { resourceGroup: 'impl' });
    let enq = service.enqueueWorkItem(board, service.getCard(card.id), {});
    let admissionId = enq.entry.admissionId;

    let drain1 = await service.drainWorkflowQueue(board.id, {});
    assert.equal(drain1.admitted.length, 1);
    let spawnsAfterFirst = ledger.calls.filter(c => c.server === 'agent-pool' && c.payload?.arguments?.admission_id === admissionId).length;
    assert.ok(spawnsAfterFirst >= 1);

    // A second delegate with the SAME admissionId is idempotent in the ledger (zero extra slots).
    let beforeSlots = ledger.slotCount();
    await ledger.proxy.requestFromChild('agent-pool', 'tools/call', {
      name: 'delegate_task', arguments: { admission_id: admissionId, resource_group: 'impl' },
    });
    assert.equal(ledger.slotCount(), beforeSlots, 're-drive on the same admissionId reserves no extra slot');
  });

  // inv 22: a card whose dependency closure is cyclic must not be silently stranded. The link path
  // rejects cycles, but a malformed import can plant a pre-existing cyclic dependsOn. The admission
  // cycle guard must ESCALATE — drop the entry AND move the card to a human-visible recoverable state
  // with a typed needs_decision escalation — not leave it queued/idle with no entry and no trigger
  // (which the pre-fix drop-only branch did: a permanent silent block).
  it('admission cycle guard escalates a cyclic card instead of silently stranding it (inv 22)', async () => {
    let ledger = makeLedgerProxy({ groupLimits: { impl: 5 } });
    let service = makeService(ledger.proxy);
    relaxBoardPreChecks(service);
    let board = service.ensureBoard();

    // Plant a card with a self-referential dependsOn (a 1-cycle) directly — the link path would reject
    // this, so write the cyclic closure raw, exactly as a malformed import would.
    let card = makeReadyCard(service, { resourceGroup: 'impl', card: { id: 'cyc' } });
    let live = service.getCard(card.id);
    let enqueuedAt = now;
    sg.commit([
      { op: 'set', path: `workflowCards/${card.id}`, value: {
        ...live, lifecycle: 'queued', dependsOn: [{ cardId: card.id, releaseWhen: 'card_done', onUpstreamFailure: 'block_and_escalate' }],
      } },
      { op: 'set', path: 'workflowQueueEntries/adm-cyc', value: {
        schema: 'workflow-queue-entry/v1', admissionId: 'adm-cyc', cardId: card.id, boardId: board.id,
        columnId: live.columnId, groupKey: 'impl', priority: 1, basePriority: 1, priorityLabel: 'normal',
        enqueuedAt, queueEpoch: sg.get(`workflowQueueEpoch/${board.id}`) ?? 0, notBefore: null,
      } },
    ], 'test:plant-cycle', { durable: true });

    let drain = await service.drainWorkflowQueue(board.id, {});
    assert.equal(drain.admitted.length, 0, 'the cyclic card is never admitted/run');

    // The queue entry is gone (dropped under the epoch fence)…
    assert.equal(sg.get('workflowQueueEntries/adm-cyc'), undefined, 'the cyclic queue entry is dropped');
    let after = service.getCard(card.id);
    // …and the card is NOT silently left queued/idle-without-escalation: it carries the same typed
    // needs_decision escalation the release path uses, in a recoverable (non-running) lifecycle.
    assert.notEqual(after.lifecycle, 'running');
    assert.notEqual(after.lifecycle, 'queued', 'not silently re-queued (would never re-trigger)');
    assert.equal(after.lifecycle, 'idle', 'escalated to the recoverable idle state (mirrors the hard-failure path)');
    assert.equal(after.metadata?.escalation?.kind, 'needs_decision', 'a typed escalation a human can act on');
    assert.match(after.metadata.escalation.lastEscalation.detail, /cyclic/, 'escalation names the dependency cycle');

    // An escalation transition event is emitted for board visibility.
    let events = service.listEvents({ boardId: board.id }).filter(e => e.cardId === card.id && e.eventType === 'escalation');
    assert.equal(events.length, 1, 'one escalation event for the stuck card');
  });

  // inv 24 (live priority inheritance, MINOR-3): an upstream's admission priority must reflect a
  // high-priority dependent linked AFTER the upstream was enqueued. The frozen entry.priority is
  // captured low at enqueue; admissionOrder must recompute the transitive-max live at order time so the
  // upstream is not starved behind unrelated work. Pre-fix, admissionOrder sorted on the frozen low
  // value and the upstream would lose its slot — that assertion (commented) is what this locks.
  it('admissionOrder recomputes priority inheritance live for a dependent linked after enqueue (inv 24)', async () => {
    let ledger = makeLedgerProxy({ groupLimits: { impl: 1 } });
    let service = makeService(ledger.proxy);
    relaxBoardPreChecks(service);
    let board = service.ensureBoard();

    // Upstream enqueued LOW — its entry.priority freezes at low (0). An unrelated NORMAL card in the
    // SAME group is enqueued so admission order (priority desc) is observable: pre-fix, NORMAL (frozen
    // 1) outranks the upstream's frozen low (0); post-fix, the upstream inherits HIGH (2) live.
    let upstream = makeReadyCard(service, { resourceGroup: 'impl', priority: 'low', card: { id: 'up-low' } });
    let unrelated = makeReadyCard(service, { resourceGroup: 'impl', priority: 'normal', card: { id: 'unrelated' } });
    let eUp = service.enqueueWorkItem(board, service.getCard(upstream.id), {});
    let eOther = service.enqueueWorkItem(board, service.getCard(unrelated.id), {});
    assert.equal(eUp.entry.priority, 0, 'upstream entry.priority frozen LOW at enqueue');

    // Equal enqueuedAt so the priority comparison is the sole discriminator (not enqueuedAt/cardId).
    let entries = sg.get('workflowQueueEntries');
    sg.commit([
      { op: 'set', path: `workflowQueueEntries/${eUp.entry.admissionId}`, value: { ...entries[eUp.entry.admissionId], enqueuedAt: 500 } },
      { op: 'set', path: `workflowQueueEntries/${eOther.entry.admissionId}`, value: { ...entries[eOther.entry.admissionId], enqueuedAt: 500 } },
    ], 'test:equal-enqueuedAt', { durable: true });

    // AFTER enqueue, link a HIGH dependent onto the upstream. The dependent waits (blocked, outside the
    // queue); the upstream gains a high-priority downstream waiter and must inherit its priority.
    makeReadyCard(service, { resourceGroup: 'impl', priority: 'high', card: { id: 'hi-dep' } });
    service.linkDependency({ cardId: 'hi-dep', dependsOn: ['up-low'] });
    assert.equal(service.getCard('hi-dep').lifecycle, 'blocked', 'the high dependent waits on the upstream');

    // Live recompute: the upstream now sorts AHEAD of the unrelated normal card. The frozen entry.priority
    // (low) would have placed it LAST — pre-fix this assertion fails.
    let ordered = service.admissionOrder(board.id, service.listQueueEntries(board.id));
    assert.equal(ordered[0].cardId, 'up-low', 'upstream inherits HIGH live and sorts first, not behind normal');
    assert.equal(ordered[0].priority, 0, 'the frozen record is unchanged (low); only the comparison is overridden');

    // And a drain (group limit 1) admits the upstream first, proving the live order is what runs.
    let drain = await service.drainWorkflowQueue(board.id, {});
    assert.equal(drain.admitted.length, 1);
    assert.equal(service.getCard('up-low').lifecycle, 'running', 'the inheriting upstream is admitted first');
    assert.equal(service.getCard('unrelated').lifecycle, 'queued', 'the unrelated normal card waits');
  });
});

// Runtime-reconcile auto-advance: when a card's run terminates, reconcileWorkflowRuntimeTasks moves
// the card forward (in-progress→quality-audit) and must (1) normalize the now-dead lifecycle off
// `running`, and (2) under drive, fire the destination column's on_enter automation so an audit
// actually starts — not leave the card needs_audit forever. The READ path (drive off) stays
// side-effect-light: no agent spawns.
describe('workflow runtime reconcile auto-advance + on_enter drive', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;
  let ledger;
  let service;
  let gitRepos;
  // Stubbed release-gate test verdict (injected so the suite never spawns a real `npm` subprocess).
  // Default available:false → the gate is a no-op, preserving every pre-gate test's behavior; the
  // gate-specific tests below override it to assert pass/hold.
  let releaseTestVerdict;

  beforeEach(() => {
    gitRepos = [];
    releaseTestVerdict = { available: false };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-runtime-reconcile-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    now = 1000;
    idSeq = 0;
    ledger = makeLedgerProxy();
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: (prefix) => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: ledger.proxy,
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
      probeReleaseTests: async () => releaseTestVerdict,
    });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (let repo of gitRepos) fs.rmSync(repo, { recursive: true, force: true });
  });

  // Plant a card in `in-progress` (lifecycle running) with a live run linked to a runtime task and a
  // lease, mirroring a card the scheduler already admitted. Returns { cardId, runId, taskId }.
  function plantRunningCard(id = 'wip', { cwd = null } = {}) {
    let created = service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Runtime-linked work item.',
      columnId: 'in-progress',
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      assignedAgent: 'backend-engineer',
      resourceGroup: 'impl',
      acceptanceCriteria: ['Done when audited'],
      cwd,
      actor: 'test',
    });
    let card = created.card;
    let runId = `run-${id}`;
    let taskId = `task-${id}`;
    sg.commit([
      { op: 'set', path: `workflowCards/${id}`, value: { ...card, columnId: 'in-progress', lifecycle: 'running' } },
      { op: 'set', path: `workflowRuns/${runId}`, value: {
        schema: 'workflow-run/v1', id: runId, boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id,
        status: 'running', taskIds: [taskId], startedAt: 900, updatedAt: 901,
      } },
      { op: 'set', path: `workflowLeases/${id}`, value: {
        schema: 'workflow-lease/v1', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id, runId,
        leaseOwner: 'orchestrator', leaseExpiresAt: 99999, updatedAt: 901,
      } },
    ], 'test:plant-running');
    return { cardId: id, runId, taskId };
  }

  it('drive off: a completed run is delivered while its card stays put, lifecycle running→idle, and spawns NOTHING', async () => {
    let { cardId, runId, taskId } = plantRunningCard();
    assert.equal(service.getCard(cardId).columnId, 'in-progress');
    assert.equal(service.getCard(cardId).lifecycle, 'running');

    // The runtime task is now completed; the reconcile must terminalize the run and deliver its outcome.
    let runtimeTasks = new Map([[taskId, { id: taskId, status: 'completed', completedAt: 1500 }]]);
    let result = await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, runtimeTasks);

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'in-progress', 'the board moves no card: the orchestrator decides');
    assert.equal(card.lifecycle, 'idle', 'a terminated run normalizes the stale running lifecycle to idle');
    assert.equal(sg.get(`workflowRuns/${runId}`).status, 'completed', 'the run is terminalized');

    // Nothing advanced; no drive means no driven outcomes are computed.
    assert.equal(result.advanced.some(item => item.cardId === cardId), false);
    assert.equal(result.driven, undefined, 'drive off omits the driven report');

    let delivered = card.metadata.returns.find(item => item.kind === 'completed' && item.routed);
    assert.match(delivered?.detail ?? '', /The card stays in "in-progress"/, 'the outcome waits for the orchestrator');
    assert.equal(service.listEvents({ cardId }).some(event => event.toColumnId === 'quality-audit'), false);

    // Side-effect-light: the READ path must not spawn an audit. No agent-pool delegate, no new run.
    assert.equal(ledger.calls.filter(call => call.server === 'agent-pool').length, 0, 'no agent-pool delegation');
    assert.equal(ledger.slotCount(), 0, 'no ledger slot reserved');
    assert.equal(Object.values(sg.get('workflowRuns') || {}).filter(run => run.cardId === cardId).length, 1,
      'no second (audit) run was created');
  });

  it('resume: a lost/orphaned run leaves the card in place with an orchestrator turn due (needs_resume), not audit', async () => {
    let { cardId, runId, taskId } = plantRunningCard('resume-wip');
    assert.equal(service.getCard(cardId).columnId, 'in-progress');

    // The worker was orphaned by a backend restart: its task ends `lost` (heartbeat timeout). That is a
    // RESUMABLE interruption — workflowRunStatusFromRuntime surfaces it as run status `error`, but it must
    // NOT be treated as finished-but-failed.
    let runtimeTasks = new Map([[taskId, { id: taskId, status: 'lost', updatedAt: 1500 }]]);
    let result = await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, runtimeTasks);

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'in-progress', 'a resumable interruption moves no card');
    assert.ok(card.metadata.orchestratorTurn, 'an orchestrator turn is due to resume it');
    assert.equal(card.recoveryFlags.includes('needs_resume'), true, 'it is flagged for resume');
    assert.equal(card.recoveryFlags.includes('needs_audit'), false, 'a resumable interruption is not finished-but-failed');
    assert.equal(card.lifecycle, 'idle', 'the orphaned run lifecycle normalizes to idle');
    assert.equal(Boolean(card.metadata?.escalation), false, 'no needs_decision/failed escalation is minted for a resumable interruption');
    assert.equal(sg.get(`workflowRuns/${runId}`).status, 'error', 'the orphaned run is terminalized so a fresh attempt can spawn');
    // The prior errored run + needs_resume make this card resume-eligible; the orchestrate re-pickup
    // carries the resume preamble (buildWorkItemPrompt isResume), so the worker continues prior work.
  });

  it('liveness watchdog: an active run whose runtime task is gone + stale self-heals (resumable re-queue)', async () => {
    let { cardId, runId } = plantRunningCard('phantom-wip');
    assert.equal(service.getCard(cardId).columnId, 'in-progress');

    // The worker died (e.g. killed externally) and its runtime task is gone (empty map); advance the
    // clock past the staleness window. The run is still marked "running" — a phantom that would
    // otherwise wedge the card forever.
    now = 901 + 16 * 60 * 1000;
    let result = await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map());

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'in-progress', 'the dead/phantom run moves no card');
    assert.ok(card.metadata.orchestratorTurn, 'an orchestrator turn is due to resume it');
    assert.equal(card.recoveryFlags.includes('needs_resume'), true, 'it is flagged for resume');
    assert.equal(sg.get(`workflowRuns/${runId}`).status, 'error', 'the phantom run is terminalized so re-engagement can proceed');
    assert.equal(result.propagated?.some?.(p => p.cardId === cardId) ?? false, false, 'a resumable interruption is not a terminal failure to dependents');
  });

  it('dependency recovery: public reconcile restores dependency wait and clears stale failure escalation', async () => {
    let board = service.ensureBoard();
    let upstream = service.createOrUpdateCard({
      id: 'up-resumed',
      title: 'Upstream resumed',
      columnId: 'in-progress',
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      assignedAgent: 'backend-engineer',
      resourceGroup: 'impl',
      acceptanceCriteria: ['Upstream running'],
      actor: 'test',
    }).card;
    let dependent = service.createOrUpdateCard({
      id: 'downstream-waiter',
      title: 'Downstream waiter',
      columnId: 'ready',
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      assignedAgent: 'backend-engineer',
      resourceGroup: 'impl',
      acceptanceCriteria: ['Wait for upstream'],
      dependsOn: [{ cardId: upstream.id, releaseWhen: 'card_done', onUpstreamFailure: 'block_and_escalate' }],
      actor: 'test',
    }).card;
    let detail = `Upstream dependency ${upstream.id} reached a terminal failure; resolving edge on ${dependent.id} per onUpstreamFailure=block_and_escalate.`;
    let liveDependent = service.getCard(dependent.id);
    sg.commit([
      { op: 'set', path: `workflowCards/${upstream.id}`, value: { ...upstream, columnId: 'in-progress', lifecycle: 'running' } },
      { op: 'set', path: 'workflowRuns/run-up-old-failed', value: {
        schema: 'workflow-run/v1', id: 'run-up-old-failed', boardId: board.id, cardId: upstream.id,
        status: 'failed', taskIds: [], startedAt: 100, updatedAt: 101,
      } },
      { op: 'set', path: 'workflowRuns/run-up-resumed', value: {
        schema: 'workflow-run/v1', id: 'run-up-resumed', boardId: board.id, cardId: upstream.id,
        status: 'running', taskIds: ['task-up-resumed'], startedAt: 200, updatedAt: 201,
      } },
      { op: 'set', path: `workflowCards/${dependent.id}`, value: {
        ...liveDependent,
        lifecycle: 'queued',
        metadata: {
          ...liveDependent.metadata,
          dependencyBlock: { blockedAt: 50, releasedEdges: [] },
          escalation: {
            schema: 'workflow-escalation-state/v1',
            kind: 'needs_decision',
            detail,
            lastEscalation: { schema: 'workflow-escalation/v1', kind: 'needs_decision', detail, raisedBy: 'daemon', raisedAt: 150 },
            attemptCount: 1,
            firstAt: 150,
            lastAt: 150,
            nextAttemptAt: 151,
            humanEscalated: false,
            history: [{ kind: 'needs_decision', detail, runId: null, at: 150 }],
          },
        },
      } },
      { op: 'set', path: 'workflowQueueEntries/adm-stale-dependent', value: {
        schema: 'workflow-queue-entry/v1',
        admissionId: 'adm-stale-dependent',
        cardId: dependent.id,
        boardId: board.id,
        columnId: 'ready',
        groupKey: 'impl',
        priority: 1,
        basePriority: 1,
        priorityLabel: 'normal',
        enqueuedAt: 160,
        queueEpoch: sg.get(`workflowQueueEpoch/${board.id}`) ?? 0,
        notBefore: 151,
      } },
    ], 'test:plant-stale-dependency-escalation', { durable: true });

    let delegateCallsBefore = ledger.calls
      .filter(call => call.server === 'agent-pool' && call.payload?.name === 'delegate_task').length;
    let result = await service.reconcileWorkflowRecovery({ boardId: board.id, force: true });

    let restored = service.getCard(dependent.id);
    assert.equal(restored.lifecycle, 'blocked', 'dependent is restored to dependency wait, not re-engaged');
    assert.equal(restored.metadata?.escalation, undefined, 'stale upstream-failure escalation is cleared once upstream is running again');
    assert.equal(restored.metadata?.dependencyBlock?.blockedAt, 50, 'dependency block clock is preserved');
    assert.equal(service.listQueueEntries(board.id).some(entry => entry.cardId === dependent.id), false, 'stale queue entry is dropped');
    assert.equal(
      ledger.calls.filter(call => call.server === 'agent-pool' && call.payload?.name === 'delegate_task').length,
      delegateCallsBefore,
      'no worker is delegated for an unsatisfied dependency',
    );
    assert.ok(result.dependencyRelease.escalated.some(item => item.cardId === dependent.id && item.resolution === 'dependency_wait_restored'));

    // Idempotency / anti-churn: the dependent is now exactly in dependency wait. Re-running the
    // reconcile (and the escalation driver) with nothing changed must be a durable NO-OP — the restore
    // path re-committing an identical card every tick is version churn, not recovery.
    let settledVersion = service.getCard(dependent.id).version;
    await service.reconcileWorkflowRecovery({ boardId: board.id });
    await service.reconcileWorkflowEscalations({ boardId: board.id }, { proxyManager: ledger.proxy });
    assert.equal(
      service.getCard(dependent.id).version,
      settledVersion,
      'an already-waiting dependent is not re-committed on every reconcile tick',
    );
  });

  it('drive on: a finished stage starts no next stage; the orchestrator is woken where the card rests', async () => {
    let { cardId, taskId } = plantRunningCard('wip-drive');
    let runtimeTasks = new Map([[taskId, { id: taskId, status: 'completed', completedAt: 1500 }]]);

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, runtimeTasks, { drive: true },
    );

    assert.equal(service.getCard(cardId).columnId, 'in-progress');
    assert.equal(result.advanced.some(item => item.cardId === cardId), false);
    assert.equal(ledger.calls.filter(call => call.server === 'agent-pool').length, 0, 'no audit and no re-run');

    service.updateWorkflowBoard({ automation: { recovery: 'auto', returnWake: 'auto' } }, { gatedBy: 'board.control' });
    await service.reconcileWorkflowEscalations({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, { proxyManager: ledger.proxy });

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'in-progress', 'the wake moves no card');
    assert.equal(card.lifecycle, 'running');
    assert.equal(ledger.slotCount(), 1, 'exactly one run is admitted');
    let turn = Object.values(sg.get('workflowRuns')).find(run => run.cardId === cardId && run.status === 'running');
    assert.equal(turn.roleRouting?.stage, 'orchestrate', 'the admitted run is the orchestrator turn');
  });

  it('without drive the card stays out of audit: lifecycle is idle, needs_audit is NOT set, and no audit runs (locks the bug)', async () => {
    // A `completed` run advances the card but does NOT stamp needs_audit (only non-completed terminals
    // do). Pre-fix, the card sat lifecycle=running with no audit ever firing — this locks the lifecycle
    // normalization and the absence of any spawned audit on the read path.
    let { cardId, taskId } = plantRunningCard('wip-locked');
    let runtimeTasks = new Map([[taskId, { id: taskId, status: 'completed', completedAt: 1500 }]]);
    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, runtimeTasks);

    let card = service.getCard(cardId);
    assert.notEqual(card.lifecycle, 'running', 'lifecycle must not stay running after the run terminated');
    assert.equal(card.lifecycle, 'idle');
    assert.equal(ledger.slotCount(), 0, 'the read reconcile never starts an audit run');
  });

  it('execute proof-contract: a `completed` run that produced NO diff is flagged needs_audit', async () => {
    // A clean repo: the execute run exited cleanly but changed nothing — a no-op masquerading as done.
    let { cardId, taskId } = plantRunningCard('wip-nodiff', { cwd: makeGitRepo('nodiff', { dirtyPaths: [] }) });
    let runtimeTasks = new Map([[taskId, { id: taskId, status: 'completed', completedAt: 1500 }]]);

    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, runtimeTasks);

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'in-progress', 'the orchestrator decides what follows');
    assert.equal(card.recoveryFlags.includes('needs_audit'), true,
      'a no-diff completion is surfaced for scrutiny, not presented as finished work');
  });

  it('execute proof-contract: a `completed` run WITH a real diff is clean (no needs_audit)', async () => {
    let { cardId, taskId } = plantRunningCard('wip-realdiff', { cwd: makeGitRepo('realdiff') });
    let runtimeTasks = new Map([[taskId, { id: taskId, status: 'completed', completedAt: 1500 }]]);

    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, runtimeTasks);

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'in-progress');
    assert.equal(card.recoveryFlags.includes('needs_audit'), false,
      'a real, non-trivial diff is not flagged as a no-op');
  });

  // A real git work tree the release-tail probe can read. `dirtyPaths` are written and left
  // uncommitted so the probe sees a non-empty working-tree diff; pass junk paths to exercise the
  // hygiene-offender branch. Returns the repo path for use as a card cwd.
  function makeGitRepo(name, { dirtyPaths = ['src/feature.js'] } = {}) {
    let repo = fs.mkdtempSync(path.join(os.tmpdir(), `wf-repo-${name}-`));
    // Commit identity via env instead of two `git config` subprocesses: each repo setup drops from
    // five synchronous spawns to three (init/add/commit). Real git spawns dominate this file's runtime,
    // and under concurrent suite load their startup latency dilates ~2.5x — trimming the spawn count
    // keeps the slowest case clear of the per-test timeout (same fix shape as the ops-process and
    // workspace-registration stabilizations).
    let env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    let git = (args) => execFileSync('git', args, { cwd: repo, env, stdio: ['ignore', 'ignore', 'ignore'] });
    git(['init', '-q']);
    fs.writeFileSync(path.join(repo, 'README.md'), '# base\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'base']);
    for (let rel of dirtyPaths) {
      let abs = path.join(repo, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, `// work for ${rel}\n`);
    }
    gitRepos.push(repo);
    return repo;
  }

  // Plant a card parked in quality-audit whose audit run has already terminated with `runStatus`,
  // mirroring a card the core reconcile advanced and whose on_enter audit then finished.
  function plantAuditedCard(id, runStatus = 'completed', { cwd = null, executedBy = [], leaseOwner = null } = {}) {
    let created = service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Audited work item.',
      columnId: 'in-progress',
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      assignedAgent: 'backend-engineer',
      acceptanceCriteria: ['Done when audited'],
      cwd,
      actor: 'test',
    });
    let card = created.card;
    // executedBy records who ran the card (the run path stamps principal.id). A card the daemon
    // executed in autonomous mode carries 'daemon' here — the separated-duty constraint the release
    // tail must honour when deciding whether the daemon may sign its own audit floor.
    let metadata = executedBy.length ? { ...card.metadata, executedBy } : card.metadata;
    sg.commit([
      { op: 'set', path: `workflowCards/${id}`, value: { ...card, metadata, columnId: 'quality-audit', lifecycle: 'idle' } },
      { op: 'set', path: `workflowRuns/run-${id}`, value: {
        schema: 'workflow-run/v1', id: `run-${id}`, boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: id,
        status: runStatus, taskIds: [`task-${id}`], startedAt: 900, updatedAt: 1500, completedAt: 1500,
        ...(leaseOwner ? { leaseOwner } : {}),
      } },
    ], 'test:plant-audited');
    return id;
  }

  // Proof-contract: a finished audit run must carry an explicit PASS verdict to advance. This map mirrors
  // the auditor's final output (read via workerFinalAnswerText) carrying a COMPLETION_PROOF marker.
  function verdictTasks(cardId, text) {
    return new Map([[`task-${cardId}`, { id: `task-${cardId}`, status: 'completed', completedAt: 1500, events: [{ text }] }]]);
  }

  // The tail moves nothing on a PASS: it asks the orchestrator, whose recorded decision closes the card.
  async function decideClose(cardId) {
    let held = service.getCard(cardId);
    assert.equal(held.columnId, 'quality-audit', 'the PASS is delivered while the card stays in audit');
    assert.ok(held.metadata.commitDecisionPending, 'the orchestrator is asked to decide');
    let decided = await service.commitCardForCard({
      cardId,
      decision: 'no_commit',
      reason: 'Nothing to commit for this card.',
    });
    assert.equal(decided.ok, true, decided.reason);
    return service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true });
  }

  it('autonomous tail: a PASS verdict closes the card as delivered', async () => {
    // Pin publishMode 'manual': a PASS closes the card without forcing a commit-publish transition.
    service.updateWorkflowBoard({ mode: 'autonomous', automation: { publishMode: 'manual' } }, { gatedBy: 'board.control' });
    let cardId = plantAuditedCard('aud-pass');

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, verdictTasks(cardId, 'Audit complete.\nCOMPLETION_PROOF: PASS'), { drive: true },
    );
    result = await decideClose(cardId);

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'done', 'a PASS verdict closes the card as delivered');
    let checks = sg.get(`workflowChecks/${cardId}`)?.checks ?? {};
    assert.equal(checkPassed(checks.audit), true, 'the daemon signed the audit floor check on a real verdict');
    assert.equal(checks.audit.signedBy, 'daemon', 'the signature records the daemon as the signer');
    assert.ok(result.releaseTail.closed.includes(cardId));
    assert.equal(result.releaseTail.advanced.some(item => item.toColumnId === 'commit-publish'), false, 'no commit-publish transition is forced');
  });

  it('autonomous tail: ignores non-audit terminal runs instead of treating them as audit no-verdict', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous', automation: { publishMode: 'manual' } }, { gatedBy: 'board.control' });
    let cardId = plantAuditedCard('aud-non-audit-run', 'completed', {
      leaseOwner: 'orchestrator',
      executedBy: ['daemon'],
    });
    let seeded = service.getCard(cardId);
    sg.commit([{
      op: 'set',
      path: `workflowCards/${cardId}`,
      value: {
        ...seeded,
        metadata: {
          ...seeded.metadata,
          enteredColumn: 'quality-audit',
          enteredColumnAt: 1000,
        },
        version: seeded.version + 1,
      },
    }], 'test:entered-audit-after-execution-run-start');

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID },
      verdictTasks(cardId, 'The execution stage completed.\nWORKFLOW_RESULT: completed'),
      { drive: true },
    );

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'quality-audit', 'a non-audit run cannot advance or rework the audit stage');
    assert.equal(card.metadata?.escalation, undefined, 'the release tail must not invent a no-verdict audit escalation');
    assert.equal(card.recoveryFlags.includes('needs_audit'), false, 'no false audit flag is added from a non-audit run');
    assert.equal(result.releaseTail.advanced.some(item => item.cardId === cardId), false, 'non-audit evidence does not advance');
  });

  it('autonomous scope: a backlog card with acceptance but no owner gets an owner and self-advances', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    let created = service.createOrUpdateCard({
      title: 'Self-scope me',
      body: 'Arrived without an owner.',
      columnId: 'backlog',
      projectId: 'agent-portal',
      domain: 'ui',
      acceptanceCriteria: ['It runs'],
      files: ['symbiote-ui/widget.js'],
      actor: 'test',
    });
    assert.equal(created.card.owner ?? null, null, 'no owner at intake');

    await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true },
    );

    let card = service.getCard(created.card.id);
    assert.notEqual(card.columnId, 'backlog', 'the autonomous scope stage advanced the card out of backlog');
    assert.ok(card.owner, 'the autonomous scope stage assigned an owner so the execution contract is met');
  });

  it('separated-duty: the daemon may NOT self-sign+advance a card it executed without a waiver', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    // The daemon both ran AND reconciles this card (autonomous mode): 'daemon' is in executedBy.
    let cardId = plantAuditedCard('aud-selfsign', 'completed', { executedBy: ['daemon'] });

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, verdictTasks(cardId, 'Audit complete.\nCOMPLETION_PROOF: PASS'), { drive: true },
    );

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'quality-audit', 'an executor-daemon cannot auto-pass its own card');
    assert.equal(card.recoveryFlags.includes('needs_audit'), true, 'it is held for an independent sign-off');
    assert.equal(checkPassed(sg.get(`workflowChecks/${cardId}`)?.checks?.audit), false, 'no self-signed audit pass is written');
    assert.equal(result.releaseTail.advanced.some(i => i.cardId === cardId), false);
  });

  it('separated-duty: an INDEPENDENT audit sign-off lets the daemon advance the card it executed', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    let cardId = plantAuditedCard('aud-indep', 'completed', { executedBy: ['daemon'] });
    // A reviewer who did NOT execute the card signs the audit floor (the update_item AUDIT path).
    let reviewer = humanPrincipal({ id: 'code-reviewer', label: 'code-reviewer' });
    let signed = service.createOrUpdateCard({ cardId, checks: { audit: 'passed' } }, reviewer);
    assert.equal(signed.ok, true, 'an independent principal can sign the floor');

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true },
    );
    result = await decideClose(cardId);

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'done', 'an independent sign-off advances the card');
    assert.ok(result.releaseTail.closed.includes(cardId));
  });

  it('autonomous tail: a configured reviewer agent PASS run is an independent sign-off (no human needed)', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    // The daemon executed the card; an independent reviewer agent (code-reviewer is a configured
    // quality-audit agent) ran the audit and reported PASS — separated duty is satisfied without a human.
    let cardId = plantAuditedCard('aud-reviewer', 'completed', { executedBy: ['daemon'], leaseOwner: 'code-reviewer' });

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, verdictTasks(cardId, 'Audit complete.\nCOMPLETION_PROOF: PASS'), { drive: true },
    );
    result = await decideClose(cardId);

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'done', 'an independent reviewer-agent PASS advances the card autonomously');
    let audit = sg.get(`workflowChecks/${cardId}`)?.checks?.audit;
    assert.equal(checkPassed(audit), true, 'the floor is signed on the reviewer PASS');
    assert.equal(audit.signedBy, 'code-reviewer', 'the sign is attributed to the independent reviewer, not the daemon');
    assert.ok(result.releaseTail.closed.includes(cardId));
  });

  it('autonomous tail: a PASS run owned by a non-reviewer agent is NOT an independent sign-off (held)', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    // The run is owned by an executor agent, not a configured quality-audit reviewer — separated duty
    // is not satisfied, so a daemon-executed card is held for a real independent sign-off.
    let cardId = plantAuditedCard('aud-nonrev', 'completed', { executedBy: ['daemon'], leaseOwner: 'backend-engineer' });

    await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, verdictTasks(cardId, 'Audit complete.\nCOMPLETION_PROOF: PASS'), { drive: true },
    );

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'quality-audit', 'a non-reviewer PASS does not advance a daemon-executed card');
    assert.equal(card.recoveryFlags.includes('needs_audit'), true, 'it is held for an independent sign-off');
  });

  it('separated-duty: an explicit per-board waiver lets the daemon self-sign, recording the approver', async () => {
    service.updateWorkflowBoard(
      { mode: 'autonomous', automation: { daemonFloorSignWaiver: { approver: 'local-human', reason: 'small board, accepted risk' } } },
      { gatedBy: 'board.control' },
    );
    let cardId = plantAuditedCard('aud-waived', 'completed', { executedBy: ['daemon'] });

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, verdictTasks(cardId, 'Audit complete.\nCOMPLETION_PROOF: PASS'), { drive: true },
    );
    result = await decideClose(cardId);

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'done', 'the waiver authorizes the daemon self-sign+advance');
    let audit = sg.get(`workflowChecks/${cardId}`)?.checks?.audit;
    assert.equal(checkPassed(audit), true, 'the audit floor is signed under the waiver');
    assert.equal(audit.signedBy, 'daemon', 'the daemon is recorded as the signer');
    assert.equal(audit.waiver.approver, 'local-human', 'the waiver approver is recorded for attribution');
    assert.ok(result.releaseTail.closed.includes(cardId));
  });

  it('release tests advise: a PASS verdict with a failing unit suite still advances and records the failure', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    let cardId = plantAuditedCard('aud-testfail');
    releaseTestVerdict = { available: true, passed: false, failing: 1, failingNames: ['flaky suite'], reason: 'unit tests failed (1 failing)' };

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, verdictTasks(cardId, 'Audit complete.\nCOMPLETION_PROOF: PASS'), { drive: true },
    );
    result = await decideClose(cardId);

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'done', 'failing unit tests never block the transition');
    assert.equal(card.metadata.escalation, undefined, 'no rework is raised by the test result');
    let audit = sg.get(`workflowChecks/${cardId}`)?.checks?.audit;
    assert.equal(checkPassed(audit), true);
    assert.equal(audit.releaseTests.advisory, true, 'the failure is recorded as advice');
    assert.match(audit.releaseTests.reason, /unit tests failed/);
    assert.equal(card.metadata.releaseTests.failing, 1, 'the card carries the advice for the commit decision');
    assert.ok(result.releaseTail.closed.includes(cardId));
  });

  it('release gate: a PASS verdict with a green unit suite closes the card as delivered', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    let cardId = plantAuditedCard('aud-testpass');
    releaseTestVerdict = { available: true, passed: true, passing: 869, reason: 'unit tests passed (869)' };

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, verdictTasks(cardId, 'Audit complete.\nCOMPLETION_PROOF: PASS'), { drive: true },
    );
    result = await decideClose(cardId);

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'done', 'a green suite plus a PASS verdict advances the card');
    assert.ok(result.releaseTail.closed.includes(cardId));
  });

  // AU21: expected-red is a STRUCTURED, SCOPED contract — a typed `metadata.expectedRedTests` allow-list,
  // every failing test must match it, the red set must be enumerable (no timeouts), and only an
  // INDEPENDENT auditor may ledger it. Helper plants the declaration + a scoped failing probe.
  function plantExpectedRed(id, { declared, failingNames, enumerable = true, leaseOwner = 'qa-engineer', executedByAgents = null }) {
    service.updateWorkflowBoard({ mode: 'autonomous', automation: { publishMode: 'manual' } }, { gatedBy: 'board.control' });
    let cardId = plantAuditedCard(id, 'completed', {
      cwd: makeGitRepo(id, { dirtyPaths: ['src/feature.js'] }),
      executedBy: ['daemon'],
      leaseOwner,
    });
    let card = service.getCard(cardId);
    sg.commit([{
      op: 'set',
      path: `workflowCards/${cardId}`,
      value: {
        ...card,
        metadata: {
          ...card.metadata,
          expectedRedTests: declared,
          ...(executedByAgents ? { executedByAgents } : {}),
        },
        version: card.version + 1,
      },
    }], 'test:expected-red-contract');
    releaseTestVerdict = {
      available: true, passed: false, failing: failingNames.length, passing: 83,
      failingNames, enumerable, timedOut: !enumerable,
      reason: `unit tests failed (${failingNames.length} failing)`,
    };
    return cardId;
  }

  it('release gate: a structured expected-red contract closes when EVERY failing test is declared', async () => {
    let cardId = plantExpectedRed('aud-expected-red', {
      declared: ['downstream slice'],
      failingNames: ['downstream slice A regenerates', 'downstream slice B regenerates'],
    });

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID },
      verdictTasks(cardId, 'Reviewed; the two downstream-slice reds are the declared expected-red set.\nCOMPLETION_PROOF: PASS'),
      { drive: true },
    );
    result = await decideClose(cardId);

    let advanced = service.getCard(cardId);
    assert.equal(advanced.columnId, 'done', 'a fully-declared expected-red set lets audit close');
    let audit = sg.get(`workflowChecks/${cardId}`)?.checks?.audit;
    assert.equal(checkPassed(audit), true, 'the audit floor is still signed');
    assert.equal(audit.signedBy, 'qa-engineer');
    assert.equal(audit.releaseTests.expectedRed, true);
    assert.deepEqual(audit.releaseTests.declared, ['downstream slice']);
    assert.ok(result.releaseTail.closed.includes(cardId));
  });

  it('release tests advise: an UNDECLARED failing test is not ledgered as expected-red but never holds the card', async () => {
    let cardId = plantExpectedRed('aud-unexpected-red', {
      declared: ['downstream slice'],
      failingNames: ['downstream slice A regenerates', 'auth login flow'], // second is a real regression
    });

    await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID },
      verdictTasks(cardId, 'COMPLETION_PROOF: PASS'),
      { drive: true },
    );
    await decideClose(cardId);

    let advanced = service.getCard(cardId);
    assert.notEqual(advanced.columnId, 'quality-audit', 'a test result never blocks the transition');
    let audit = sg.get(`workflowChecks/${cardId}`)?.checks?.audit;
    assert.equal(audit.releaseTests.advisory, true, 'a red outside the declared set is recorded as advice, not as expected-red');
  });

  it('release tests advise: an un-enumerable red (timeout) is never accepted as expected-red', async () => {
    let cardId = plantExpectedRed('aud-timeout-red', {
      declared: ['downstream slice'],
      failingNames: [],
      enumerable: false,
    });

    await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID },
      verdictTasks(cardId, 'COMPLETION_PROOF: PASS'),
      { drive: true },
    );
    await decideClose(cardId);

    assert.notEqual(service.getCard(cardId).columnId, 'quality-audit', 'a timed-out suite never blocks the transition');
    let audit = sg.get(`workflowChecks/${cardId}`)?.checks?.audit;
    assert.equal(audit.releaseTests.advisory, true, 'a timed-out suite is un-scopeable: advice, not expected-red');
  });

  it('release gate: a daemon self-sign cannot ledger expected-red (only an independent auditor may)', async () => {
    // Same agent slug ran the work AND the audit → auditorIndependent is false (AU01), so there is no
    // independent ledger authority; the expected-red declaration must NOT wave the red suite through.
    let cardId = plantExpectedRed('aud-selfsign-red', {
      declared: ['downstream slice'],
      failingNames: ['downstream slice A regenerates'],
      leaseOwner: 'backend-engineer',
      executedByAgents: ['backend-engineer'],
    });

    await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID },
      verdictTasks(cardId, 'COMPLETION_PROOF: PASS'),
      { drive: true },
    );

    assert.equal(service.getCard(cardId).columnId, 'quality-audit', 'no independent auditor → expected-red is not honoured');
  });

  it('AU01: an auditor that also produced the work (overlapping pool) is NOT treated as independent', async () => {
    // A board whose in-progress and quality-audit pools share `qa-engineer`: qa-engineer executed the
    // work AND ran the audit. The audit run's PASS must NOT be laundered as an "independent reviewer
    // PASS" — that is a self-audit, and it is the only gate before an unsupervised merge.
    service.updateWorkflowBoard({ mode: 'autonomous', automation: { publishMode: 'manual' } }, { gatedBy: 'board.control' });
    let cardId = plantAuditedCard('aud-selfpool', 'completed', {
      cwd: makeGitRepo('selfpool', { dirtyPaths: ['src/feature.js'] }),
      executedBy: ['daemon'],
      leaseOwner: 'qa-engineer',
    });
    let card = service.getCard(cardId);
    sg.commit([{
      op: 'set', path: `workflowCards/${cardId}`,
      value: { ...card, metadata: { ...card.metadata, executedByAgents: ['qa-engineer'] }, version: card.version + 1 },
    }], 'test:overlap-pool');
    releaseTestVerdict = { available: true, passed: true, passing: 900, reason: 'unit tests passed (900)' };

    await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID },
      verdictTasks(cardId, 'Reviewed, all good.\nCOMPLETION_PROOF: PASS'),
      { drive: true },
    );

    assert.equal(service.getCard(cardId).columnId, 'quality-audit', 'a self-auditing agent does not advance its own card');
  });

  it('AU01: a disjoint-pool reviewer PASS still advances (independence preserved for the default board)', async () => {
    // Contrast: the executor agent (backend-engineer) differs from the auditor (qa-engineer), so the
    // reviewer PASS is a genuine independent sign-off and the card advances as before.
    service.updateWorkflowBoard({ mode: 'autonomous', automation: { publishMode: 'manual' } }, { gatedBy: 'board.control' });
    let cardId = plantAuditedCard('aud-disjoint', 'completed', {
      cwd: makeGitRepo('disjoint', { dirtyPaths: ['src/feature.js'] }),
      executedBy: ['daemon'],
      leaseOwner: 'qa-engineer',
    });
    let card = service.getCard(cardId);
    sg.commit([{
      op: 'set', path: `workflowCards/${cardId}`,
      value: { ...card, metadata: { ...card.metadata, executedByAgents: ['backend-engineer'] }, version: card.version + 1 },
    }], 'test:disjoint-pool');
    releaseTestVerdict = { available: true, passed: true, passing: 900, reason: 'unit tests passed (900)' };

    await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID },
      verdictTasks(cardId, 'Reviewed, all good.\nCOMPLETION_PROOF: PASS'),
      { drive: true },
    );
    await decideClose(cardId);

    assert.equal(service.getCard(cardId).columnId, 'done', 'an independent reviewer PASS advances the card');
  });

  it('release gate: a docs-only changeset skips the unit suite (nothing to verify) and advances', async () => {
    // Intent is the Stage-1 audit gate skip; pin publishMode 'manual' so the card halts at commit-publish
    // (the L5 default would otherwise auto-merge it straight to done).
    service.updateWorkflowBoard({ mode: 'autonomous', automation: { publishMode: 'manual' } }, { gatedBy: 'board.control' });
    let cardId = plantAuditedCard('aud-docsonly', 'completed', { cwd: makeGitRepo('docsonly', { dirtyPaths: ['docs/note.md'] }) });
    // A failing stub WOULD hold a code change — but a docs-only changeset must skip the gate entirely,
    // so the load-sensitive suite can never falsely hold a change it could not verify anyway.
    releaseTestVerdict = { available: true, passed: false, failing: 1, reason: 'unit tests failed (1 failing)' };

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, verdictTasks(cardId, 'Audit complete.\nCOMPLETION_PROOF: PASS'), { drive: true },
    );
    result = await decideClose(cardId);

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'done', 'a docs-only change is not gated on the unit suite');
    assert.equal(card.recoveryFlags.includes('needs_audit'), false, 'not held for rework');
    assert.ok(result.releaseTail.closed.includes(cardId));
  });

  it('proof-contract: a completed audit run with NO verdict is held as needs_audit, never auto-passed', async () => {
    service.updateWorkflowBoard(
      { mode: 'autonomous', automation: { publishMode: 'after_audit' } }, { gatedBy: 'board.control' },
    );
    let cardId = plantAuditedCard('aud-noverdict');

    // Empty runtimeTasks → the run completed cleanly but emitted no PASS/FAIL verdict.
    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true },
    );

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'quality-audit', 'completed != approved: no verdict means no advance');
    assert.equal(card.recoveryFlags.includes('needs_audit'), true, 'the card is surfaced as needs_audit, not silently parked');
    assert.equal(checkPassed(sg.get(`workflowChecks/${cardId}`)?.checks?.audit), false, 'no pass is fabricated');
    assert.equal(result.releaseTail.advanced.some(i => i.cardId === cardId), false);
  });

  it('return loop: a verdict-less audit raises a rework escalation so the orchestrator re-routes it', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    let cardId = plantAuditedCard('aud-return');

    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true });

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'quality-audit', 'held pending re-engagement');
    assert.equal(card.recoveryFlags.includes('needs_audit'), true);
    assert.equal(card.metadata.escalation.kind, 'rework', 'the problem returns to the orchestrator as a rework escalation');
    assert.equal(card.metadata.reworkCycles, 1, 'a consecutive-rework counter is started');
  });

  it('return loop: a card ALREADY flagged needs_audit (no escalation) is still rescued back to the orchestrator', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    let cardId = plantAuditedCard('aud-prewedged');
    // Simulate a card wedged before this code shipped: needs_audit set, no verdict, no escalation.
    let seeded = service.getCard(cardId);
    sg.commit([{ op: 'set', path: `workflowCards/${cardId}`, value: { ...seeded, recoveryFlags: ['needs_audit'] } }], 'test:prewedge');

    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true });

    let card = service.getCard(cardId);
    assert.equal(card.metadata.escalation?.kind, 'rework', 'a pre-flagged needs_audit card still gets a rework escalation raised');
  });

  it('return-loop: below the return cap a verdict-less audit returns to the orchestrator with its count (no business rework limit)', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    let cardId = plantAuditedCard('aud-backstop');
    let seeded = service.getCard(cardId);
    sg.commit([{ op: 'set', path: `workflowCards/${cardId}`, value: { ...seeded, metadata: { ...seeded.metadata, reworkCycles: 3 } } }], 'test:seed-rework');

    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true });

    let card = service.getCard(cardId);
    assert.equal(card.metadata.escalation.kind, 'rework', 'past the limit it still returns to the orchestrator as rework — asking a human is the orchestrator\'s decision, not the board\'s');
    assert.notEqual(card.columnId, 'needs-decision', 'the board never parks it for a human itself');
    assert.deepEqual(card.metadata.escalation.lastEscalation.options, [], 'no board-fabricated retry/reject options');
    assert.doesNotMatch(card.metadata.escalation.lastEscalation.detail, /exhausted|used up/i, 'no hardcoded rework limit');
    assert.match(card.metadata.escalation.lastEscalation.detail, /4 of 8 returns before an owner escalation/, 'the detail names the count against the cap');
    assert.equal(card.metadata.reworkCycles, 4);
  });

  it('reject decision: a run that ends WORKFLOW_RESULT: rejected retires the card to the reject terminal', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    let created = service.createOrUpdateCard({
      id: 'rej-1', title: 'Reject me', columnId: 'in-progress', projectId: 'agent-portal', domain: 'backend',
      owner: 'orchestrator', acceptanceCriteria: ['x'], actor: 'test',
    });
    sg.commit([
      { op: 'set', path: 'workflowCards/rej-1', value: { ...created.card, columnId: 'ready', lifecycle: 'running' } },
      { op: 'set', path: 'workflowRuns/run-rej-1', value: {
        schema: 'workflow-run/v1', id: 'run-rej-1', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: 'rej-1',
        status: 'running', taskIds: ['task-rej-1'], startedAt: 900, updatedAt: 1500,
      } },
    ], 'test:reject');
    let tasks = new Map([['task-rej-1', { id: 'task-rej-1', status: 'completed', completedAt: 1500, events: [{ text: 'Out of scope.\nESCALATION_DETAIL: not worth it\nWORKFLOW_RESULT: rejected' }] }]]);

    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, tasks, { drive: true });

    let card = service.getCard('rej-1');
    assert.equal(card.columnId, 'rejected', 'the reject decision routes the card to the reject terminal');
    assert.equal(card.metadata.resolution.status, 'rejected');
    assert.equal(card.metadata.resolution.reason, 'not worth it');
  });

  it('replyToCard: a human answer on a parked needs_human card clears the decision and returns it to the orchestrator', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    let created = service.createOrUpdateCard({
      id: 'dec-1', title: 'Decide', columnId: 'in-progress', projectId: 'agent-portal', domain: 'backend',
      owner: 'orchestrator', acceptanceCriteria: ['x'], actor: 'test',
    });
    // An orchestrator-raised needs_human ask, parked in the decision lane (the only way a card gets here now).
    let escalation = {
      schema: 'workflow-escalation-state/v1', kind: 'needs_human',
      lastEscalation: { schema: 'workflow-escalation/v1', kind: 'needs_human', detail: 'pick one', options: [{ id: 'a', label: 'A' }] },
      attemptCount: 3, humanEscalated: false,
    };
    sg.commit([{ op: 'set', path: 'workflowCards/dec-1', value: { ...created.card, columnId: 'needs-decision', metadata: { ...created.card.metadata, escalation } } }], 'test:park');

    // The human only ANSWERS the orchestrator's question (Axis C reply) — they do not route or reject.
    let result = service.replyToCard({ boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: 'dec-1', optionId: 'a', body: 'do X' });
    assert.equal(result.ok, true);
    assert.equal(result.resolved, true, 'the reply resolves the live decision');
    let answered = service.getCard('dec-1');
    assert.equal(answered.metadata.escalation, undefined, 'the human answer clears the live escalation episode');
    assert.equal(answered.metadata.humanAnswer.optionId, 'a', 'the human answer is recorded for the orchestrator');
    assert.ok(Array.isArray(answered.metadata.returns) && answered.metadata.returns.length >= 1, 'a routed return is queued into the orchestrator inbox');

    // The re-engagement driver wakes the orchestrator carrying the answer and routes the card out of the lane.
    await service.reconcileWorkflowEscalations({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, {});
    let card = service.getCard('dec-1');
    assert.notEqual(card.columnId, 'needs-decision', 'the answered card leaves the decision lane back toward the orchestrator');
  });

  it('convergence: a daemon-executed card with an independently-signed PASS audit advances out of quality-audit', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    let cardId = plantAuditedCard('aud-signed', 'completed', { executedBy: ['daemon'] });
    // An independent reviewer (NOT the executor) signs the audit floor PASS via the update_item AUDIT path.
    let reviewer = humanPrincipal({ id: 'code-reviewer', label: 'code-reviewer' });
    let signed = service.createOrUpdateCard({ cardId, checks: { audit: 'passed' } }, reviewer);
    assert.equal(signed.ok !== false, true, 'the independent reviewer can sign the audit floor');
    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true });
    await decideClose(cardId);
    let card = service.getCard(cardId);
    assert.notEqual(card.columnId, 'quality-audit',
      `a daemon-executed card with an independently-signed PASS audit must advance out of quality-audit; stuck in ${card.columnId}`);
  });

  it('autonomous tail + publishMode after_audit: a verdict-passed card closes as delivered, skipping commit-publish', async () => {
    service.updateWorkflowBoard(
      { mode: 'autonomous', automation: { publishMode: 'after_audit' } }, { gatedBy: 'board.control' },
    );
    let repo = makeGitRepo('close', { dirtyPaths: ['src/feature.js'] });
    let cardId = plantAuditedCard('aud-close', 'completed', { cwd: repo });

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, verdictTasks(cardId, 'WORKFLOW_RESULT: pass'), { drive: true },
    );
    result = await decideClose(cardId);

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'done', 'a passed audit closes the card as delivered');
    let checks = sg.get(`workflowChecks/${cardId}`)?.checks ?? {};
    assert.equal(checkPassed(checks.audit), true, 'audit floor check signed');
    assert.ok(result.releaseTail.closed.includes(cardId), 'the card is reported closed');
    assert.equal(fs.existsSync(path.join(repo, 'src/feature.js')), true, 'the uncommitted change is left in place');
    let events = service.listEvents({ cardId });
    assert.equal(events.some(e => e.toColumnId === 'commit-publish'), false, 'no commit-publish transition is recorded');
    assert.ok(events.some(e => e.toColumnId === 'done'), 'the close is recorded');
  });

  it('an audited card with an empty working tree closes on its verified result, without commit or publication', async () => {
    service.updateWorkflowBoard(
      { mode: 'autonomous', automation: { publishMode: 'after_audit' } }, { gatedBy: 'board.control' },
    );
    // A clean repo (no uncommitted diff): a result-only task has nothing to commit or publish.
    let cardId = plantAuditedCard('aud-empty', 'completed', { cwd: makeGitRepo('empty', { dirtyPaths: [] }) });

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, verdictTasks(cardId, 'WORKFLOW_RESULT: pass'), { drive: true },
    );
    result = await decideClose(cardId);

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'done', 'the passed audit closes the card; there is nothing to publish');
    let checks = sg.get(`workflowChecks/${cardId}`)?.checks ?? {};
    assert.equal(checkPassed(checks.cleanDiff), false, 'no clean-diff pass is fabricated without a diff');
    assert.equal(result.releaseTail.closed.includes(cardId), true);
  });

  it('proof-contract: a hygiene offender in the worktree does not block delivery; no hygiene pass is fabricated', async () => {
    service.updateWorkflowBoard(
      { mode: 'autonomous', automation: { publishMode: 'after_audit' } }, { gatedBy: 'board.control' },
    );
    let cardId = plantAuditedCard('aud-junk', 'completed', {
      cwd: makeGitRepo('junk', { dirtyPaths: ['src/feature.js', '.env.local'] }),
    });

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, verdictTasks(cardId, 'WORKFLOW_RESULT: pass'), { drive: true },
    );
    result = await decideClose(cardId);

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'done', 'the audited card closes; the commit gate is the one that refuses offenders');
    assert.equal(card.recoveryFlags.includes('needs_audit'), false);
    assert.equal(checkPassed(sg.get(`workflowChecks/${cardId}`)?.checks?.hygiene), false, 'no hygiene pass fabricated');
    assert.ok(result.releaseTail.closed.includes(cardId));
  });

  it('autonomous tail: a failed audit run is NOT auto-passed — it is left in quality-audit for recovery', async () => {
    service.updateWorkflowBoard(
      { mode: 'autonomous', automation: { publishMode: 'after_audit' } }, { gatedBy: 'board.control' },
    );
    let cardId = plantAuditedCard('aud-fail', 'error');

    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true });

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'quality-audit', 'a terminal-failed audit run never auto-advances');
    let checks = sg.get(`workflowChecks/${cardId}`)?.checks ?? {};
    assert.equal(checkPassed(checks.audit), false, 'no audit pass is fabricated for a failed run');
  });

  it('armed mode: the autonomous tail stays off — a finished audit card waits for a human', async () => {
    // The default board is now L5 full-auto; this test pins armed to exercise the non-autonomous tail.
    service.updateWorkflowBoard({ mode: 'armed' }, { gatedBy: 'board.control' });
    let cardId = plantAuditedCard('aud-armed');

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true },
    );

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'quality-audit', 'armed mode keeps the independent human/agent sign-off');
    assert.equal(result.releaseTail, null, 'no release tail runs outside autonomous mode');
    assert.equal(result.backlog, null, 'no backlog self-start runs outside autonomous mode');
  });

  // Plant a card parked in backlog with or without an execution contract, without firing creation-time
  // automation (created in in-progress, which is lease-gated, then moved to backlog).
  function plantBacklogCard(id, { contract = true } = {}) {
    let created = service.createOrUpdateCard({
      id, title: `Card ${id}`, body: 'Backlog item.', columnId: 'in-progress',
      projectId: 'agent-portal', domain: 'backend',
      owner: contract ? 'orchestrator' : null,
      acceptanceCriteria: contract ? ['Done when shipped'] : [],
      actor: 'test',
    });
    sg.commit([{ op: 'set', path: `workflowCards/${id}`, value: { ...created.card, columnId: 'backlog', lifecycle: 'idle' } }], 'test:plant-backlog');
    return id;
  }

  it('autonomous backlog: a scoped card auto-promotes to the orchestrate column (then orchestration fires)', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    let cardId = plantBacklogCard('bl-scoped', { contract: true });

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true },
    );

    assert.ok(result.backlog.promoted.some(p => p.cardId === cardId && p.toColumnId === 'ready'),
      'a scoped backlog card is promoted to the orchestrate column');
    assert.notEqual(service.getCard(cardId).columnId, 'backlog', 'the card has left the backlog');
  });

  it('autonomous backlog: a raw card with no contract is surfaced for one-shot scope, not promoted', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    let cardId = plantBacklogCard('bl-raw', { contract: false });

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true },
    );

    assert.ok(result.backlog.scopeNeeded.includes(cardId), 'a raw backlog card is surfaced for scope');
    assert.equal(result.backlog.promoted.some(p => p.cardId === cardId), false, 'a card with no contract is not promoted');
  });

  it('autonomous inbox: a raw idea is auto-promoted from the classify column into backlog for scoping', async () => {
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
    service.createOrUpdateCard({
      id: 'idea-1', title: 'Raw idea', body: 'Something to maybe do.', columnId: 'ideas',
      projectId: 'agent-portal', actor: 'test',
    });
    assert.equal(service.getCard('idea-1').columnId, 'ideas', 'the idea starts in the inbox');

    await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true },
    );

    // The inbox driver promotes ideas → backlog; the backlog driver then keeps it in backlog for the
    // one-shot scope (a raw idea has no execution contract yet). The board now runs idea → done with no
    // human step at all.
    assert.equal(service.getCard('idea-1').columnId, 'backlog', 'the idea is auto-promoted to backlog for scoping');
  });

  it('inbox promotion is autonomous-only: armed mode keeps the classify column a human inbox', async () => {
    service.updateWorkflowBoard({ mode: 'armed' }, { gatedBy: 'board.control' });
    service.createOrUpdateCard({
      id: 'idea-armed', title: 'Idea', columnId: 'ideas', projectId: 'agent-portal', actor: 'test',
    });

    await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true },
    );

    assert.equal(service.getCard('idea-armed').columnId, 'ideas', 'armed mode does not auto-promote ideas');
  });

  it('default board is L5 full-auto: a verdict-passed card walks all the way to done with no human', async () => {
    // No mode/automation override — the default board IS L5 (autonomous + after_audit + every autoAdvance).
    assert.equal(service.ensureBoard().mode, 'autonomous');
    assert.equal(service.ensureBoard().automation.autonomyLevel, 5);
    let cardId = plantAuditedCard('aud-l5', 'completed', { cwd: makeGitRepo('l5', { dirtyPaths: ['src/x.js'] }) });
    releaseTestVerdict = { available: true, passed: true };

    await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, verdictTasks(cardId, 'Audit complete.\nCOMPLETION_PROOF: PASS'), { drive: true },
    );
    await decideClose(cardId);

    assert.equal(service.getCard(cardId).columnId, 'done', 'L5 auto-advances + auto-merges the card to done');
  });

  it('per-column autoAdvance gate: a false quality-audit column holds the card for a human (Stage 1)', async () => {
    service.updateWorkflowColumn(
      { columnId: 'quality-audit', patch: { automation: { autoAdvance: false } }, actor: 'test', reason: 'gate audit' },
    );
    let cardId = plantAuditedCard('aud-gated', 'completed', { cwd: makeGitRepo('gated', { dirtyPaths: ['src/y.js'] }) });
    releaseTestVerdict = { available: true, passed: true };

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, verdictTasks(cardId, 'Audit complete.\nCOMPLETION_PROOF: PASS'), { drive: true },
    );

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'quality-audit', 'autoAdvance:false parks the card in quality-audit');
    assert.equal(card.metadata?.awaitingHuman?.stage, 'quality-audit', 'the card is marked awaitingHuman');
    assert.equal(result.releaseTail.advanced.some(i => i.cardId === cardId), false, 'the daemon does not advance it');
    assert.ok(result.releaseTail.awaitingHuman.includes(cardId));
  });

  it('per-column autoAdvance gate: a true quality-audit column advances the card (control)', async () => {
    assert.equal(service.ensureBoard().columns.find(c => c.id === 'quality-audit').automation.autoAdvance, true);
    let cardId = plantAuditedCard('aud-ungated', 'completed', { cwd: makeGitRepo('ungated', { dirtyPaths: ['src/z.js'] }) });
    releaseTestVerdict = { available: true, passed: true };

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, verdictTasks(cardId, 'Audit complete.\nCOMPLETION_PROOF: PASS'), { drive: true },
    );
    result = await decideClose(cardId);

    assert.notEqual(service.getCard(cardId).columnId, 'quality-audit', 'autoAdvance:true advances past audit');
    assert.ok(result.releaseTail.advanced.some(i => i.cardId === cardId) || result.releaseTail.closed.includes(cardId));
  });

  it('a card resting in commit-publish is held under a named hold wait, never merged, closed or escalated by the tail', async () => {
    let cardId = plantAuditedCard('pub-held', 'completed', { cwd: makeGitRepo('pubheld', { dirtyPaths: ['src/p.js'] }) });
    sg.commit([
      { op: 'set', path: `workflowCards/${cardId}`, value: { ...service.getCard(cardId), columnId: 'commit-publish' } },
      { op: 'set', path: `workflowChecks/${cardId}`, value: {
        schema: 'workflow-checks/v1', cardId,
        checks: { audit: 'passed' }, updatedAt: 1500, updatedBy: 'test',
      } },
    ], 'test:plant-publish');

    let result = await service.reconcileWorkflowRuntimeTasks(
      { boardId: DEFAULT_WORKFLOW_BOARD_ID }, new Map(), { drive: true },
    );

    let card = service.getCard(cardId);
    assert.equal(card.columnId, 'commit-publish', 'the tail does not move a publish-held card');
    assert.equal(result.releaseTail.closed.includes(cardId), false, 'the tail never merges or closes it');
    assert.equal(card.metadata.escalation, undefined, 'a named hold is not an escalation');
  });

  it('per-column autoAdvance gate: a false ready column does not auto-start on-enter orchestration', async () => {
    service.updateWorkflowColumn(
      { columnId: 'ready', patch: { automation: { autoAdvance: false } }, actor: 'test', reason: 'gate orchestrate' },
    );
    let created = service.createOrUpdateCard({
      id: 'ready-gated', title: 'Ready but gated', columnId: 'in-progress', projectId: 'agent-portal', domain: 'backend',
      owner: 'orchestrator', acceptanceCriteria: ['Done when shipped'], actor: 'test',
    });
    sg.commit([{ op: 'set', path: 'workflowCards/ready-gated', value: { ...created.card, columnId: 'backlog', lifecycle: 'idle' } }], 'test:plant-backlog');

    // Moving INTO the ready column fires on-enter orchestration; the gate must skip the auto-start.
    let moved = await service.requestWorkflowTransition({
      cardId: 'ready-gated', fromColumnId: 'backlog', toColumnId: 'ready',
      expectedVersion: service.getCard('ready-gated').version, actor: 'orchestrator', reason: 'ready',
    });

    assert.equal(moved.status, 'accepted');
    assert.equal(moved.card.columnId, 'ready', 'the card stays in ready');
    assert.equal(moved.orchestration.ok, false, 'a gated ready column does not auto-start execution');
    assert.match(moved.orchestration.reason, /autoAdvance is off/);
  });
});
