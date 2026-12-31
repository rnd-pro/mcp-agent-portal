import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { prepareOrchestratorTurn } from '../../src/node/orchestration/turn-context.js';
import { createProjectOrchestrators } from '../../src/node/project-orchestrators.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';
import { runtimeSnapshot } from '../../src/node/runtime-snapshot/index.js';
import { recordContextWindow } from '../../src/node/resource-policy/context-budget.js';

const ROUTE = {
  provider: 'claude',
  model: 'claude-sonnet-5-5',
};
const SESSION = crypto.randomUUID();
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
    harness.sg.updateChatSession(chatId, SESSION);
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

  function writePolicy(tokens) {
    fs.writeFileSync(process.env.PORTAL_CONFIG_PATH, JSON.stringify({
      agentPortal: {
        modelRouting: tokens ? { contextBudget: { tokens } } : {},
      },
    }));
  }

  function say(tokens, message = {}) {
    harness.sg.appendChatMessage(chatId, {
      role: 'agent',
      text: 'y'.repeat(4 * tokens),
      ...message,
    });
  }

  // `start` is what the provider counted for the first call of a new session.
  function finishedRun(sessionId, contextTokens, start = null, purged = true) {
    let taskId = crypto.randomUUID();
    harness.sg.merge(`tasks/${taskId}`, { sessionId }, 'test');
    let router = new TaskRouter({ stateGraph: harness.sg, broadcastMonitor() {} });
    router.persistFinalTaskResult(chatId, taskId, 'Done.', Date.now(), {
      sessionId,
      response: 'Done.',
      stats: {
        tokens: {
          total: contextTokens,
        },
        scope: start ? 'new_session' : 'resumed_session',
        contextTokens,
        contextStartTokens: start,
      },
    });
    if (purged) harness.sg.del(`tasks/${taskId}`, 'test');
  }

  function turn({ system = 0, session = SESSION, routes = null } = {}) {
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

  function withCheckpoint(changes) {
    let { checkpoints } = harness.service.orchestration;
    let { consolidate } = checkpoints;
    checkpoints.consolidate = scope => {
      let result = consolidate.call(checkpoints, scope);
      return {
        ...result,
        checkpoint: {
          ...result.checkpoint,
          ...changes,
        },
      };
    };
  }

  function withFinishedCards(count) {
    withCheckpoint({
      chains: Object.fromEntries(Array.from({ length: count }, (_, index) => [`card-${index}`, {
        cardId: `card-${index}`,
        status: 'done',
        lastEventId: `event-${index}`,
      }])),
    });
  }

  it('keeps the session when the mandatory part alone is above the threshold', () => {
    learnWindow(200_000);
    say(20);
    let { args, refusal, turnContext } = turn({ system: 113_000 });
    assert.equal(refusal, null);
    assert.equal(turnContext.compacted, null);
    assert.equal(args.session_id, SESSION);
  });

  it('replaces that session once it no longer fits the window', () => {
    learnWindow(200_000);
    say(80_000);
    let { args, refusal, turnContext } = turn({ system: 113_000 });
    assert.equal(refusal, null);
    assert.equal(turnContext.compacted?.replacedSessionId, SESSION);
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

  it('replaces a long conversation also when the mandatory part is above the threshold', () => {
    writePolicy(100_000);
    say(900_000);
    assert.ok(turn({ system: 113_000 }).turnContext.compacted);
  });

  describe('size the provider reported', () => {
    it('counts for the session it belongs to, also without its task record', () => {
      learnWindow(200_000);
      finishedRun(crypto.randomUUID(), 190_000, 20_000);
      harness.sg.updateChatSession(chatId, SESSION);
      assert.equal(turn().turnContext.compacted, null, 'another session');
      finishedRun(SESSION, 20_000, 20_000);
      finishedRun(SESSION, 150_000);
      assert.equal(turn().turnContext.compacted?.replacedSessionId, SESSION);
    });

    it('replaces a session of unknown start at most once', () => {
      learnWindow(200_000);
      finishedRun(SESSION, 150_000);
      assert.ok(turn({ system: 60_000 }).turnContext.compacted);
      let next = crypto.randomUUID();
      finishedRun(next, 121_000, 120_000);
      assert.equal(turn({ system: 60_000, session: next }).turnContext.compacted, null);
    });

    it('replaces a session of MAIN that the window cannot hold after less growth', () => {
      learnWindow(200_000);
      writePolicy(500_000);
      withCheckpoint({ currentGoal: 'g'.repeat(4 * 25_000) });
      finishedRun(SESSION, 110_000, 110_000);
      assert.equal(turn({ system: 10_000 }).turnContext.compacted, null);
      finishedRun(SESSION, 160_000);
      assert.equal(turn({ system: 10_000 }).turnContext.compacted?.replacedSessionId, SESSION);
    });

    // Invariant: a session is not replaced again without real growth, and a large conversation above the
    // threshold is replaced once.
    for (let kind of ['MAIN', 'project']) {
      for (let system of [40_000, 95_000, 113_000]) {
        for (let provider of [{ overhead: 0, factor: 1 }, { overhead: 30_000, factor: 1.3 }, { overhead: 45_000, factor: 1.3 }]) {
          it(`stays stable over turns: ${kind}, mandatory ${system}, overhead ${provider.overhead}`, t => {
            t.mock.method(runtimeSnapshot, 'promptText', () => 'Runtime snapshot');
            for (let window of [200_000, 1_000_000, null]) {
              for (let saved of [500_000, 100_000, null]) {
                for (let purged of [false, true]) {
                  for (let large of [false, true]) checkTurns({ kind, system, provider, window, saved, purged, large });
                }
              }
            }
          });
        }
      }
    }

    for (let kind of ['MAIN', 'project']) {
      for (let checkpoint of [25_000, 35_000, 60_000, 100_000]) {
        it(`does not count a repeated checkpoint as growth: ${kind}, checkpoint ${checkpoint}`, t => {
          t.mock.method(runtimeSnapshot, 'promptText', () => 'Runtime snapshot');
          withCheckpoint({
            currentGoal: 'g'.repeat(4 * checkpoint),
            applied: {
              seq: 1,
              eventId: 'event-1',
            },
          });
          for (let system of [10_000, 15_000]) {
            for (let provider of [{ overhead: 0, factor: 1 }, { overhead: 20_000, factor: 1 }, { overhead: 45_000, factor: 1.3 }]) {
              for (let window of [200_000, 1_000_000, null]) {
                for (let saved of [500_000, 100_000, null]) {
                  for (let large of [false, true]) {
                    checkTurns({ kind, system, checkpoint, work: 3_000, provider, window, saved, purged: true, large });
                  }
                }
              }
            }
          }
        });
      }
    }

    function checkTurns({ kind, system, checkpoint = 0, work = 1_000, provider: { overhead, factor }, window, saved, purged, large }) {
      let label = JSON.stringify({ system, overhead, window, saved, purged, large });
      if (kind === 'project') {
        ({ chatId } = createProjectOrchestrators({ stateGraph: harness.sg }).ensure({
          projectId: `site-${crypto.randomUUID()}`,
          cwd: harness.dir,
        }));
      }
      harness.sg.updateChatSession(chatId, null);
      harness.sg.del('modelContextWindows', 'test');
      if (window) learnWindow(window);
      writePolicy(saved);
      let threshold = saved ? Math.min(saved, window ? window - 20_000 : saved) : (window ?? 200_000) / 2;
      let size = 0;
      let start = 0;
      let session = null;
      let replaced = [];
      let expected = 0;
      for (let count = 0; count < 8; count++) {
        let { args, turnContext, refusal } = turn({ system, session });
        assert.equal(refusal, null, label);
        if (turnContext.compacted) replaced.push(count);
        let fresh = !args.session_id;
        if (fresh) {
          session = crypto.randomUUID();
          start = factor * (args.system_prompt.length + args.prompt.length) / 4 + overhead;
          size = start;
        } else size += factor * args.prompt.length / 4;
        // The provider compacts a conversation that its window cannot hold.
        if (size > window && window) size = start;
        if (count === 0 && large) {
          size = Math.min(start + 800_000, 0.97 * (window ?? Infinity));
          if (size > threshold && size > 2 * (start + checkpoint)) expected = 1;
        } else size += work;
        finishedRun(session, Math.round(size), fresh ? Math.round(start) : null, purged);
      }
      assert.ok(!replaced.some(count => replaced.includes(count + 1)), `${label} replaced on ${replaced}`);
      if (expected) assert.equal(replaced[0], 1, `${label} replaced on ${replaced}`);
      // A repeated checkpoint does fill the conversation of MAIN in the end.
      if (checkpoint) return;
      if (!large || expected) assert.equal(replaced.length, expected, `${label} replaced on ${replaced}`);
      assert.ok(replaced.length <= 1, `${label} replaced on ${replaced}`);
    }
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
