import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { coalesceReturnEvents } from '../../src/iso/workflow-board.js';
import { requestWake, takeWakes } from '../../packages/agent-pool-mcp/src/runner/run-wakes.js';
import { persistTaskResult } from '../../packages/agent-pool-mcp/src/runner/result-store.js';
import { processHistory } from '../../src/node/orchestration/process-history.js';
import { processFrame } from '../../web/services/graph-time-window.js';
import { buildHistoryGraph } from '../../web/services/agent-process-graph.js';
import { nodeDetailLines } from '../../web/services/graph-node-details.js';

// Wakes of the re-engagement driver: a paused card holds its wake until it is resumed, and the escalation the
// orchestrator is woken with carries its options as well as its detail.
describe('workflow wakes and waits', () => {
  async function executing(harness, cardId) {
    harness.readyCard(cardId);
    await harness.service.orchestrateWorkItem({ cardId, force: true });
    await harness.finish(cardId, 'Plan: do the work.\nNEXT_STAGE: execute');
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    return harness.runOf(cardId);
  }

  function seedCard(harness, cardId, change) {
    let base = harness.sg.get(`workflowCards/${cardId}`);
    let value = change(base);
    harness.sg.commit(
      [{ op: 'set', path: `workflowCards/${cardId}`, value }],
      'test:wake-wait',
      { durable: true },
    );
  }

  function withHardInterrupt(eventId) {
    return card => ({ ...card, metadata: { ...card.metadata, returns: [hardInterrupt(eventId)] } });
  }

  function reconcile(harness) {
    return harness.service.reconcileWorkflowEscalations(
      { boardId: harness.board.id },
      { proxyManager: harness.pool.proxy },
    );
  }

  function hardInterrupt(eventId) {
    return {
      schema: 'workflow-return/v1',
      eventId,
      kind: 'needs_decision',
      terminal: false,
      actionable: true,
      hardInterrupt: true,
      routed: false,
      needsResponse: true,
      correlationId: 'child-1',
      escalationKind: 'needs_decision',
      seq: null,
      detail: 'A blocked child asks which lane to use.',
      payload: null,
      supersedes: null,
      runId: 'run-child-1',
      taskId: 'task-child-1',
      raisedBy: 'escalation-channel',
      raisedAt: 900,
    };
  }

  it('a paused card keeps its wake unconsumed and starts no run until it is resumed', async () => {
    let harness = createBoardHarness();
    try {
      await executing(harness, 'pw1');
      await harness.service.controlWorkItem({ cardId: 'pw1', action: 'pause', reason: 'Owner pause.' });
      seedCard(harness, 'pw1', withHardInterrupt('ret-pw1'));
      let callsBefore = harness.pool.calls.length;

      await reconcile(harness);

      assert.equal(harness.pool.calls.length, callsBefore, 'no delegation starts for a paused card');
      let held = harness.service.getCard('pw1').metadata.returns[0];
      assert.equal(held.consumedAt, undefined, 'the wake is not consumed while paused');

      await harness.service.resumeWorkItem({ cardId: 'pw1', reason: 'Resumed by the owner.' });
      await reconcile(harness);
      let resumed = harness.service.getCard('pw1').metadata.returns[0];
      assert.equal(resumed.consumedAt, undefined, 'a resumed running run holds the wake until it ends');
    } finally {
      await harness.close();
      harness.remove();
    }
  });

  it('an idle card with the same hard-interrupt wake still starts its run', async () => {
    let harness = createBoardHarness();
    try {
      harness.readyCard('pw2');
      seedCard(harness, 'pw2', withHardInterrupt('ret-pw2'));
      let callsBefore = harness.pool.calls.length;

      await reconcile(harness);

      let delivered = harness.service.getCard('pw2').metadata.returns[0];
      assert.ok(harness.pool.calls.length > callsBefore, 'the wake of an idle card reaches the orchestrator');
      assert.ok(delivered.consumedAt, 'the delivered wake is consumed');
    } finally {
      await harness.close();
      harness.remove();
    }
  });

  function answerWakes(harness, answer) {
    let wakes = [];
    let delegate = harness.pool.proxy.requestFromChild;
    harness.pool.proxy.requestFromChild = async (server, method, payload, timeout) => {
      if (payload?.name !== 'wake_task') return delegate(server, method, payload, timeout);
      wakes.push(payload.arguments);
      return { content: [{ type: 'text', text: JSON.stringify({ taskId: payload.arguments.task_id, ...answer }) }] };
    };
    return wakes;
  }

  it('a live wake reaches the running task and is consumed only once the task reports it delivered', async () => {
    let harness = createBoardHarness();
    try {
      harness.readyCard('lw1');
      await harness.service.orchestrateWorkItem({ cardId: 'lw1', force: true });
      seedCard(harness, 'lw1', withHardInterrupt('ret-lw1'));
      let callsBefore = harness.pool.calls.length;
      let wakes = answerWakes(harness, { ok: true, requested: true, delivered: false });

      await reconcile(harness);

      assert.equal(harness.pool.calls.length, callsBefore, 'a running card starts no second run for the wake');
      assert.equal(wakes.length, 1, 'the wake is sent to the running task');
      assert.ok(wakes[0].wake_id.length > 0);
      assert.match(wakes[0].message, /A blocked child asks for a decision/);
      assert.equal(harness.service.getCard('lw1').metadata.returns[0].consumedAt, undefined, 'undelivered wakes stay queued');
      let historyOfCard = () => processHistory(harness.sg, { cardId: 'lw1' });
      assert.equal(historyOfCard().runs[0].events.some(event => event.type === 'live_wake'), false);

      wakes.length = 0;
      answerWakes(harness, { ok: true, requested: true, delivered: true });
      await reconcile(harness);
      assert.ok(harness.service.getCard('lw1').metadata.returns[0].consumedAt, 'a delivered wake is consumed');
      await reconcile(harness);
      let history = historyOfCard();
      assert.equal(history.runs.length, 1);
      let deliveries = history.runs[0].events.filter(event => event.type === 'live_wake');
      assert.deepEqual(deliveries.map(event => event.name), ['ret-lw1']);
      assert.doesNotMatch(JSON.stringify(deliveries), /which lane to use/);
      let details = at => {
        let frame = processFrame(history, { at });
        let model = buildHistoryGraph(history, frame, { level: 'task', live: false });
        return nodeDetailLines(model.nodes.find(node => node.id === history.runs[0].id));
      };
      assert.ok(details(deliveries[0].ts).includes('Delivered during run: ret-lw1'));
      assert.doesNotMatch(details(deliveries[0].ts - 1).join(' '), /ret-lw1/);
    } finally {
      await harness.close();
      harness.remove();
    }
  });

  it('delivers overlapping returns once each through the pool and ignores a mismatched receipt', async () => {
    let harness = createBoardHarness();
    try {
      let id = 'request-' + 'x'.repeat(55);
      harness.readyCard(id);
      await harness.service.orchestrateWorkItem({ cardId: id, force: true });
      let events = Array.from({ length: 6 }, (_, index) => ({
        ...hardInterrupt('routed-' + 'x'.repeat(40) + index),
        detail: 'Question number ' + index,
      }));
      let queue = items => seedCard(harness, id, card => ({ ...card, metadata: { ...card.metadata, returns: items } }));
      queue(events.slice(0, 1));
      answerWakes(harness, { ok: true, requested: true, delivered: true, taskId: 'other-task' });
      await reconcile(harness);
      let returns = () => harness.service.getCard(id).metadata.returns;
      assert.equal(returns()[0].consumedAt, undefined);
      let control = path.join(harness.dir, '00000000-0000-4000-8000-000000000001.json');
      harness.pool.proxy.requestFromChild = async (_server, _method, payload) => {
        assert.equal(payload.name, 'wake_task');
        let { task_id: taskId, wake_id: wakeId, message } = payload.arguments;
        let receipt = requestWake(control, { wakeId, message });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, requested: true, taskId, ...receipt }) }] };
      };
      await reconcile(harness);
      queue(events);
      await reconcile(harness);
      let messages = takeWakes(control).join('\n');
      assert.deepEqual(messages.match(/Question number \d/g)?.sort(), events.map(event => event.detail));
      assert.ok(returns().every(item => !item.consumedAt));
      await reconcile(harness);
      await reconcile(harness);
      assert.deepEqual(takeWakes(control), []);
      assert.equal(returns().filter(item => item.deliveredToRunId === harness.runOf(id).id).length, 6);
      assert.equal(harness.service.getRunsForCard(id).length, 1);
    } finally {
      await harness.close();
      harness.remove();
    }
  });

  const STOPPED = {
    exitCode: null,
    signal: 'SIGTERM',
    stopped: {
      reason: 'inactivity',
    },
  };

  for (let [name, end] of [
    ['successful task', { exitCode: 0 }],
    ['task that a run limit stopped after its answer', { ...STOPPED, answeredBeforeStop: true }],
  ]) {
    it(`recovers a reply taken before the final poll from its own ${name} after restart`, async () => {
      let harness = createBoardHarness();
      let id = 'receipt-parent';
      try {
        harness.readyCard(id);
        await harness.service.orchestrateWorkItem({ cardId: id, force: true });
        let run = harness.runOf(id);
        let reply = harness.service.replyToCard({ cardId: id, body: 'Choose the existing lane.' });
        assert.equal(reply.ok, true);
        let wakes = answerWakes(harness, { ok: true, requested: true, delivered: false });
        await reconcile(harness);
        assert.equal(wakes.length, 1);
        let deliveredAt = harness.clock.value++;
        let receipt = { wakeId: wakes[0].wake_id, deliveredAt };
        let stored = {
          taskId: wakes[0].task_id, admissionId: run.admissionId, status: 'done',
          completedAt: harness.clock.value++, result: { ...end, wakeReceipts: [receipt] },
        };
        let { dir } = harness;
        let ledgerDir = path.join(dir, 'agent-pool-ledger');
        await harness.close();
        persistTaskResult(stored, { dir: ledgerDir });
        harness = createBoardHarness({ dir, load: true, ledgerDir });
        await harness.finish(id, 'Use the existing lane.\nNEXT_STAGE: execute');
        let received = () => harness.service.getCard(id).metadata.returns.find(item => item.eventId === reply.returnEventId);
        assert.equal(received().consumedAt, deliveredAt);
        assert.equal(received().readBy, run.id);
        assert.equal(received().deliveredToRunId, run.id);
        await harness.close();
        harness = createBoardHarness({ dir, load: true, ledgerDir });
        await reconcile(harness);
        await reconcile(harness);
        assert.equal(received().consumedAt, deliveredAt);
        assert.equal(harness.service.getRunsForCard(id).length, 1);
        assert.equal(harness.pool.calls.length, 0);
      } finally {
        await harness.close();
        harness.remove();
      }
    });
  }

  it('leaves an unconfirmed wake pending on a failed, ambiguous, stale or unrelated receipt', async () => {
    for (let variant of ['failure', 'wrong-task', 'wrong-key', 'stale', 'duplicate', 'timeout', 'stopped']) {
      let harness = createBoardHarness();
      let id = 'pending-' + variant;
      try {
        harness.readyCard(id);
        await harness.service.orchestrateWorkItem({ cardId: id, force: true });
        let run = harness.runOf(id);
        seedCard(harness, id, withHardInterrupt('waiting-event'));
        let wakes = answerWakes(harness, { ok: true, requested: true, delivered: false });
        await reconcile(harness);
        let receipt = {
          wakeId: variant === 'wrong-key' ? 'wake-' + '0'.repeat(64) : wakes[0].wake_id,
          deliveredAt: variant === 'stale' ? run.startedAt - 1 : harness.clock.value++,
        };
        let { dir } = harness;
        let ledgerDir = path.join(dir, 'agent-pool-ledger');
        await harness.close();
        persistTaskResult({
          taskId: variant === 'wrong-task' ? 'other' : run.taskIds[0],
          admissionId: run.admissionId, status: variant === 'failure' ? 'error' : 'done',
          completedAt: harness.clock.value++, result: {
            exitCode: 0, softTimeout: variant === 'timeout',
            ...(variant === 'stopped' ? STOPPED : {}),
            wakeReceipts: variant === 'duplicate' ? [receipt, receipt] : [receipt],
          },
        }, { dir: ledgerDir });
        harness = createBoardHarness({ dir, load: true, ledgerDir });
        await harness.finish(id, 'Review findings.\nNEXT_STAGE: execute');
        let pending = harness.service.getCard(id).metadata.returns.find(item => item.eventId === 'waiting-event');
        assert.equal(pending.consumedAt, undefined, variant);
      } finally {
        await harness.close();
        harness.remove();
      }
    }
  });

  it('keeps a delayed batch on its own admission across restart and a shared queue drain', async () => {
    let harness = createBoardHarness();
    try {
      let id = 'delayed-parent';
      let card = harness.readyCard(id, { projectId: 'first' });
      let queued = harness.service.enqueueWorkItem(harness.board, card, { notBefore: 50_000 });
      assert.ok(queued.ok);
      for (let batch of [0, 6]) {
        let indices = batch ? [1, 2, 3, 4, 5, 6, 7] : [1, 2, 3, 4, 5, 6];
        let events = indices.map(index => ({
          ...hardInterrupt('from-child-' + (index + batch)),
          detail: 'Private finding ' + (index + batch),
          payload: { fromCardId: 'source-' + (index + batch) },
          routed: true,
        }));
        seedCard(harness, id, prior => ({
          ...prior, metadata: {
            ...prior.metadata,
            returns: events.reduce((list, event) => coalesceReturnEvents(list, event), prior.metadata.returns ?? []),
          },
        }));
        await reconcile(harness);
        assert.equal(harness.pool.calls.length, 0);
      }
      let entry = harness.sg.get('workflowQueueEntries/' + queued.entry.admissionId);
      assert.equal(entry.launch.eventIds.length, 13);
      assert.doesNotMatch(JSON.stringify(entry), /Private finding/);
      await harness.close();
      harness = createBoardHarness({ dir: harness.dir, load: true });
      harness.clock.value = 51_000;
      let peer = harness.readyCard('second-parent', { projectId: 'second' });
      seedCard(harness, peer.id, withHardInterrupt('other-child'));
      await reconcile(harness);
      let calls = harness.pool.calls;
      assert.equal(calls.length, 2);
      let first = calls.find(call => call.admission_id === queued.entry.admissionId).prompt;
      let second = calls.find(call => call.admission_id === harness.runOf(peer.id).admissionId).prompt;
      assert.equal(harness.runOf(id).admissionId, queued.entry.admissionId);
      assert.equal(harness.runOf(id).launch.eventIds.length, 13);
      assert.match(first, /Queued returns \(13\)/);
      for (let index = 1; index <= 13; index++) {
        assert.equal(first.split('Private finding ' + index + ' —').length, 2);
        assert.ok(first.includes('fromCardId=source-' + index));
      }
      assert.doesNotMatch(first, /A blocked child asks which lane|Trigger reason: Return re-engagement/);
      assert.doesNotMatch(second, /Private finding|fromCardId=source-/);
      assert.equal(second.split('A blocked child asks which lane').length, 2);
      assert.equal(coalesceReturnEvents(harness.service.getCard(id).metadata.returns, null).length, 12);
      await reconcile(harness);
      assert.equal(calls.length, 2);
    } finally {
      await harness.close();
      harness.remove();
    }
  });

  it('a direct drain delivers the earlier question once and leaves a concurrent question pending', async () => {
    let harness = createBoardHarness();
    try {
      let id = 'queued-turn';
      let card = harness.readyCard(id);
      harness.service.enqueueWorkItem(harness.board, card);
      let addQuestion = eventId => seedCard(harness, id, prior => ({
        ...prior,
        metadata: {
          ...prior.metadata,
          returns: coalesceReturnEvents(prior.metadata.returns, { ...hardInterrupt(eventId), detail: eventId, routed: true }),
        },
      }));
      addQuestion('first-question');
      let delegate = harness.pool.proxy.requestFromChild;
      harness.pool.proxy.requestFromChild = async (...args) => {
        if (args[2]?.name === 'delegate_task') addQuestion('next-question');
        return delegate(...args);
      };
      await harness.service.drainWorkflowQueue(harness.board.id);
      assert.equal(harness.pool.calls.length, 1);
      let prompt = harness.pool.calls[0].prompt;
      assert.equal(prompt.split('first-question').length, 2);
      assert.doesNotMatch(prompt, /next-question/);
      let wakes = answerWakes(harness, { ok: true, requested: false, delivered: false });
      await reconcile(harness);
      assert.equal(wakes.length, 1);
      assert.match(wakes[0].message, /next-question/);
      assert.doesNotMatch(wakes[0].message, /first-question/);
      assert.equal(harness.pool.calls.length, 1);
    } finally {
      await harness.close();
      harness.remove();
    }
  });

  it('retains a reply that arrives during completion and processes the result on the next pass', async () => {
    let harness = createBoardHarness();
    try {
      let id = 'late-reply';
      let run = await executing(harness, id);
      let completing = harness.finish(id, 'The worker finished.');
      let reply = harness.service.replyToCard({ cardId: id, body: 'Check the new acceptance point.' });
      assert.equal(reply.ok, true);
      await completing;
      let replies = () => harness.service.getCard(id).metadata.returns.filter(item => item.eventId === reply.returnEventId);
      assert.equal(replies().length, 1);
      assert.equal(harness.runOf(id).status, run.status);
      await harness.finish(id, 'The worker finished.');
      assert.equal(harness.runOf(id).status, 'completed');
      assert.equal(replies().length, 1);
      await reconcile(harness);
      await reconcile(harness);
      assert.equal(harness.pool.calls.filter(call => call.prompt.includes('Check the new acceptance point.')).length, 1);
    } finally {
      await harness.close();
      harness.remove();
    }
  });

  it('a paused card receives no live wake', async () => {
    let harness = createBoardHarness();
    try {
      await executing(harness, 'lw2');
      await harness.service.orchestrateWorkItem({ cardId: 'lw2', force: true });
      await harness.service.controlWorkItem({ cardId: 'lw2', action: 'pause', reason: 'Owner pause.' });
      seedCard(harness, 'lw2', withHardInterrupt('ret-lw2'));
      let wakes = answerWakes(harness, { ok: true, requested: true, delivered: true });

      await reconcile(harness);

      assert.equal(wakes.length, 0, 'no wake reaches a paused card');
      assert.equal(harness.service.getCard('lw2').metadata.returns[0].consumedAt, undefined);
    } finally {
      await harness.close();
      harness.remove();
    }
  });

  it('the escalation the orchestrator is woken with carries its options', async () => {
    let harness = createBoardHarness();
    try {
      harness.readyCard('ew1');
      seedCard(harness, 'ew1', card => ({
        ...card,
        metadata: {
          ...card.metadata,
          escalation: {
            kind: 'needs_decision',
            detail: 'Which lane owns the change?',
            lastEscalation: {
              kind: 'needs_decision',
              detail: 'Which lane owns the change?',
              suggestedResolution: 'Pick one lane.',
              options: [{ label: 'Option Alpha' }, { label: 'Option Beta' }],
              at: 900,
            },
            attemptCount: 0,
            nextAttemptAt: null,
            raisedAt: 900,
          },
        },
      }));
      await reconcile(harness);
      harness.clock.value += 10_000_000;

      await harness.service.drainWorkflowQueue(harness.board.id, {});

      let prompt = harness.pool.calls.at(-1)?.prompt ?? '';
      assert.match(prompt, /Escalation re-engagement/);
      assert.match(prompt, /Which lane owns the change\?/);
      assert.match(prompt, /- Options: Option Alpha \| Option Beta/);
    } finally {
      await harness.close();
      harness.remove();
    }
  });
});
