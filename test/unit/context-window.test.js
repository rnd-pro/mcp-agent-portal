import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { createGroup } from '../../packages/agent-pool-mcp/src/tools/groups.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';
import { prepareOrchestratorTurn } from '../../src/node/orchestration/turn-context.js';
import { resolveRoute } from '../../src/node/resource-policy/resolve-route.js';

const KINDS = ['project', 'MAIN'];

// The stop as earlier versions stored it: its reason is only in the text.
function storedStop(id, name, tokens = 112_854) {
  let message = `The mandatory context of this ${name === 'MAIN' ? 'MAIN' : 'project orchestrator'} turn (about ${tokens} tokens: `
    + 'instructions, task and current checkpoint) exceeds the context budget of 100000 tokens (built-in). '
    + 'Raise the budget in the resource editor or narrow the task. Nothing was started.';
  return {
    cause: 'orchestrator_route_refused',
    detail: `Agent Pool refused the orchestrate route of ${id} (context context_budget_exceeded): ${message}. `
      + 'Waiting or retrying cannot start it. Decide: change the card provider or model, enable the provider, or reject the card.',
  };
}

describe('context window of orchestrator turns', () => {
  let configDir;
  let previousConfigPath;
  let harness;

  function writePolicy(modelRouting) {
    fs.writeFileSync(process.env.PORTAL_CONFIG_PATH, JSON.stringify({ agentPortal: { modelRouting } }));
  }

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-window-'));
    previousConfigPath = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_CONFIG_PATH = path.join(configDir, 'agent-portal.json');
    writePolicy({});
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
    if (previousConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = previousConfigPath;
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  function open(options) {
    harness = createBoardHarness(options);
    harness.service.updateWorkflowBoard({ patch: { mode: 'autonomous' }, actor: 'test', reason: 'test' });
  }

  function readyCard(id, name) {
    if (name !== 'MAIN') return void harness.readyCard(id);
    harness.readyCard(id, { projectId: undefined });
    harness.sg.merge(`workflowCards/${id}/metadata`, { mainRequest: true }, 'test');
  }

  let card = id => harness.service.getCard(id);
  let runs = id => harness.service.getRunsForCard(id);
  let turnModel = () => resolveRoute({ stage: 'orchestrate', role: 'orchestrator' }).model;

  // A finished run reports the window its provider gave the model.
  function learnWindow(tokens, model = turnModel()) {
    let chat = harness.sg.createChat({ name: 'Finished run', adapter: 'pool' }, 'test');
    let router = new TaskRouter({ stateGraph: harness.sg, broadcastMonitor() {} });
    router.persistFinalTaskResult(chat.id, `window-${model}-${tokens}`, 'Done.', Date.now(), {
      response: 'Done.',
      stats: {
        tokens: {
          total: 10,
        },
        contextWindow: {
          provider: 'claude',
          models: [model],
          tokens,
          maxOutputTokens: 64_000,
        },
      },
    });
  }

  function hold(id, block, metadata = {}) {
    let current = card(id);
    harness.sg.set(`workflowCards/${id}`, {
      ...current,
      metadata: {
        ...current.metadata,
        ...metadata,
        orchestratorBlock: {
          at: harness.clock.value,
          ...block,
        },
      },
    }, 'test');
  }

  async function tick() {
    let { service, board } = harness;
    let running = Object.values(harness.sg.get('workflowRuns') ?? {}).filter(run => run.status === 'running');
    let tasks = new Map(running.flatMap(run => run.taskIds.map(id => [id, { id, status: 'running' }])));
    await service.reconcileWorkflowRuntimeTasks({ boardId: board.id }, tasks, { drive: true });
    await service.reconcileWorkflowEscalations({ boardId: board.id });
    await service.drainWorkflowQueue(board.id, {});
  }

  async function ticks(count = 4) {
    for (let pass = 0; pass < count; pass++) await tick();
  }

  function mainTurn(prompt, args = {}) {
    let { orchestration } = harness.service;
    let { chatId } = orchestration.ensureMain();
    let next = {
      prompt,
      route: resolveRoute({ stage: 'orchestrate', role: 'orchestrator' }),
      ...args,
    };
    return {
      args: next,
      ...prepareOrchestratorTurn({ stateGraph: harness.sg, orchestration, args: next, chatId, preserveSession: args.preserveSession }),
    };
  }

  describe('threshold', () => {
    it('is half of the real window of the model that runs the turn', () => {
      open();
      learnWindow(400_000);
      assert.deepEqual(mainTurn('Go on.').turnContext.budget, { tokens: 200_000, source: 'model' });
    });

    it('stays cautious for an unknown window and never pads the turn up to a larger one', () => {
      open();
      assert.deepEqual(mainTurn('Go on.').turnContext.budget, { tokens: 100_000, source: 'built-in' });
    });

    it('keeps a saved number as the threshold, inside the real window', () => {
      open();
      writePolicy({ contextBudget: { tokens: 500_000 } });
      learnWindow(1_000_000);
      assert.deepEqual(mainTurn('Go on.').turnContext.budget, { tokens: 500_000, source: 'global' });
      learnWindow(200_000);
      assert.deepEqual(mainTurn('Go on.').turnContext.budget, { tokens: 180_000, source: 'global' });
    });

    for (let name of KINDS) {
      it(`lets a ${name} turn above the threshold go on`, async () => {
        open();
        writePolicy({ contextBudget: { tokens: 1_000 } });
        learnWindow(200_000);
        readyCard('work', name);
        await harness.service.orchestrateWorkItem({ cardId: 'work', force: true });
        assert.equal(runs('work')[0].projectOrchestrator === 'main', name === 'MAIN');
        assert.equal(harness.pool.calls.length, 1, card('work').metadata.orchestratorBlock?.detail);
        assert.equal(card('work').metadata.orchestratorBlock, undefined);
      });
    }

    it('compacts a long conversation of the project orchestrator at the threshold and goes on', async () => {
      open();
      learnWindow(60_000);
      harness.readyCard('first');
      await harness.service.orchestrateWorkItem({ cardId: 'first', force: true });
      await harness.finish('first', 'Plan: one step.');
      let { chatId } = harness.service.projectOrchestrators()[0];
      harness.sg.updateChatSession(chatId, 'session-1');
      harness.sg.appendChatMessage(chatId, { role: 'agent', text: 'x'.repeat(4 * 31_000) });
      harness.readyCard('second');
      await harness.service.orchestrateWorkItem({ cardId: 'second', force: true });
      let { context } = harness.service.projectOrchestrators()[0].lastTurn;
      assert.equal(context.compacted?.replacedSessionId, 'session-1');
      assert.equal(harness.pool.calls.at(-1).session_id, undefined);
      assert.match(harness.pool.calls.at(-1).prompt, /Orchestration checkpoint/);
    });

    it('leaves a pinned conversation to the provider instead of refusing it', () => {
      open();
      let { chatId } = harness.service.orchestration.ensureMain();
      harness.sg.appendChatMessage(chatId, { role: 'agent', text: 'x'.repeat(4 * 150_000) });
      let { args, refusal, turnContext } = mainTurn('Diagnose.', { session_id: 'session-1', preserveSession: true });
      assert.equal(refusal, null);
      assert.equal(turnContext.compacted, null);
      assert.equal(args.session_id, 'session-1');
    });
  });

  describe('physical limit', () => {
    for (let name of KINDS) {
      it(`refuses a ${name} turn only when its mandatory content cannot fit the window`, async () => {
        open();
        learnWindow(1_000);
        readyCard('big', name);
        await harness.service.orchestrateWorkItem({ cardId: 'big', force: true });
        let { orchestratorBlock: block } = card('big').metadata;
        assert.equal(harness.pool.calls.length, 0);
        assert.equal(block.cause, 'orchestrator_route_refused');
        assert.equal(runs('big')[0].routing.reason, 'context_window_exceeded');
        assert.ok(block.context.mandatoryTokens > 800, JSON.stringify(block));
        assert.equal(block.context.limitTokens, 800);
        assert.match(block.detail, /cannot fit into the context window of .+ \(1000 tokens, 200 of them kept for the answer\)/);
        assert.doesNotMatch(block.detail, /raise|budget|setting|editor/i);
      });
    }

    it('measures a resource group by its largest window, and not at all while one is unknown', async () => {
      open();
      createGroup(harness.dir, {
        name: 'window-group',
        roles: {
          orchestrate: {
            profiles: [
              { provider: 'claude', model: 'claude-sonnet-5-5' },
              { provider: 'claude', model: 'claude-haiku-5-5' },
            ],
          },
        },
      });
      learnWindow(1_000, 'claude-haiku-5-5');
      harness.readyCard('unknown', { resourceGroup: 'window-group' });
      await harness.service.orchestrateWorkItem({ cardId: 'unknown', force: true });
      assert.equal(harness.pool.calls.length, 1, card('unknown').metadata.orchestratorBlock?.detail);
      learnWindow(2_000, 'claude-sonnet-5-5');
      harness.readyCard('known', { projectId: 'other', resourceGroup: 'window-group' });
      await harness.service.orchestrateWorkItem({ cardId: 'known', force: true });
      assert.equal(harness.pool.calls.length, 1);
      assert.equal(card('known').metadata.orchestratorBlock.context.limitTokens, 1_600);
    });

    it('lets the provider decide when the window is unknown', () => {
      open();
      let { refusal } = mainTurn('x'.repeat(4 * 300_000));
      assert.equal(refusal, null);
    });

    it('keeps the conversation when a new one could not hold the checkpoint either', () => {
      open();
      let { chatId } = harness.service.orchestration.ensureMain();
      harness.sg.updateChatSession(chatId, 'session-1');
      learnWindow(1_000);
      let { refusal, args } = mainTurn('Go on.', { session_id: 'session-1' });
      assert.equal(refusal.reason, 'context_window_exceeded');
      assert.equal(args.session_id, 'session-1');
      assert.equal(harness.sg.readWorkingChat(chatId).sessionId, 'session-1');
    });
  });

  describe('cards an earlier refusal stopped', () => {
    for (let [name, mode] of KINDS.flatMap(kind => ['autonomous', 'armed'].map(item => [kind, item]))) {
      it(`continues a ${name} card by itself once its turn fits, board ${mode}`, async () => {
        open();
        harness.service.updateWorkflowBoard({ patch: { mode }, actor: 'test', reason: 'test' });
        readyCard('held', name);
        hold('held', storedStop('held', name));
        let cards = Object.keys(harness.sg.get('workflowCards')).length;
        await ticks();
        assert.equal(card('held').metadata.orchestratorBlock, undefined);
        assert.equal(runs('held').length, 1);
        assert.equal(runs('held')[0].status, 'running');
        assert.equal(harness.pool.calls.length, 1);
        assert.equal(Object.keys(harness.sg.get('workflowCards')).length, cards, 'no new card');
        assert.equal(card('held').metadata.humanAnswer, undefined, 'no reply');
        assert.doesNotMatch(harness.pool.calls[0].prompt, /Raise the budget/);
      });
    }

    it('withdraws the question the stop raised and nothing else', async () => {
      open();
      readyCard('asked', 'MAIN');
      readyCard('own', 'MAIN');
      learnWindow(1_000);
      hold('asked', storedStop('asked', 'MAIN'));
      hold('own', storedStop('own', 'MAIN'), {
        escalation: { kind: 'needs_human', detail: 'Which domain?', firstAt: 1, lastAt: 1, active: true, attemptCount: 0 },
      });
      harness.clock.value += 10 * 24 * 60 * 60 * 1000;
      await ticks(2);
      assert.equal(card('asked').metadata.escalation?.kind, 'needs_human');
      learnWindow(200_000);
      await ticks();
      assert.equal(card('asked').metadata.escalation, undefined);
      assert.equal(runs('asked').length, 1);
      assert.equal(card('own').metadata.escalation.detail, 'Which domain?');
      assert.equal(runs('own').length, 0);
    });

    it('continues after a model change and after an app start', async () => {
      open();
      learnWindow(1_000);
      learnWindow(1_000_000, 'claude-opus-5-5');
      for (let id of ['changed', 'restarted']) {
        harness.readyCard(id, { projectId: id });
        hold(id, storedStop(id, 'project'));
      }
      await ticks();
      assert.equal(harness.pool.calls.length, 0);
      harness.sg.merge('workflowCards/changed', { provider: 'claude', model: 'claude-opus-5-5' }, 'test');
      writePolicy({ allowPremium: true, maxTier: 'premium' });
      await ticks();
      assert.equal(runs('changed').length, 1, JSON.stringify(card('changed').metadata));
      assert.equal(runs('restarted').length, 0);
      learnWindow(1_000_000);
      let { dir } = harness;
      await harness.close();
      open({ dir, load: true });
      assert.equal(mainTurn('Go on.').turnContext.budget.tokens, 500_000, 'the reported window is kept');
      await ticks();
      assert.equal(runs('restarted').length, 1);
    });

    it('leaves a pause, a blocker and every other stop as they are', async () => {
      open();
      let stops = {
        undecided: { cause: 'undecided', detail: 'No stage decision.' },
        returns: { cause: 'return_cap', detail: 'Too many returns (context context_budget_exceeded).' },
        guard: { cause: 'orchestrator_route_refused', detail: 'The orchestrate run of guard did not start (routing tier_guard): No approval.' },
        paused: storedStop('paused', 'project'),
        blocked: storedStop('blocked', 'project'),
      };
      for (let [id, stop] of Object.entries(stops)) {
        harness.readyCard(id);
        hold(id, stop);
      }
      harness.sg.merge('workflowCards/paused', { recoveryFlags: ['blocked'] }, 'test');
      harness.sg.merge('workflowCards/blocked', { blockers: ['The owner supplies the key.'] }, 'test');
      await ticks();
      for (let [id, stop] of Object.entries(stops)) {
        assert.equal(card(id).metadata.orchestratorBlock?.detail, stop.detail, id);
        assert.equal(runs(id).length, 0, id);
      }
    });

    it('keeps the return count', async () => {
      open();
      harness.readyCard('counted');
      hold('counted', storedStop('counted', 'project'), { orchestratorReturns: { count: 2, cause: 'audit', at: 1 } });
      await ticks();
      assert.equal(runs('counted').length, 1);
      assert.equal(card('counted').metadata.orchestratorReturns.count, 2);
    });

    it('continues a card that MAIN read and left without a decision', async () => {
      open();
      learnWindow(1_000);
      let { detail } = storedStop('old', 'project');
      let stops = {
        old: { reason: detail },
        current: {
          reason: 'The orchestrate run did not start.',
          context: { mandatoryTokens: 5_000, limitTokens: 800 },
        },
        other: { reason: 'The project turn ended without a decision.' },
      };
      for (let [id, stop] of Object.entries(stops)) {
        harness.readyCard(id, { projectId: id });
        hold(id, {
          cause: 'undecided',
          code: 'missing_decision',
          actor: 'MAIN',
          detail: `${stop.reason} MAIN: No stage decision or actionable wait.`,
        }, { mainStop: { at: 1, due: false, atLimit: false, ...stop } });
      }
      await ticks();
      assert.equal(harness.pool.calls.length, 0, 'still too large');
      for (let id of ['old', 'current']) assert.equal(card(id).metadata.escalation?.kind, 'needs_human');
      learnWindow(200_000);
      await ticks();
      for (let id of ['old', 'current']) {
        assert.equal(card(id).metadata.orchestratorBlock, undefined, id);
        assert.equal(card(id).metadata.escalation, undefined, id);
        assert.equal(runs(id).length, 1, id);
        assert.notEqual(runs(id)[0].projectOrchestrator, 'main');
        assert.equal(card(id).columnId, 'ready', id);
      }
      assert.equal(card('other').metadata.orchestratorBlock.cause, 'undecided');
      assert.equal(runs('other').length, 0);
    });

    it('keeps a decision and another question that followed the turn of MAIN', async () => {
      open();
      let mainStop = { at: 1, due: false, atLimit: false, reason: storedStop('asked', 'project').detail };
      harness.readyCard('asked');
      let question = { kind: 'needs_human', detail: 'Which domain?', firstAt: 1, lastAt: 1, active: true, attemptCount: 0 };
      harness.sg.merge('workflowCards/asked/metadata', { mainStop, escalation: question }, 'test');
      harness.readyCard('stopped');
      hold('stopped', { cause: 'stopped_by_person', actor: 'Owner', detail: 'The owner stopped this card.' }, { mainStop });
      await ticks();
      assert.equal(card('asked').metadata.escalation.detail, 'Which domain?');
      assert.equal(card('stopped').metadata.orchestratorBlock.cause, 'stopped_by_person');
      assert.equal(harness.pool.calls.length, 0);
    });

    it('waits while no route can run, and keeps the size of the turn', async () => {
      open();
      learnWindow(1_000);
      harness.readyCard('routeless');
      await harness.service.orchestrateWorkItem({ cardId: 'routeless', force: true });
      let { context } = card('routeless').metadata.orchestratorBlock;
      let withProviders = (providers, modelRouting = {}) => fs.writeFileSync(process.env.PORTAL_CONFIG_PATH, JSON.stringify({ agentPortal: { providers, modelRouting } }));
      withProviders({ enabled: [] });
      await ticks();
      withProviders({ enabled: ['codex'], default: 'codex' });
      harness.sg.merge('workflowCards/routeless', { provider: 'claude' }, 'test');
      await ticks();
      assert.deepEqual(card('routeless').metadata.orchestratorBlock.context, context);
      assert.equal(runs('routeless').length, 1);
      writePolicy({});
      learnWindow(200_000);
      await ticks();
      assert.equal(runs('routeless').length, 2);
      assert.equal(runs('routeless')[1].status, 'running');
    });

    it('keeps the limit of the route the refused start named', async () => {
      open();
      learnWindow(1_000, 'claude-haiku-5-5');
      learnWindow(200_000);
      harness.readyCard('named');
      await harness.service.orchestrateWorkItem({ cardId: 'named', force: true, provider: 'claude', model: 'claude-haiku-5-5' });
      assert.equal(card('named').metadata.orchestratorBlock.context.limitTokens, 800);
      await ticks();
      assert.equal(runs('named').length, 2);
      assert.equal(runs('named')[1].status, 'running');
    });

    it('measures the model the next turn gets after a change of the default provider', async () => {
      open();
      harness.readyCard('first');
      await harness.service.orchestrateWorkItem({ cardId: 'first', force: true });
      await harness.finish('first', 'Plan.\nWORKFLOW_RESULT: completed');
      let { chatId } = harness.service.projectOrchestrators()[0];
      harness.sg.updateChat(chatId, { provider: 'claude', model: 'claude-haiku-5-5' });
      harness.sg.updateChatTask(chatId, null);
      learnWindow(1_000, 'claude-haiku-5-5');
      harness.readyCard('moved');
      await harness.service.orchestrateWorkItem({ cardId: 'moved', force: true });
      assert.ok(card('moved').metadata.orchestratorBlock?.context);
      fs.writeFileSync(process.env.PORTAL_CONFIG_PATH, JSON.stringify({
        agentPortal: {
          providers: {
            enabled: ['codex', 'claude'],
            default: 'codex',
          },
        },
      }));
      await ticks();
      assert.equal(card('moved').metadata.orchestratorBlock, undefined);
      assert.equal(runs('moved').at(-1).status, 'running');
      assert.equal(runs('moved').at(-1).routing.provider, 'codex');
    });

    describe('recovery turns', () => {
      async function failedTurn(id) {
        harness.readyCard(id);
        await harness.service.orchestrateWorkItem({ cardId: id, force: true });
        await harness.finish(id, 'The provider failed.', 'error');
        assert.equal(card(id).metadata.runRecovery?.phase, 'diagnose');
      }

      it('continues the same diagnosis when it fits', async () => {
        open();
        await failedTurn('broken');
        let { runRecovery } = card('broken').metadata;
        learnWindow(1_000);
        await ticks(2);
        let { orchestratorBlock: block } = card('broken').metadata;
        assert.equal(block.cause, 'run_recovery');
        assert.equal(block.context.limitTokens, 800);
        assert.equal(runs('broken').length, 2);
        await ticks(2);
        assert.equal(runs('broken').length, 2, 'not released and refused again');
        learnWindow(200_000);
        await ticks();
        assert.equal(card('broken').metadata.orchestratorBlock, undefined);
        assert.equal(card('broken').metadata.escalation, undefined);
        assert.deepEqual(card('broken').metadata.runRecovery, runRecovery);
        assert.equal(runs('broken').length, 3);
        assert.equal(runs('broken')[2].status, 'running');
        assert.equal(runs('broken')[2].recoveryFor, runRecovery.runId);
      });

      it('gives MAIN a deciding turn when its failed turn cannot be continued', async () => {
        open();
        let session = '00000000-0000-4000-8000-000000000001';
        let credits = { providerLimit: { kind: 'credits' } };
        let cases = {
          purged: {},
          moved: { task: { sessionId: '00000000-0000-4000-8000-000000000002' } },
          same: { task: { sessionId: session }, stays: true },
          unknown: { run: { deliveryUnknown: true }, stays: true },
          stopped: { run: { stopped: true }, stays: true },
          credits: { task: { sessionId: '00000000-0000-4000-8000-000000000002', provider: 'claude', ...credits }, stays: true },
          alive: { run: { workerProcesses: [{ pid: process.pid, startedAt: null, name: 'node', state: 'alive' }] }, stays: true },
        };
        let { chatId } = harness.service.orchestration.ensureMain();
        for (let [id, { run = {}, task }] of Object.entries(cases)) {
          readyCard(id, 'MAIN');
          harness.sg.updateChatTask(chatId, null);
          await harness.service.orchestrateWorkItem({ cardId: id, force: true });
          let [failed] = runs(id);
          harness.sg.del(`tasks/${failed.taskIds[0]}`, 'test');
          if (task) {
            harness.sg.set(`tasks/${failed.taskIds[0]}`, {
              id: failed.taskIds[0],
              status: 'error',
              completedAt: harness.clock.value,
              ...task,
            }, 'test');
          }
          harness.sg.merge(`workflowRuns/${failed.id}`, {
            status: 'failed',
            error: 'The provider failed.',
            completedAt: harness.clock.value,
            ...run,
          }, 'test');
          harness.sg.merge(`workflowCards/${id}`, { lifecycle: 'idle' }, 'test');
          hold(id, {
            cause: 'run_recovery',
            code: 'run_recovery',
            sourceRunId: failed.id,
            actor: 'Portal operator',
            detail: 'MAIN failed on run-refused: Retrying the original session exceeds the context budget. No conversation was replaced. '
              + 'Inspect its context and repair access before replying on this card.',
          });
        }
        harness.sg.updateChatTask(chatId, null);
        harness.sg.updateChatSession(chatId, session);
        let calls = harness.pool.calls.length;
        await ticks();
        for (let [id, { stays }] of Object.entries(cases)) {
          assert.equal(card(id).metadata.orchestratorBlock?.cause, stays ? 'run_recovery' : undefined, id);
          assert.equal(card(id).metadata.runRecovery, undefined, id);
          if (stays) assert.equal(runs(id).length, 1, id);
        }
        assert.equal(harness.pool.calls.length, calls + 1, 'MAIN runs one turn at a time');
        assert.match(harness.pool.calls.at(-1).prompt, /cannot be continued.+"error":"The provider failed\."/s);
      });

      it('continues what an earlier version stopped at the saved budget, and no other failure', async () => {
        open();
        let texts = {
          size: storedStop('size', 'MAIN').detail.replace(/^.*?: /, '').replace(/\. Waiting.*$/, ''),
          pinned: 'Retrying the original session exceeds the context budget. No conversation was replaced.',
          other: 'The provider lost the conversation.',
        };
        for (let [id, text] of Object.entries(texts)) {
          harness.readyCard(id, { projectId: id });
          await harness.service.orchestrateWorkItem({ cardId: id, force: true });
          let [failed] = runs(id);
          harness.sg.merge(`workflowRuns/${failed.id}`, { status: 'failed', error: 'The provider failed.', completedAt: harness.clock.value }, 'test');
          harness.sg.merge(`workflowCards/${id}`, { lifecycle: 'idle' }, 'test');
          hold(id, {
            cause: 'run_recovery',
            code: 'run_recovery',
            sourceRunId: failed.id,
            actor: 'MAIN',
            detail: `Recovery of ${failed.id} failed on run-refused: ${text} Repair the cause and supply new evidence before resuming.`,
          });
        }
        learnWindow(1_000);
        await ticks(1);
        assert.equal(card('size').metadata.escalation?.kind, 'needs_human');
        assert.notEqual(card('size').columnId, 'ready');
        learnWindow(200_000);
        await ticks();
        for (let id of ['size', 'pinned']) {
          assert.equal(card(id).columnId, 'ready', id);
          assert.equal(card(id).metadata.orchestratorBlock, undefined, id);
          assert.equal(card(id).metadata.escalation, undefined, id);
          assert.equal(card(id).metadata.runRecovery?.runId, runs(id)[0].id, id);
          assert.equal(card(id).metadata.runRecovery.phase, 'diagnose', id);
        }
        assert.equal(card('other').metadata.orchestratorBlock.cause, 'run_recovery');
        assert.equal(runs('other').length, 1);
      });
    });

    it('gives MAIN its decision back when only the turn of MAIN was refused', async () => {
      open();
      harness.readyCard('ordered');
      let reason = 'The project turn ended without a decision.';
      hold('ordered', {
        cause: 'orchestrator_route_refused',
        detail: `${reason} MAIN could not decide on it: ${storedStop('ordered', 'MAIN').detail}`,
      }, { mainStop: { at: 1, due: false, reason, atLimit: false } });
      await ticks();
      assert.equal(runs('ordered')[0]?.projectOrchestrator, 'main');
      assert.match(harness.pool.calls[0].prompt, /ended without a decision/);
    });
  });

  it('does not release and refuse a card that still cannot fit', async () => {
    open();
    learnWindow(1_000);
    harness.readyCard('stuck', { projectId: 'other' });
    hold('stuck', storedStop('stuck', 'project'));
    await ticks();
    assert.equal(runs('stuck').length, 0, 'the stored size does not fit');

    harness.readyCard('fresh');
    await ticks();
    assert.equal(runs('fresh').length, 1);
    writePolicy({ contextBudget: { tokens: 900_000 } });
    await ticks();
    assert.equal(runs('fresh').length, 1, 'a threshold does not change what fits');
    learnWindow(1_100);
    await ticks();
    assert.equal(runs('fresh').length, 1);
    learnWindow(200_000);
    await ticks();
    assert.equal(runs('fresh').length, 2);
    assert.equal(runs('fresh')[1].status, 'running');
  });
});
