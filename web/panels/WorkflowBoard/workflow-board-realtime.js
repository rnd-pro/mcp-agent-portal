const FULL_RELOAD_KEYS = new Set([
  'workflowBoards',
  'workflowCards',
  'workflowRuns',
  'workflowLeases',
  'workflowTransitions',
]);

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function collectionValues(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return Object.values(value);
  return [];
}

function normalizeText(value) {
  return String(value ?? '').trim();
}

function entityRefs(value = {}) {
  return value.entityRefs || value.entity_refs || value.refs || {};
}

function entityProjectId(value = {}) {
  return normalizeText(value.projectId || value.project_id || entityRefs(value).projectId || entityRefs(value).project_id);
}

function entityGoalId(value = {}) {
  return normalizeText(value.goalId || value.goal_id || entityRefs(value).goalId || entityRefs(value).goal_id);
}

function entityChatId(value = {}) {
  return normalizeText(value.chatId || value.chat_id || entityRefs(value).chatId || entityRefs(value).chat_id);
}

function entityBoardId(value = {}) {
  return normalizeText(value.boardId || value.board_id || value.workflowBoardId || value.workflow_board_id);
}

function entityCardId(value = {}) {
  return normalizeText(value.cardId || value.card_id || value.workflowCardId || value.workflow_card_id);
}

function entityId(value = {}) {
  return normalizeText(value.id || value.key);
}

function boardIds(board = {}) {
  return new Set([
    normalizeText(board.boardId),
    normalizeText(board.id),
  ].filter(Boolean));
}

function boardCardIds(board = {}) {
  return new Set(asArray(board.cards).map(card => normalizeText(card?.id)).filter(Boolean));
}

function boardCardsById(board = {}) {
  return new Map(asArray(board.cards)
    .map(card => [normalizeText(card?.id), card])
    .filter(([id]) => Boolean(id)));
}

function boardVisibleCardIds(board = {}, scope = {}) {
  let goalId = normalizeText(scope.goalId);
  let chatId = normalizeText(scope.chatId);
  return new Set(asArray(board.cards)
    .filter(card => !goalId || entityGoalId(card) === goalId)
    .filter(card => !chatId || entityChatId(card) === chatId)
    .map(card => normalizeText(card?.id))
    .filter(Boolean));
}

function scopeAllowsEntity(value = {}, scope = {}) {
  let projectId = normalizeText(scope.projectId);
  let goalId = normalizeText(scope.goalId);
  let chatId = normalizeText(scope.chatId);
  let valueProjectId = entityProjectId(value);
  let valueGoalId = entityGoalId(value);
  let valueChatId = entityChatId(value);
  if (projectId && valueProjectId && valueProjectId !== projectId) return false;
  if (goalId && valueGoalId && valueGoalId !== goalId) return false;
  if (chatId && valueChatId && valueChatId !== chatId) return false;
  return true;
}

function entityMatchesBoard(value = {}, board = {}, scope = {}) {
  if (!scopeAllowsEntity(value, scope)) return false;
  let ids = boardIds(board);
  let valueBoardId = entityBoardId(value);
  if (valueBoardId && ids.size && !ids.has(valueBoardId)) return false;
  let cardId = entityCardId(value);
  if (cardId && boardCardIds(board).has(cardId)) return true;
  if (valueBoardId && ids.has(valueBoardId)) return true;
  let projectId = normalizeText(scope.projectId || board.projectId);
  return Boolean(projectId && entityProjectId(value) === projectId);
}

function boardCardMissingFromCollection(value, board = {}, scope = {}) {
  let collectionIds = new Set(collectionValues(value).map(item => normalizeText(item?.id)).filter(Boolean));
  for (let card of asArray(board.cards)) {
    let id = normalizeText(card?.id);
    if (!id) continue;
    if (!scopeAllowsEntity(card, scope)) continue;
    if (!collectionIds.has(id)) return true;
  }
  return false;
}

function boardMissingFromCollection(value, board = {}) {
  let ids = boardIds(board);
  if (!ids.size) return false;
  let collectionIds = new Set(collectionValues(value)
    .map(item => normalizeText(item?.id || item?.boardId || item?.board_id))
    .filter(Boolean));
  return collectionIds.size > 0 && ![...ids].some(id => collectionIds.has(id));
}

