import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID, normalizeWorkflowUsage } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { runUsage } from '../../src/node/proxy/task-router.js';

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
