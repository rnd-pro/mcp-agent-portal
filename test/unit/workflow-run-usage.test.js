import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID, normalizeWorkflowUsage } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { runCost, runUsage } from '../../src/node/proxy/task-router.js';
import { summarizeCardUsage } from '../../src/iso/workflow-board-overview.js';

// Agent Pool run stats of a Claude run with background sub-agents (packages/agent-pool-mcp/src/runner/claude-usage.js).
const STATS = {
  tokens: { input: 1288, output: 206, cacheRead: 107278, cacheWrite: 47497, total: 156269 },
  main: { input: 8, output: 184, cacheRead: 107278, cacheWrite: 16796, total: 124266 },
  subagents: { count: 1, tokens: 32003 },
  cost: 0.0085,
};

describe('run token usage (F1)', () => {
  let tmpDir;
  let sg;
  let service;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-run-usage-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    let clock = 1_000;
    let idSeq = 0;
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => clock++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('maps Agent Pool stats to the task usage breakdown, unknown as null', () => {
    assert.deepEqual(runUsage(STATS), {
      input: 1288,
      output: 206,
      cacheRead: 107278,
      cacheWrite: 47497,
      subagents: 1,
      subagentTokens: 32003,
    });
    assert.equal(runUsage(null), null);
    assert.equal(runUsage({ total_tokens: 5 }), null);
    assert.equal(normalizeWorkflowUsage({ input: -1, output: 'x' }), null);
  });

  it('keeps the helper share and the per-model usage apart from the sub-agents, and unknown cost as null', () => {
    // Pilot run 2 execute run: no sub-agent, helper calls on the small-fast model (Agent Pool R6-2 stats).
    let stats = {
      tokens: { input: 20458, output: 1620, cacheRead: 90000, cacheWrite: 30000, total: 142078 },
      main: { input: 6, output: 1593, cacheRead: 90000, cacheWrite: 30000, total: 121599 },
      subagents: { count: 0, tokens: 0 },
      helper: { tokens: 20479 },
      models: {
        'claude-sonnet-5-5': { input: 6, output: 1593, cacheRead: 90000, cacheWrite: 30000, total: 121599, costUsd: 0.275 },
        'claude-haiku-5-5': { input: 20452, output: 27, cacheRead: 0, cacheWrite: 0, total: 20479, costUsd: 0.0203 },
      },
      cost: 0.2953,
    };
    let usage = runUsage(stats);
    assert.equal(usage.subagents, 0);
    assert.equal(usage.subagentTokens, 0);
    assert.equal(usage.helperTokens, 20479);
    assert.deepEqual(usage.models['claude-haiku-5-5'], { tokens: 20479, costUsd: 0.0203 });
    assert.equal(runCost(stats), 0.2953);
    assert.equal(runCost({ ...stats, cost: null }), null);
    assert.equal(runCost({ tokens: stats.tokens }), null);
  });

  it('records the run cost on the board run and sums known costs on the card, unknown runs apart', async () => {
    let card = service.createOrUpdateCard({
      id: 'cost',
      title: 'Card cost',
      body: 'Work item.',
      columnId: 'in-progress',
      projectId: 'cost',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
      actor: 'test',
    }).card;
    let run = (id, taskId) => ({ op: 'set', path: `workflowRuns/${id}`, value: {
      schema: 'workflow-run/v1', id, boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: card.id,
      status: 'running', taskIds: [taskId], startedAt: 900, updatedAt: 901,
    } });
    sg.commit([
      { op: 'set', path: `workflowCards/${card.id}`, value: { ...card, lifecycle: 'running' } },
      run('run-known', 'task-known'),
      run('run-unknown', 'task-unknown'),
    ], 'test');
    let runtimeTasks = new Map([
      ['task-known', { id: 'task-known', status: 'completed', completedAt: 1500, tokens: 100, cost: 0.25 }],
      ['task-unknown', { id: 'task-unknown', status: 'completed', completedAt: 1500, tokens: 50 }],
    ]);
    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, runtimeTasks);
    let known = sg.get('workflowRuns/run-known');
    let unknown = sg.get('workflowRuns/run-unknown');
    assert.equal(known.cost, 0.25);
    assert.equal(unknown.cost, null);
    let summary = summarizeCardUsage([known, unknown]);
    assert.equal(summary.tokens, 150);
    assert.equal(summary.cost, 0.25);
    assert.equal(summary.unknownCostRuns, 1);
  });

  it('carries the real total, sub-agents included, and its breakdown onto the board run', async () => {
    let card = service.createOrUpdateCard({
      id: 'usage',
      title: 'Card usage',
      body: 'Work item.',
      columnId: 'in-progress',
      projectId: 'usage',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
      actor: 'test',
    }).card;
    sg.commit([
      { op: 'set', path: `workflowCards/${card.id}`, value: { ...card, lifecycle: 'running' } },
      { op: 'set', path: 'workflowRuns/run-usage', value: {
        schema: 'workflow-run/v1', id: 'run-usage', boardId: DEFAULT_WORKFLOW_BOARD_ID, cardId: card.id,
        status: 'running', taskIds: ['task-usage'], startedAt: 900, updatedAt: 901,
      } },
    ], 'test');
    let runtimeTasks = new Map([['task-usage', {
      id: 'task-usage',
      status: 'completed',
      completedAt: 1500,
      tokens: STATS.tokens.total,
      usage: runUsage(STATS),
    }]]);
    await service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, runtimeTasks);
    let run = sg.get('workflowRuns/run-usage');
    assert.equal(run.status, 'completed');
    assert.equal(run.tokens, 156269);
    assert.equal(run.usage.subagentTokens, 32003);
    assert.equal(run.usage.subagents, 1);
    assert.equal(run.usage.cacheRead, 107278);
  });
});
