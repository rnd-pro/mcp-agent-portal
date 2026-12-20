import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { createToolRouter } from '../../packages/agent-pool-mcp/src/tools/toolRouter.js';
import { configurePortalLocalization } from '../../web/common/localization.js';
import { boardLoadChips, boardQuotaChip } from '../../web/panels/WorkflowBoard/workflow-card-overview.js';
import { normalizeWorkflowBoardPayload } from '../../web/services/workflow-board.js';

const HOST_LOAD = {
  agents: {
    total: 1,
    ours: 1,
    external: 0,
  },
  cpu: {
    count: 8,
    loadRatio1m: 0.3,
  },
  memory: {
    usedRatio: 0.5,
  },
  capacity: {
    state: 'available',
    runningTaskCount: 1,
    recommendedMaxParallelTasks: 7,
  },
};

// A stub Agent Pool behind its real tool router: list_tasks answers with one running task, and the
// router's active tasks footer is what Agent Pool adds while a task runs.
function stubPool({ tasks, systemLoad = HOST_LOAD, fail = false }) {
  let router = createToolRouter({
    handlers: {
      handleListTasks: async () => {
        if (fail) throw new Error('pool unreachable');
        return { content: [{ type: 'text', text: JSON.stringify({ tasks, systemLoad }, null, 2) }] };
      },
    },
    guardToolCall: () => null,
    getActiveTasks: () => tasks.length ? '\n\n---\n📋 **Active tasks (1)**:\n- `task-run` (12s pid:4242) Execute the card...' : null,
  });
  let calls = [];
  return {
    calls,
    requestFromChild: async (_server, _method, payload) => {
      calls.push(payload.name);
      if (payload.name !== 'list_tasks') throw new Error(`Unknown tool: ${payload.name}`);
      let response = await router({ params: payload });
      if (response.isError) throw new Error(response.content[0].text);
      return response;
    },
  };
}

describe('board host load and active agents while runs are active', () => {
  let tmpDir;
  let sg;

  beforeEach(() => {
    configurePortalLocalization({ locale: 'en' });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-board-load-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  function serviceWith(proxyManager) {
    let now = 1000;
    let idSeq = 0;
    return createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager,
      defaultPrincipal: humanPrincipal({
        transport: {
          channel: 'loopback',
        },
        label: 'local-human',
      }),
    });
  }

  function liveCard(service, id) {
    service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      columnId: 'in-progress',
      owner: 'orchestrator',
      acceptanceCriteria: [
        'Done',
      ],
      actor: 'test',
    });
  }

  function runningRun(cardId, taskId) {
    return {
      op: 'set',
      path: `workflowRuns/run-${cardId}`,
      value: {
        schema: 'workflow-run/v1',
        id: `run-${cardId}`,
        boardId: DEFAULT_WORKFLOW_BOARD_ID,
        cardId,
        status: 'running',
        taskIds: taskId ? [taskId] : [],
        startedAt: 900,
        updatedAt: 901,
      },
    };
  }

  it('reads the host load while a pool task runs (the active tasks footer must not break the reading)', async () => {
    let pool = stubPool({
      tasks: [
        {
          id: 'task-run',
          status: 'running',
        },
      ],
    });
    let service = serviceWith(pool);
    service.ensureBoard(DEFAULT_WORKFLOW_BOARD_ID);
    liveCard(service, 'card-a');
    sg.commit([runningRun('card-a', 'task-run')], 'test');

    let projection = await service.getBoardProjectionWithRuntime({});

    assert.equal(projection.systemLoad.available, true);
    assert.equal(projection.systemLoad.capacity.runningTaskCount, 1);
    assert.deepEqual(pool.calls, ['list_tasks']);
    assert.equal(boardLoadChips(projection.queue, projection.systemLoad).at(-1).label, 'Agents 1/7');
  });

  it('counts the board running runs with the pool tasks, once each, also when the load is unknown', async () => {
    let pool = stubPool({
      tasks: [],
      fail: true,
    });
    let service = serviceWith(pool);
    service.ensureBoard(DEFAULT_WORKFLOW_BOARD_ID);
    liveCard(service, 'card-a');
    liveCard(service, 'card-b');
    sg.commit([
      runningRun('card-a', 'task-a'),
      runningRun('card-b', null),
    ], 'test');

    let projection = await service.getBoardProjectionWithRuntime({});

    assert.equal(projection.systemLoad.available, false);
    assert.equal(projection.systemLoad.capacity.runningTaskCount, 2);
    assert.equal(projection.systemLoad.capacity.cause, 'agent_pool_unreachable');
    assert.deepEqual(pool.calls, ['list_tasks']);
    let chips = boardLoadChips(projection.queue, projection.systemLoad);
    assert.equal(chips.at(-1).label, 'Agents 2');
  });

  it('shows the reported quota only until its reset, then waits for a new report', async () => {
    let file = process.env.AGENT_POOL_AVAILABILITY_FILE;
    fs.rmSync(file, { force: true });
    let service = serviceWith(stubPool({ tasks: [] }));
    service.ensureBoard(DEFAULT_WORKFLOW_BOARD_ID);
    let unknown = await service.getBoardProjectionWithRuntime({});
    assert.deepEqual(unknown.quota, { provider: 'claude', known: false });
    assert.equal(boardQuotaChip(unknown.quota).label, 'Quota unknown');

    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      claude: {
        apiKeySource: 'none',
        rateLimit: {
          status: 'rejected',
          resetsAt: 1_900_000_000,
          rateLimitType: 'five_hour',
          isUsingOverage: false,
          overageStatus: null,
          utilization: 1,
        },
        observedAt: 1_800_000_000_000,
      },
    }));
    try {
      let reported = await service.getBoardProjectionWithRuntime({});
      assert.deepEqual([reported.quota.known, reported.quota.status, reported.quota.window, reported.quota.resetsAt], [true, 'rejected', 'five_hour', 1_900_000_000_000]);
      // The web board keeps the quota of the payload it normalizes (the header chip reads it there).
      assert.deepEqual(normalizeWorkflowBoardPayload(reported, {}).quota, reported.quota);
      let chip = boardQuotaChip(reported.quota, reported.quota.resetsAt - 1);
      assert.match(chip.label, /^Quota used up until /);
      assert.equal(chip.kind, 'error');
      assert.match(chip.title, /claude five_hour window, status rejected/);
      assert.deepEqual(boardQuotaChip(reported.quota, reported.quota.resetsAt), boardQuotaChip(unknown.quota));
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it('counts the board running runs when the Pool reading is behind', () => {
    let systemLoad = {
      available: true,
      capacity: {
        runningTaskCount: 0,
      },
    };
    assert.equal(boardLoadChips({}, systemLoad, 2).at(-1).label, 'Agents 2');
    assert.equal(boardLoadChips({}, { available: false }, 2).at(-1).label, 'Agents 2');
  });
});
