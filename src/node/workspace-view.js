import { isDeepStrictEqual } from 'node:util';
import { DEFAULT_WORKFLOW_BOARD_ID } from '../iso/workflow-board.js';
import { isInternalOperationCard } from '../iso/workflow-board-overview.js';
import { lowDiskWatch } from './low-disk.js';
import { projectTabSummary } from './project-tab-summary.js';
import { createWorkflowBoardService } from './workflow-board-service.js';

const COUNTS = new Set(['workflowBoards', 'workflowCards', 'workflowRuns', 'projects']);
const FILTERS = new Set(['boardId', 'projectId', 'goalId', 'chatId', 'mode', 'scope']);
const ID = /^[\w.:-]{1,180}$/;

function filtersFor(params) {
  if (params?.view !== 'workspace') throw new Error('Expected a workspace view.');
  let filters = {};
  for (let [key, value] of Object.entries(params)) {
    if (key === 'view' || (key === 'board' && typeof value === 'boolean')) continue;
    if (!params.board || !FILTERS.has(key) || typeof value !== 'string' || !ID.test(value)
      || ['__proto__', 'constructor', 'prototype'].includes(value)) {
      throw new Error('Invalid workspace filter.');
    }
    filters[key] = value;
  }
  if (!params.board) return null;
  if (filters.scope && filters.scope !== (filters.projectId ? 'project' : 'home')) {
    throw new Error('Workspace scope must match the project.');
  }
  return { boardId: DEFAULT_WORKFLOW_BOARD_ID, ...filters };
}

// Keep membership, not references to live records. The graph has already applied moves and removals
// by the time a commit listener runs. All siblings of a visible root contribute to its rollup.
function boardMembership(graph, filters, queued) {
  let { boardId, projectId, goalId, chatId } = filters;
  let onBoard = card => card?.boardId === boardId && !isInternalOperationCard(card);
  let belongs = card => onBoard(card) && (!projectId || projectId === card.projectId);
  let matches = card => belongs(card) && (!goalId || card.entityRefs?.goalId === goalId)
    && (!chatId || card.entityRefs?.chatId === chatId);
  let card = id => graph.get(`workflowCards/${id}`);
  let rules = {
    // Priority inheritance and position depend on the entire admission queue, across projects.
    workflowCards: queued ? onBoard : belongs,
    workflowRuns: record => matches(card(record?.cardId)),
    workflowTransitions: record => matches(card(record?.cardId)),
    workflowQueueEntries: record => record?.boardId === boardId,
    projectOrchestrators: record => record && (!projectId || record.projectId === projectId),
  };
  let previous = new Map();
  for (let [name, includes] of Object.entries(rules)) {
    let ids = new Set();
    for (let [id, record] of Object.entries(graph.get(name) || {})) {
      if (includes(record)) ids.add(id);
    }
    previous.set(name, ids);
  }
  return ([name, id]) => {
    if (name === 'workflowBoards' || name === 'workflowQueueCursor') return !id || id === boardId;
    if (name === 'workflowChecks' || name === 'workflowLeases') return !id || matches(card(id));
    if (!previous.has(name)) return false;
    return !id || previous.get(name).has(id) || rules[name](graph.get(`${name}/${id}`));
  };
}

// Only an already authorized workspace can be opened by the mux. No command flags or graph paths
// are part of its read contract. A subscription and its first snapshot are installed synchronously.
/**
 * @param {{graph: Record<string, any>, proxy: Record<string, any>, params: Record<string, any>, publish: Function, fail: Function}} source
 * @returns {() => void}
 */
export function workspaceView({ graph, proxy, params, publish, fail }) {
  let filters = filtersFor(params);
  let service = filters && createWorkflowBoardService({
    stateGraph: graph, projectRoot: proxy?.projectRoot, projectionOnly: true,
  });
  let intersects;
  let snapshot;
  let closed = false;

  function dispose() {
    closed = true;
    graph.off('commit', update);
    stopLowDisk?.();
  }

  function update(change) {
    if (closed) return;
    try {
      let paths = change?.ops.map(op => op.path.split('/'));
      let countChange = !paths || paths.some(([name]) => COUNTS.has(name));
      let boardChange = filters && (!paths || paths.some(intersects));
      if (!countChange && !boardChange) return;

      let next = { ...snapshot };
      if (countChange) next.counts = projectTabSummary(graph);
      if (boardChange) {
        // Detach the wire value, including nested metadata, from later in-place graph operations.
        next.board = JSON.parse(JSON.stringify(service.getWorkspaceBoard(filters)));
        intersects = boardMembership(graph, filters, next.board.queue.depth > 0);
      }
      if (snapshot && isDeepStrictEqual(snapshot, next)) return;
      snapshot = next;
      publish(snapshot);
    } catch (error) {
      dispose();
      fail(error);
    }
  }

  graph.on('commit', update);
  let stopLowDisk = filters && lowDiskWatch.follow(() => update());
  update();
  return dispose;
}
