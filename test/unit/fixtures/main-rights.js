// The main_rights tool on a temporary board: MAIN's verified context, stubbed server functions and the caller rows.
import { createBoardHarness } from './orchestration-board.js';
import { handleMainRightsTool } from '../../../src/node/proxy/main-rights-tools.js';
import { resetPendingPreviews } from '../../../src/node/main-rights/main-rights-service.js';

export const MAIN_CALLER = Object.freeze({
  type: 'agent_run',
  name: 'orchestrator',
  taskId: 'task-main',
  runId: 'run-main',
  main: true,
});

const OTHER_RUN = Object.freeze({
  type: 'agent_run',
  name: 'backend-engineer',
  taskId: 'task-agent',
  runId: 'run-agent',
  main: false,
});

const NO_RUN = Object.freeze({
  taskId: null,
  runId: null,
  main: false,
});

/** Every caller that is not the live MAIN run. */
export const REFUSED_CALLERS = Object.freeze([
  ['a project orchestrator', { ...OTHER_RUN, name: 'orchestrator' }],
  ['a worker', OTHER_RUN],
  ['a run merely named main', { ...OTHER_RUN, name: 'main' }],
  ['a MAIN run that has ended', { ...MAIN_CALLER, runId: null, main: false }],
  ['an unidentified caller', { ...NO_RUN, type: 'unidentified', name: 'unidentified' }],
  ['a local tool', { ...NO_RUN, type: 'local_tool', name: 'cli' }],
  ['an owner page', { ...NO_RUN, type: 'owner_page', name: 'owner' }],
]);

export function contextOf(caller) {
  return {
    caller,
    freshCaller: () => caller,
    verifiedSlug: caller.name,
    verifiedTaskId: caller.taskId,
  };
}

/**
 * @param {object} [runtime] stubs of the server functions the rights use
 */
export function createRightsHarness(runtime = {}) {
  let board = createBoardHarness();
  resetPendingPreviews();
  let stubs = {
    boardService: async () => board.service,
    publication: () => null,
    ...runtime,
  };

  async function call(args, context = contextOf(MAIN_CALLER)) {
    let result = await handleMainRightsTool(board.sg, args, context, stubs);
    return JSON.parse(result.content[0].text);
  }

  async function applied(change, context) {
    let preview = await call({ action: 'preview', ...change }, context);
    if (!preview.ok) return preview;
    return call({ action: 'apply', previewId: preview.previewId }, context);
  }

  // In the order they were written: rows of the same millisecond have no order by time.
  function rows() {
    return Object.values(board.sg.get('workflowTransitions') ?? {})
      .filter(event => event.eventType === 'caller.action')
      .map(event => event.records?.[0] ?? event.sideEffects?.[0])
      .filter(row => row.action.startsWith('main_right.'));
  }

  async function close() {
    resetPendingPreviews();
    await board.close();
    board.remove();
  }

  return {
    ...board,
    stubs,
    call,
    applied,
    undo: (recordId, context) => call({ action: 'undo', recordId }, context),
    rows,
    rowKeys: () => rows().map(row => `${row.action}:${row.result}`),
    close,
  };
}
