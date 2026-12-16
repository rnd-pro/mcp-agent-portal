import fs from 'node:fs';
import { StateGraph } from '../../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../../src/node/server/principal.js';

/**
 * Opens an autonomous workflow board on a fresh state graph with a stepping clock and stubbed worktree and release
 * probes.
 * @param {string} dataDir state graph directory of the test
 * @param {object} [options]
 * @param {(args: object) => void} [options.onDelegate] called with the arguments of each delegate_task request
 * @returns {{sg: StateGraph, service: object, clock: {now: number}}}
 */
export function openTestBoard(dataDir, { onDelegate = () => {} } = {}) {
  let clock = {
    now: 1000,
  };
  let idSeq = 0;
  let sg = new StateGraph({
    dataDir,
  });
  let service = createWorkflowBoardService({
    stateGraph: sg,
    now: () => clock.now++,
    makeId: prefix => `${prefix}-${++idSeq}`,
    projectRoot: dataDir,
    proxyManager: {
      requestFromChild: async (server, method, params) => {
        if (params?.name === 'delegate_task') onDelegate(params.arguments);
        return {
          content: [
            {
              type: 'text',
              text: 'ok',
            },
          ],
        };
      },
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
      isGitRepo: async () => false,
      provisionWorktree: async () => ({
        ok: false,
      }),
      preserveCardEvidence: async () => ({
        ok: true,
        dir: null,
        paths: [],
      }),
      removeWorktree: async () => ({
        ok: true,
      }),
      reapOrphanWorktrees: async () => [],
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
  service.updateWorkflowBoard({
    mode: 'autonomous',
  }, {
    gatedBy: 'board.control',
  });
  return {
    sg,
    service,
    clock,
  };
}

/**
 * Creates a backend work card in the given column.
 * @param {object} service workflow board service from openTestBoard
 * @param {string} id card id
 * @param {string} columnId column to place the card in
 * @param {string} [owner] card owner
 * @returns {void}
 */
export function plantCard(service, id, columnId, owner = 'executor') {
  service.createOrUpdateCard({
    id,
    title: `Card ${id}`,
    body: 'Work item.',
    columnId,
    projectId: 'agent-portal',
    domain: 'backend',
    owner,
    acceptanceCriteria: [
      'Done',
    ],
    actor: 'test',
  });
}

/**
 * Flushes the board's state graph and removes the test's temporary directory.
 * @param {{sg: StateGraph}} board board returned by openTestBoard
 * @param {string} tmpDir temporary directory to remove
 * @returns {Promise<void>}
 */
export async function closeTestBoard(board, tmpDir) {
  await board.sg.flushChatWrites();
  board.sg.flush();
  fs.rmSync(tmpDir, {
    recursive: true,
    force: true,
  });
}
