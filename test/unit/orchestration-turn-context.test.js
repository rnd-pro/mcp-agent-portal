import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { validatePolicyDocument } from '../../src/node/resource-policy/policy-editor.js';
import { recordContextWindow, resolveContextBudget } from '../../src/node/resource-policy/context-budget.js';
import { resolveRoute } from '../../src/node/resource-policy/resolve-route.js';
import { prepareOrchestratorTurn } from '../../src/node/orchestration/turn-context.js';
import { runtimeSnapshot } from '../../src/node/runtime-snapshot/index.js';
import { taskBinding } from '../../src/node/runtime-snapshot/task-binding.js';

// The context of a project orchestrator turn: the budget from the resource policy, the checkpoint restore
// of a new session, the replacement of a resumed session that outgrew the budget, and the park when the
// mandatory material cannot fit the model's window.
describe('orchestrator turn context and budget', () => {
  let configDir;
  let configPath;
  let previousConfigPath;
  let harness;

  function writePolicy(modelRouting) {
    fs.writeFileSync(configPath, JSON.stringify({ agentPortal: { modelRouting } }));
  }

  before(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-context-config-'));
    configPath = path.join(configDir, 'agent-portal.json');
    previousConfigPath = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_CONFIG_PATH = configPath;
  });

  after(() => {
    if (previousConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = previousConfigPath;
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  it('resolves and validates the budget per project, globally or built in', () => {
    harness = createBoardHarness();
    let policy = {
      contextBudget: { tokens: 50_000 },
      projects: {
        site: { contextBudget: { tokens: 8_000 } },
      },
    };
    assert.deepEqual(resolveContextBudget({ projectId: 'site' }, policy), { tokens: 8_000, source: 'project' });
    assert.deepEqual(resolveContextBudget({ projectId: 'docs' }, policy), { tokens: 50_000, source: 'global' });
    assert.deepEqual(resolveContextBudget({}, {}), { tokens: 100_000, source: 'built-in' });
    let errors = validatePolicyDocument({ modelRouting: { contextBudget: { tokens: 10 } } });
    assert.ok(errors.some(error => /contextBudget/.test(error)), JSON.stringify(errors));
  });

  it('starts the turn with an unknown runtime state when the snapshot cannot be built', (t) => {
    writePolicy({});
    harness = createBoardHarness();
    let { orchestration } = harness.service;
    let main = orchestration.ensureMain();
    t.mock.method(runtimeSnapshot, 'current', () => {
      throw new Error('damaged record');
    });
    let args = {
      prompt: 'What is open?',
    };
    let { refusal } = prepareOrchestratorTurn({
      stateGraph: harness.sg,
      orchestration,
      args,
      chatId: main.chatId,
    });
    assert.equal(refusal, null);
    assert.match(args.prompt, /^Runtime snapshot at .* is unknown \(snapshot could not be built \(Error\)\)/);
    assert.match(args.prompt, /What is open\?$/);
  });

  it('records the agent of a started run, which the runtime snapshot shows', async () => {
    writePolicy({});
    harness = createBoardHarness();
    harness.readyCard('named');
    await harness.service.orchestrateWorkItem({ cardId: 'named', force: true });
    let [taskId] = harness.runOf('named').taskIds;
    assert.deepEqual(taskBinding(harness.sg)(taskId), {
      projectId: 'site',
      cardId: 'named',
      agent: 'orchestrator',
    });
  });

  it('starts a MAIN chat turn from the MAIN checkpoint', () => {
    writePolicy({});
    harness = createBoardHarness();
    let { orchestration } = harness.service;
    let main = orchestration.ensureMain();
    harness.readyCard('routed');
    orchestration.record({
      id: 'intake-main-test',
      eventType: 'intake',
      boardId: harness.board.id,
      cardId: 'routed',
      reason: 'MAIN took T-9.',
      records: [
        { type: 'intake', kind: 'ready', taskId: 'T-9', sourceId: 'fixture', rowKey: '9', revision: 1, fingerprint: 'f1', title: 'Routed' },
        { type: 'decision', key: 'route:T-9', text: 'T-9 runs as card routed', reason: 'ready', sources: ['tracker:fixture#row9@rev1'], scope: 'main' },
      ],
    });
    let args = { prompt: 'What is open?' };
    let { turnContext, refusal } = prepareOrchestratorTurn({ stateGraph: harness.sg, orchestration, args, chatId: main.chatId });
    assert.equal(refusal, null);
    assert.equal(turnContext.scope, 'main');
    assert.equal(turnContext.restored, true);
    assert.match(args.prompt, /^Runtime snapshot at /);
    assert.match(args.prompt, /\nOrchestration checkpoint \(MAIN, all projects\)/);
    assert.match(args.prompt, /\[route:T-9\] T-9 runs as card routed; reason: ready \(sources: tracker:fixture#row9@rev1/);
    assert.match(args.prompt, /What is open\?$/);
  });

  it('holds a turn whose mandatory context cannot fit the window, without starting it', async () => {
    writePolicy({});
    harness = createBoardHarness();
    recordContextWindow(harness.sg, {
      provider: 'claude',
      models: [resolveRoute({ stage: 'orchestrate', role: 'orchestrator' }).model],
      tokens: 1_000,
    });
    harness.readyCard('too-big');
    await harness.service.orchestrateWorkItem({ cardId: 'too-big', force: true });
    let card = harness.service.getCard('too-big');
    let run = harness.runOf('too-big');
    assert.equal(harness.pool.calls.length, 0, 'nothing started');
    assert.equal(card.columnId, 'ready');
    assert.equal(card.metadata.orchestratorBlock.cause, 'orchestrator_route_refused');
    assert.equal(run.status, 'failed');
    assert.equal(run.routing.kind, 'context');
    assert.equal(run.routing.reason, 'context_window_exceeded');
    assert.match(run.routing.message, /cannot fit into the context window/);
  });

  it('keeps a resumed session that fits, replaces one that outgrew the budget and starts the new one from the checkpoint', async () => {
    writePolicy({ contextBudget: { tokens: 12_000 } });
    harness = createBoardHarness();
    let { service, sg, pool } = harness;
    harness.readyCard('first');
    await service.orchestrateWorkItem({ cardId: 'first', force: true });
    let record = service.projectOrchestrators()[0];
    assert.equal(record.lastTurn.context.restored, false, 'nothing to restore before the first turn');
    assert.doesNotMatch(pool.calls.at(-1).prompt, /^Orchestration checkpoint/);
    await harness.finish('first', 'Plan: one step.');

    // A resumed session that fits the budget goes on without the checkpoint.
    sg.updateChatSession(record.chatId, 'session-1');
    harness.readyCard('second');
    await service.orchestrateWorkItem({ cardId: 'second', force: true });
    let resumed = pool.calls.at(-1);
    assert.equal(resumed.session_id, 'session-1');
    assert.doesNotMatch(resumed.prompt, /^Orchestration checkpoint/);
    await harness.finish('second', 'Plan: two steps.');

    // The history outgrew the budget: the next turn starts a new session from the checkpoint.
    sg.appendChatMessage(record.chatId, { role: 'agent', text: 'Long report. '.repeat(6_000) });
    let pinned = { session_id: 'session-1', prompt: 'Verify the original conversation' };
    let held = prepareOrchestratorTurn({
      stateGraph: sg, orchestration: service.orchestration, args: pinned, chatId: record.chatId, preserveSession: true,
    });
    assert.equal(held.refusal, null, 'the provider compacts a pinned conversation');
    assert.equal(pinned.session_id, 'session-1');
    assert.equal(sg.readWorkingChat(record.chatId).sessionId, 'session-1');
    harness.readyCard('third');
    await service.orchestrateWorkItem({ cardId: 'third', force: true });
    let compacted = pool.calls.at(-1);
    assert.equal(compacted.session_id, undefined);
    assert.match(compacted.prompt, /^Runtime snapshot at .*project site/);
    assert.match(compacted.prompt, /\nOrchestration checkpoint \(project site\)/);
    record = service.projectOrchestrators()[0];
    assert.equal(record.lastTurn.context.compacted.replacedSessionId, 'session-1');
    assert.equal(record.lastTurn.context.restored, true);
    assert.match(compacted.prompt, /first: .*run .* completed|Plan of run/);
    assert.ok(record.session.startIndex > 0);
    assert.deepEqual(record.previousSessionIds, ['session-1']);
    assert.equal(sg.getChat(record.chatId).sessionId ?? null, null);
    assert.ok(sg.getChat(record.chatId).messages.length > record.session.startIndex, 'the chat keeps its whole history');
  });
});
