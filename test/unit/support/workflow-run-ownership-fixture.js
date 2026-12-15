import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../../src/iso/workflow-board.js';
import { auditRefusal } from '../../../src/node/workflow-commit-gate.js';
import { StateGraph } from '../../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../../src/node/server/principal.js';

export const MINUTE = 60_000;

/**
 * Builds a workflow board fixture with a state graph, stubbed worktree operations and card planting helpers.
 * @param {object} [options]
 * @param {number} [options.startAt] board clock in milliseconds that each setup starts from
 * @returns {object}
 */
export function createRunOwnershipFixture(options = {}) {
  let delegatedTasks = 0;

  function delegatedTaskId() {
    delegatedTasks += 1;
    return `00000000-0000-4000-8000-${String(delegatedTasks).padStart(12, '0')}`;
  }

  const fx = {
    tmpDir: null,
    sg: null,
    now: 0,
    idSeq: 0,
    service: null,

    setup() {
      fx.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-ownership-'));
      fx.sg = new StateGraph({
        snapshotPath: path.join(fx.tmpDir, 'state.json'),
        walPath: path.join(fx.tmpDir, 'state.wal'),
        chatsDir: path.join(fx.tmpDir, 'chats'),
      });
      fx.now = options.startAt ?? 1000;
      fx.idSeq = 0;
      fx.createService();
    },

    async teardown() {
      await fx.sg.flushChatWrites();
      fx.sg.flush();
      fs.rmSync(fx.tmpDir, {
        recursive: true,
        force: true,
      });
    },

    initRepo(dir) {
      fs.mkdirSync(dir, { recursive: true });
      let git = args => execFileSync('git', args, {
        cwd: dir,
        stdio: 'ignore',
      });
      git(['init', '-q', '-b', 'main']);
      git([
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'init',
      ]);
    },

    headOf(dir) {
      return execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: dir,
        encoding: 'utf8',
      }).trim();
    },

    createService() {
      fx.service = createWorkflowBoardService({
        stateGraph: fx.sg,
        now: () => fx.now++,
        makeId: prefix => `${prefix}-${++fx.idSeq}`,
        projectRoot: fx.tmpDir,
        proxyManager: {
          requestFromChild: async (_child, _method, params) => ({
            content: [
              {
                type: 'text',
                text: params?.name === 'delegate_task' ? `started ${delegatedTaskId()}` : 'ok',
              },
            ],
          }),
          chatWsServer: {
            taskChatMap: new Map(),
          },
        },
        defaultPrincipal: humanPrincipal({
          transport: {
            channel: 'loopback',
          },
          label: 'local-human',
        }),
        worktreeOps: {
          isGitRepo: async () => true,
          provisionWorktree: async () => ({ ok: false }),
          runCommitReviewChecks: async () => ({
            jsdoc: {
              ok: true,
              detail: 'stub',
            },
            undocumented: {
              ok: true,
              detail: 'stub',
            },
            documentation: {
              ok: true,
              detail: 'stub',
            },
          }),
          reviewCardCommit: async args => {
            let refusal = auditRefusal(args.audit, args.revision);
            if (refusal) {
              return {
                ok: false,
                revalidate: true,
                reason: refusal,
              };
            }
            return {
              ok: true,
              committable: true,
              paths: [],
              leftOutside: [],
              approval: {
                targetBranch: args.targetBranch,
                paths: [],
                checks: args.reviewChecks,
              },
            };
          },
          verifyStoredCommitApproval: async () => null,
          preserveCardEvidence: async () => ({
            ok: true,
            dir: null,
            paths: [],
          }),
          commitWorktree: async () => ({
            ok: true,
            committed: true,
            sha: 'abc1234',
            paths: [],
          }),
          mergeWorktree: async () => ({
            ok: true,
            merged: true,
          }),
          removeWorktree: async () => ({
            ok: true,
          }),
          reapOrphanWorktrees: async () => [],
          branchAheadOfBase: async () => ({
            ok: true,
            count: 1,
          }),
        },
        probeReleaseGate: () => ({
          available: true,
          hasDiff: false,
          hygiene: true,
        }),
        probeReleaseTests: async () => ({
          available: false,
        }),
      });
      fx.service.updateWorkflowBoard({
        mode: 'autonomous',
        automation: {
          publishMode: 'after_audit',
          recovery: 'auto',
          returnWake: 'auto',
        },
      }, {
        gatedBy: 'board.control',
      });
    },

    plantCard(id, {
      columnId = 'in-progress',
      metadata = {},
    } = {}) {
      fx.service.createOrUpdateCard({
        id,
        title: `Card ${id}`,
        body: 'Work item.',
        columnId: 'in-progress',
        projectId: 'agent-portal',
        domain: 'backend',
        owner: 'orchestrator',
        acceptanceCriteria: ['Done'],
        actor: 'test',
      });
      let card = fx.service.getCard(id);
      fx.sg.commit([
        {
          op: 'set',
          path: `workflowCards/${id}`,
          value: {
            ...card,
            columnId,
            lifecycle: 'idle',
            metadata: {
              ...card.metadata,
              ...metadata,
            },
          },
        },
      ], 'test:plant-card');
    },

    plantRun(cardId, runId, {
      status = 'running',
      taskIds = [],
      startedAt = 0,
      updatedAt = 0,
      stage = null,
      routing = null,
    } = {}) {
      fx.sg.commit([
        {
          op: 'set',
          path: `workflowRuns/${runId}`,
          value: {
            schema: 'workflow-run/v1',
            id: runId,
            boardId: DEFAULT_WORKFLOW_BOARD_ID,
            cardId,
            status,
            taskIds,
            startedAt,
            updatedAt,
            leaseOwner: 'backend-engineer',
            ...(stage ? {
              roleRouting: {
                stage,
              },
            } : {}),
            ...(routing ? {
              routing,
            } : {}),
          },
        },
      ], 'test:plant-run');
    },

    plantAuditedCard(id, wtPath) {
      fx.plantCard(id, {
        metadata: {},
      });
      fx.initRepo(wtPath);
      let baseSha = fx.headOf(wtPath);
      let card = fx.service.getCard(id);
      fx.sg.commit([
        {
          op: 'set',
          path: `workflowCards/${id}`,
          value: {
            ...card,
            columnId: 'quality-audit',
            metadata: {
              ...card.metadata,
              executedByAgents: ['backend-engineer'],
              worktree: {
                path: wtPath,
                branch: `agent-portal/${id}`,
                baseRef: 'main',
                baseSha,
                repoRoot: fx.tmpDir,
              },
            },
          },
        },
        {
          op: 'set',
          path: `workflowRuns/run-${id}`,
          value: {
            schema: 'workflow-run/v1',
            id: `run-${id}`,
            boardId: DEFAULT_WORKFLOW_BOARD_ID,
            cardId: id,
            status: 'completed',
            taskIds: [`task-${id}`],
            startedAt: 900,
            updatedAt: 950,
            completedAt: 950,
            leaseOwner: 'code-reviewer',
          },
        },
      ], 'test:plant-audited');
      fx.plantBoardPass(id, null);
    },

    plantBoardPass(id, artifactRevision) {
      fx.sg.commit([
        {
          op: 'set',
          path: `workflowChecks/${id}`,
          value: {
            schema: 'workflow-checks/v1',
            cardId: id,
            checks: {
              audit: {
                status: 'passed',
                signedBy: 'code-reviewer',
                artifactRevision,
                at: fx.now,
              },
            },
            updatedAt: fx.now,
            updatedBy: 'test',
          },
        },
      ], 'test:plant-pass');
    },

    runtimeTasks(entries) {
      return new Map(entries.map(entry => [
        entry.id,
        {
          status: 'running',
          ...entry,
        },
      ]));
    },

    deadPid() {
      return spawnSync(process.execPath, ['-e', '0']).pid;
    },

    reconcile(tasks, options = {}) {
      return fx.service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, tasks, options);
    },

    drive() {
      return fx.reconcile(new Map(), {
        drive: true,
      });
    },

    runOf(id) {
      return fx.sg.get(`workflowRuns/${id}`);
    },
  };

  return fx;
}