function boardLeaseMissingFromCollection(value, board = {}, scope = {}) {
  let leases = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  for (let card of asArray(board.cards)) {
    let id = normalizeText(card?.id);
    if (!id || !card.lease || !scopeAllowsEntity(card, scope)) continue;
    if (!leases[id]) return true;
  }
  return false;
}

function isWorkflowRuntimeTask(task = {}) {
  return normalizeText(task.kind) === 'workflow-runtime-task'
    || Boolean(task.workflowBoardId || task.workflow_board_id)
    || Boolean(task.workflowCardId || task.workflow_card_id)
    || Boolean(task.workflowRunId || task.workflow_run_id);
}

function taskDecision(value, board = {}, scope = {}) {
  let visibleCardIds = boardVisibleCardIds(board, scope);
  let allCardIds = boardCardIds(board);
  let ids = boardIds(board);
  let sawStatusTask = false;
  for (let task of collectionValues(value)) {
    if (!isWorkflowRuntimeTask(task) || !scopeAllowsEntity(task, scope)) continue;
    let taskBoardId = entityBoardId(task);
    if (taskBoardId && ids.size && !ids.has(taskBoardId)) continue;
    let cardId = entityCardId(task);
    if (cardId && visibleCardIds.has(cardId)) {
      sawStatusTask = true;
      continue;
    }
    if (cardId && allCardIds.has(cardId)) continue;
    if (taskBoardId && ids.has(taskBoardId)) return 'full';
    if (entityProjectId(task) && normalizeText(scope.projectId) === entityProjectId(task)) return 'full';
  }
  return sawStatusTask ? 'status' : 'skip';
}

function versionOf(value = {}) {
  let version = Number(value.version ?? value.boardVersion ?? value.board_version ?? value.cardVersion ?? value.card_version);
  return Number.isFinite(version) ? version : null;
}

function versionIsCurrentOrStale(remote = {}, local = {}) {
  let remoteVersion = versionOf(remote);
  let localVersion = versionOf(local);
  return remoteVersion !== null && localVersion !== null && remoteVersion <= localVersion;
}

function boardCollectionDecision(value, board = {}) {
  if (boardMissingFromCollection(value, board)) return 'full';
  for (let item of collectionValues(value)) {
    let id = normalizeText(item?.id || item?.boardId || item?.board_id);
    if (!id || !boardIds(board).has(id)) continue;
    if (!versionIsCurrentOrStale(item, board)) return 'full';
  }
  return 'skip';
}

function cardCollectionDecision(value, board = {}, scope = {}) {
  if (boardCardMissingFromCollection(value, board, scope)) return 'full';
  let cardsById = boardCardsById(board);
  for (let item of collectionValues(value)) {
    if (!entityMatchesBoard(item, board, scope)) continue;
    let id = entityCardId(item) || entityId(item);
    let local = cardsById.get(id);
    if (!local || !versionIsCurrentOrStale(item, local)) return 'full';
  }
  return 'skip';
}

function fullReloadCollectionDecision(key, value, board = {}, scope = {}) {
  if (key === 'workflowBoards') return boardCollectionDecision(value, board);
  if (key === 'workflowCards') return cardCollectionDecision(value, board, scope);
  if (key === 'workflowLeases' && boardLeaseMissingFromCollection(value, board, scope)) return 'full';
  return collectionValues(value).some(item => entityMatchesBoard(item, board, scope)) ? 'full' : 'skip';
}

/**
 * @param {{key?: string, value?: Record<string, any>, board?: Record<string, any>|null, scope?: Record<string, any>, ops?: Record<string, any>[]|null}} [options]
 * @returns {string}
 */
export function decideWorkflowBoardRealtimeRefresh({ key = '', value = {}, board = null, scope = {}, ops = null } = {}) {
  if (!board) return FULL_RELOAD_KEYS.has(key) ? 'full' : 'skip';
  // A snapshot or collection replacement still requires the full comparison.
  // A single run must not inherit relevance from another project's unchanged run.
  if (ops && (key === 'workflowRuns' || key === 'workflowTransitions')) {
    let changes = ops.filter(op => op.path.split('/')[0] === key);
    if (changes.some(op => op.op === 'delete' || op.op === 'del')) return 'full';
    if (changes.length && changes.every(op => op.path.includes('/'))) {
      value = changes.map(op => value[op.path.split('/')[1]]).filter(Boolean);
    }
  }
  if (key === 'tasks') return taskDecision(value, board, scope);
  if (FULL_RELOAD_KEYS.has(key)) return fullReloadCollectionDecision(key, value, board, scope);
  return 'skip';
}
