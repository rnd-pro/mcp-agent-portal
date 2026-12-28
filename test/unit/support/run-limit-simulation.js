// A board driven by its real reconcile tick with a simulated Agent Pool: `act` answers each started task.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../../src/node/workflow-board-service.js';
import { agentPrincipal, humanPrincipal } from '../../../src/node/server/principal.js';
import { initAuditRepository } from './audit-repository.js';

const RUNNING_ROUNDS = 400;
const QUIET_ROUNDS = 4;

/**
 * @param {{after: (fn: () => Promise<void>) => void}} t
 * @param {number} maxRuns run limit of the resource policy
 */
export function createRunLimitBoard(t, maxRuns) {
  let tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'run-limit-'));
  let repo = initAuditRepository(path.join(tmp, 'repo'));
  let sg = new StateGraph({
    snapshotPath: path.join(tmp, 'state.json'),
    walPath: path.join(tmp, 'state.wal'),
    chatsDir: path.join(tmp, 'chats'),
  });
  let previousPolicy = process.env.AGENT_POOL_MODEL_ROUTING;
  let time = 1e9;
  let sequence = 0;
  let tasks = new Map();
  let prompts = [];
  let clock = () => (time += 1);
  let content = text => ({
    content: [
      {
        type: 'text',
        text,
      },
    ],
  });

  function setPolicyLimit(limit) {
    process.env.AGENT_POOL_MODEL_ROUTING = JSON.stringify({
      delegation: {
        maxRuns: limit,
      },
    });
  }

  let service = createWorkflowBoardService({
    stateGraph: sg,
    now: clock,
    makeId: prefix => `${prefix}-${++sequence}`,
    projectRoot: tmp,
    proxyManager: {
      chatWsServer: {
        taskChatMap: new Map(),
      },
      async requestFromChild(server, method, params = {}) {
        if (params.name === 'list_tasks') {
          return content(JSON.stringify({
            tasks: [...tasks.values()],
          }));
        }
        if (params.name !== 'delegate_task') return content('{}');
        let id = `${String(++sequence).padStart(8, '0')}-0000-4000-8000-000000000000`;
        prompts.push(params.arguments.prompt);
        tasks.set(id, {
          id,
          status: 'running',
          chatId: params.arguments.chat_id ?? null,
          cwd: params.arguments.cwd ?? null,
          events: [],
          startedAt: clock(),
          updatedAt: clock(),
        });
        return content(`Started task ${id}`);
      },
    },
    worktreeOps: {
      isGitRepo: async () => false,
      provisionWorktree: async () => ({ ok: false }),
      commitWorktree: async () => ({ ok: false }),
      mergeWorktree: async () => ({ ok: false }),
      removeWorktree: async () => ({ ok: true }),
      reapOrphanWorktrees: async () => [],
    },
    probeReleaseGate: () => ({
      available: true,
      hasDiff: true,
      hygiene: true,
      changedFiles: 1,
      changedPaths: ['docs/x.md'],
      offenders: [],
      reason: 'simulated',
    }),
    defaultPrincipal: humanPrincipal({
      transport: {
        channel: 'loopback',
      },
      label: 'test-human',
    }),
  });

  setPolicyLimit(maxRuns);
  service.ensureBoard();
  t.after(async () => {
    if (previousPolicy === undefined) delete process.env.AGENT_POOL_MODEL_ROUTING;
    else process.env.AGENT_POOL_MODEL_ROUTING = previousPolicy;
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmp, {
      recursive: true,
      force: true,
    });
  });

  function addCard(input = {}) {
    return service.createOrUpdateCard({
      title: 'Task',
      body: 'Simulated.',
      columnId: 'ready',
      projectId: 'sim',
      domain: 'backend',
      owner: 'orchestrator',
      assignedAgent: 'backend-engineer',
      acceptanceCriteria: ['Works'],
      cwd: repo,
      actor: 'test',
      ...input,
    }).card;
  }

  // Started attempts: the recovery record repeats the tasks of other runs.
  function runs() {
    return Object.values(sg.get('workflowRuns') ?? {}).filter(run => run.roleRouting);
  }

  /** Name the next stage the way the run's protocol asks for. */
  function request(run, taskId, stage, plan, extra = '') {
    if (run.stageProtocol !== 'tool') return `${plan}\n${extra}WORKFLOW_RESULT: completed\nNEXT_STAGE: ${stage}`;
    let asked = service.requestWorkflowStage({
      cardId: run.cardId,
      runId: run.id,
      stage,
      plan,
    }, {
      principal: agentPrincipal({
        slug: run.roleRouting.agent,
      }),
      verifiedTaskId: taskId,
    });
    return `${asked.ok ? plan : asked.reason}\n${extra}WORKFLOW_RESULT: completed`;
  }

  /** Tick until nothing changes, letting `act` end every running task. */
  async function settle(act) {
    let quiet = 0;
    let last = '';
    for (let round = 0; round < RUNNING_ROUNDS && quiet < QUIET_ROUNDS; round++) {
      await service.reconcileTick.tickOnce();
      for (let task of tasks.values()) {
        let run = task.status === 'running' && runs().find(item => item.taskIds?.includes(task.id));
        if (!run) continue;
        let outcome = await act(run, task.id);
        Object.assign(task, {
          status: outcome.status ?? 'completed',
          updatedAt: time,
          completedAt: time,
          events: [
            {
              text: outcome.text,
            },
          ],
        });
        sg.merge(`tasks/${task.id}`, {
          status: task.status,
          updatedAt: time,
          completedAt: time,
          events: task.events,
          ...(outcome.recoveryFinal ? { recoveryFinal: outcome.recoveryFinal } : {}),
        }, 'test');
        await outcome.after?.();
      }
      let state = JSON.stringify(runs().map(run => [run.id, run.status]));
      quiet = state === last ? quiet + 1 : 0;
      if (quiet) time += 3.7e6;
      last = state;
    }
  }

  return {
    addCard,
    prompts,
    repo,
    request,
    runs,
    service,
    setPolicyLimit,
    settle,
    sg,
  };
}

