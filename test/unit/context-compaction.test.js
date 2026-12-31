import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { prepareOrchestratorTurn } from '../../src/node/orchestration/turn-context.js';
import { recordContextWindow } from '../../src/node/resource-policy/context-budget.js';

const ROUTE = {
  provider: 'claude',
  model: 'claude-sonnet-5-5',
};
const FALLBACK = {
  provider: 'codex',
  model: 'gpt-test',
};

// When a resumed orchestrator session is replaced by a new one that starts from the checkpoint.
describe('compaction of an orchestrator session', () => {
  let configDir;
  let previousConfigPath;
  let harness;
  let chatId;

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-compaction-'));
    previousConfigPath = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_CONFIG_PATH = path.join(configDir, 'agent-portal.json');
    fs.writeFileSync(process.env.PORTAL_CONFIG_PATH, JSON.stringify({ agentPortal: {} }));
    harness = createBoardHarness();
    ({ chatId } = harness.service.orchestration.ensureMain());
    harness.sg.updateChatSession(chatId, 'session-1');
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
    if (previousConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = previousConfigPath;
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  function learnWindow(tokens, { provider, model } = ROUTE) {
    recordContextWindow(harness.sg, {
      provider,
      models: [model],
      tokens,
      maxOutputTokens: 64_000,
    });
  }

  function say(tokens, message = {}) {
    harness.sg.appendChatMessage(chatId, {
      role: 'agent',
      text: 'y'.repeat(4 * tokens),
      ...message,
    });
  }

  function finishedRun(sessionId, contextTokens) {
    let taskId = `task-${sessionId}-${contextTokens}`;
    harness.sg.merge(`tasks/${taskId}`, {
      sessionId,
      usage: {
        contextTokens,
      },
    });
    say(10, { taskId });
  }

  function turn({ system = 0, session = 'session-1', routes = null } = {}) {
    let args = {
      prompt: 'Go on.',
      system_prompt: 's'.repeat(4 * system),
      session_id: session,
      ...(routes ? { resource_group_routes: routes.map(route => ({ route })) } : { route: ROUTE }),
    };
    return {
      args,
      ...prepareOrchestratorTurn({ stateGraph: harness.sg, orchestration: harness.service.orchestration, args, chatId }),
    };
  }

  function withFinishedCards(count) {
    let { checkpoints } = harness.service.orchestration;
    let { consolidate } = checkpoints;
    checkpoints.consolidate = scope => {
      let result = consolidate.call(checkpoints, scope);
      let chains = Object.fromEntries(Array.from({ length: count }, (_, index) => [`card-${index}`, {
        cardId: `card-${index}`,
        status: 'done',
        lastEventId: `event-${index}`,
      }]));
      return {
        ...result,
        checkpoint: {
          ...result.checkpoint,
          chains,
        },
      };
    };
  }

  it('keeps the session when the mandatory part alone is above the threshold', () => {
    learnWindow(200_000);
    say(20);
    let { args, refusal, turnContext } = turn({ system: 113_000 });
    assert.equal(refusal, null);
    assert.equal(turnContext.compacted, null);
    assert.equal(args.session_id, 'session-1');
  });

  it('replaces that session once it no longer fits the window', () => {
    learnWindow(200_000);
    say(80_000);
    let { args, refusal, turnContext } = turn({ system: 113_000 });
    assert.equal(refusal, null);
    assert.equal(turnContext.compacted?.replacedSessionId, 'session-1');
    assert.equal(args.session_id, undefined);
  });

  it('keeps a short conversation when a new session would be almost as large', () => {
    learnWindow(200_000);
    say(6_000);
    assert.equal(turn({ system: 95_000 }).turnContext.compacted, null);
  });

  it('counts no finished work in the decision and gives it only what the history leaves', () => {
    learnWindow(200_000);
    withFinishedCards(14_000);
    say(15_000);
    let { turnContext } = turn({ system: 41_600 });
    assert.equal(turnContext.compacted, null);
    let { history, turn: own, checkpoint } = turnContext.tokens;
    assert.ok(checkpoint > 30_000, 'finished work fills the rest');
    assert.ok(history + own + checkpoint <= 100_000, JSON.stringify(turnContext.tokens));
  });

  it('takes the threshold of a group from the windows it knows', () => {
    learnWindow(1_000_000);
    let { turnContext, refusal } = turn({ routes: [ROUTE, FALLBACK] });
    assert.equal(refusal, null);
    assert.deepEqual(turnContext.budget, { tokens: 500_000, source: 'model' });
    learnWindow(400_000, FALLBACK);
    assert.equal(turn({ routes: [ROUTE, FALLBACK] }).turnContext.budget.tokens, 200_000);
  });

  it('ignores a refused route of a group', () => {
    learnWindow(1_000);
    let { refusal } = turn({ system: 2_000, routes: [ROUTE, { refused: true, provider: null, model: null }] });
    assert.equal(refusal?.reason, 'context_window_exceeded');
  });

  describe('size the provider reported', () => {
    it('counts for the session it belongs to', () => {
      learnWindow(200_000);
      finishedRun('session-0', 190_000);
      assert.equal(turn().turnContext.compacted, null, 'a replaced session');
      finishedRun('session-1', 150_000);
      let { turnContext } = turn();
      assert.equal(turnContext.compacted?.replacedSessionId, 'session-1');
      assert.ok(turnContext.compacted.historyTokens > 140_000);
    });

    it('holds the instructions already, so the next turn does not compact again', () => {
      learnWindow(200_000);
      finishedRun('session-1', 150_000);
      assert.ok(turn({ system: 60_000 }).turnContext.compacted);
      harness.sg.updateChatSession(chatId, 'session-2');
      finishedRun('session-2', 70_000);
      let { args, turnContext } = turn({ system: 60_000, session: 'session-2' });
      assert.equal(turnContext.compacted, null);
      assert.equal(args.session_id, 'session-2');
    });
  });

  it('refuses nothing on an old measurement and measures the time again with every run', () => {
    learnWindow(1_000);
    let [key, record] = Object.entries(harness.sg.get('modelContextWindows'))[0];
    assert.equal(turn().refusal?.reason, 'context_window_exceeded');
    assert.equal(turn().refusal.limitTokens, 800);
    harness.sg.merge(`modelContextWindows/${key}`, { measuredAt: record.measuredAt - 25 * 60 * 60 * 1000 }, 'test');
    let { refusal, turnContext } = turn();
    assert.equal(refusal, null);
    assert.deepEqual(turnContext.budget, { tokens: 500, source: 'model' }, 'the threshold still uses it');
    learnWindow(1_000);
    assert.equal(turn().refusal?.reason, 'context_window_exceeded');
  });
});