export const stageOf = run => run.roleRouting.stage;

// A turn that always asks for another stage with a new wording; `extra` adds its own lines.
export function alternating(board, { extra = '', change = false, audits = true, execute, audit } = {}) {
  let turn = 0;
  return (run, taskId) => {
    let stage = stageOf(run);
    if (stage === 'execute') {
      if (change) fs.writeFileSync(path.join(board.repo, 'file.txt'), String(turn));
      return execute ?? { text: 'Work.\nWORKFLOW_RESULT: completed' };
    }
    if (stage === 'audit') return audit ?? { text: 'Unmet.\nCOMPLETION_PROOF: FAIL' };
    let last = board.runs().filter(item => item.cardId === run.cardId && stageOf(item) !== 'orchestrate').at(-1);
    let next = audits && last && stageOf(last) === 'execute' ? 'audit' : 'execute';
    return { text: board.request(run, taskId, next, `Plan ${++turn}`, extra) };
  };
}

export function seedRuns(board, cardId, count, fields = {}) {
  let at = board.service.getCard(cardId).updatedAt;
  let ops = Array.from({ length: count }, (_, index) => {
    let id = `seed-${cardId}-${at}-${index}`;
    return {
      op: 'set',
      path: `workflowRuns/${id}`,
      value: {
        id,
        boardId: board.service.ensureBoard().id,
        cardId,
        status: 'completed',
        taskIds: [`task-${id}`],
        startedAt: at + 1,
        completedAt: at + 1,
        updatedAt: at + 1,
        ...fields,
      },
    };
  });
  board.sg.commit(ops, 'test');
}

export function verdict(board, cardId) {
  return board.service.perRootConvergenceAvailable(board.service.ensureBoard(), board.service.getCard(cardId));
}

export function sweep(board) {
  return board.service.resolveRootConvergenceBreaches(board.service.ensureBoard().id).resolved;
}

export function patchCard(board, cardId, patch, metadata = {}) {
  let stored = board.sg.get(`workflowCards/${cardId}`);
  board.sg.commit([
    {
      op: 'set',
      path: `workflowCards/${cardId}`,
      value: {
        ...stored,
        ...patch,
        metadata: {
          ...stored.metadata,
          ...metadata,
        },
      },
    },
  ], 'test');
}

/** Close a card as done, after the runs seeded on it. */
export function finish(board, cardId) {
  patchCard(board, cardId, { columnId: 'done' }, {
    enteredColumn: 'done',
    enteredColumnAt: board.sg.get(`workflowCards/${cardId}`).updatedAt + 1,
  });
}
