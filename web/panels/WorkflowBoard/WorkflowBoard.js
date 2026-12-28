import { normalizeChecklistLoop } from '../../../src/iso/workflow-checklist.js';
import { Symbiote } from '@symbiotejs/symbiote';
import { WbColumnHeader } from './WorkflowBoardItems.js';
import { getRoute, navigate, parseQuery } from 'symbiote-ui/layout';
import { sharedUiStyles as cssShared } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/canvas';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/board';
import { state as dashState, events as dashEvents } from '../../dashboard-state.js';
import { hasMainReturn } from '../../common/main-return.js';
import { stateSync } from '../../state-sync.js';
import { persistUiValue, readUiValue } from '../../common/ui-state.js';
import {
  archivedBoardProjects,
  isBoardCardVisible,
  nextBoardVisibilityChange,
  normalizeBoardVisibility,
  parentsOfUnfinishedWork,
} from './workflow-board-visibility.js';
import { followWorkspace, portalCycle } from '../../services/portal-client.js';
import { createQuotaReset } from '../../services/monitoring-sources.js';
import {
  workspaceBoardParams,
  fetchWorkflowBoardProjection,
  fetchWorkflowBoard,
  controlWorkflowCard,
  controlWorkflowBoard,
  deleteWorkflowCard,
  getAdjacentColumn,
  importWorkflowWorkItems,
  normalizeWorkflowBoardPayload,
  orchestrateWorkflowCard,
  reconcileWorkflowRecovery,
  requestWorkflowTransition,
  updateWorkflowBoardAutomation,
  updateWorkflowColumn,
  openMainSession,
  addParallelStage,
} from '../../services/workflow-board.js';
import {
  buildWorkflowBoardCanvasGraphModel,
  buildWorkflowBoardGraphModel,
  summarizeWorkflowBoardGraphModel,
} from '../../services/board-graph.js';
import { isDiscussionCard } from '../../../src/iso/workflow-board.js';
import { missingCliText } from '../../services/board-notification-source.js';
import { fetchAgentCatalog, agentCatalogSnapshot } from '../../services/agent-catalog.js';
import template from './WorkflowBoard.tpl.js';
import cssLocal from './WorkflowBoard.css.js';
import { boardWorkspace, selectionEvents, selectionScope, setWorkflowBoardSelection, workspaceIdOf } from './workflow-board-selection.js';
import { boardLoadChips, boardQuotaChip } from './workflow-card-overview.js';
import { watchTrackerQueue } from './workflow-board-tracker.js';
import { openChat } from '../../common/open-chat.js';
import { tPortal } from '../../common/localization.js';
import { projectName } from '../../common/project-name.js';
import { openResourcePolicy } from '../../common/open-resource-policy.js';
import { lowDiskText } from '../../services/low-disk-notice.js';
import { latestRun, agentName, isCardActive } from './workflow-card-telemetry.js';
import {
  cardFooterChips,
  cardMetaChips,
  deriveCardTicker,
  effectiveColumnAutomation,
  localizedColumnTitle,
  localizeWorkflowEnum,
  workflowCardDisplayTitle,
} from './workflow-card-presentation.js';
import {
  buildWorkflowBoardProjectionFromContext,
  createWorkflowBoardRenderContext,
  workflowBoardGraphTopologySignature,
  workflowBoardRenderScopeKey,
} from './workflow-board-render-context.js';
import { decideWorkflowBoardRealtimeRefresh } from './workflow-board-realtime.js';
import { createLatest, loadInto, scopeKey } from '../../common/request-scope.js';
import { createHiddenRefresh } from '../../common/hidden-refresh.js';

const DEFAULT_SCOPE = 'home';
const BOARD_VIEWS = new Set(['kanban', 'graph']);
const FALLBACK_REFRESH_INTERVAL_MS = 60_000;
const REALTIME_DEBOUNCE_MS = 200;
const REALTIME_STATE_KEYS = ['workflowBoards', 'workflowCards', 'workflowRuns', 'workflowLeases', 'workflowTransitions', 'tasks'];
const LAUNCH_COLUMNS = new Set(['ideas', 'backlog']);
const ACTIVE_CONTROL_COLUMNS = new Set(['ready', 'in-progress', 'quality-audit', 'commit-publish']);
const RESUMABLE_BOARD_MODES = new Set(['paused', 'draining', 'stopped', 'maintenance', 'recovery_only']);
const BOARD_CONTROL_BUTTONS = {
  pause: 'pauseBoardBtn',
  resume: 'resumeBoardBtn',
  drain: 'drainBoardBtn',
  stop: 'stopBoardBtn',
};
const BOARD_MODE_VARIANTS = {
  autonomous: 'success',
  armed: 'warning',
  manual: 'info',
  maintenance: 'warning',
  passive: 'info',
  paused: 'info',
  draining: 'warning',
  stopped: 'error',
  recovery_only: 'warning',
};

function normalizeText(value, fallback = '') {
  let text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text || fallback;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function formatLabel(value) {
  let text = normalizeText(value);
  if (!text) return '';
  return text
    .split(/[-_:/]+/)
    .filter(Boolean)
    .map(part => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(' ');
}

// UI-chrome enum localization is shared with the card-presentation module (single vocabulary).
const tEnum = localizeWorkflowEnum;

function formatMode(value) {
  return tEnum(value || 'passive');
}

function formatDateTime(value) {
  if (!value) return '';
  let date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function eventTimestamp(event = {}) {
  return event.timestamp || event.createdAt || event.updatedAt || '';
}

function cardHasActiveRun(card = {}) {
  return isCardActive(card);
}

/**
 * The load scope of a board: its project, its workspace tab and the filters that pick its cards.
 * @param {{ scope: string, projectId: string, boardId: string, mode: string, goalId: string, chatId: string }} filters
 * @param {string} [workspaceId]
 * @returns {import('../../common/request-scope.js').RequestScope}
 */
function boardRequestScope(filters, workspaceId = '') {
  return {
    project: filters.projectId || 'global',
    tab: workspaceId || 'standalone',
    panel: 'workflow-board',
    operation: `board:${JSON.stringify([
      filters.scope,
      filters.boardId,
      filters.mode,
      filters.goalId,
      filters.chatId,
    ])}`,
  };
}

function errorMessage(error) {
  return error?.message || String(error);
}

function eventDetail(board, card, extra = {}) {
  return {
    board,
    boardId: board?.boardId || board?.id || '',
    card,
    cardId: card?.id || '',
    columnId: card?.columnId || '',
    ...extra,
  };
}

/**
 * The workflow board panel: columns, cards and the tracker queue status.
 */
export class WorkflowBoard extends Symbiote {
  static get observedAttributes() {
    return ['scope', 'project-id', 'board-id', 'mode'];
  }

  init$ = {
    modeLabel: formatMode('passive'),
    scopeLabel: tPortal('workflow.scope.home'),
    loadChips: [],
    boardHistoryRows: [],
  };

  #board = null;
  #selectedCardId = '';
  #activeView = 'kanban';
  #visibility = normalizeBoardVisibility(readUiValue(
    'ui/workflowBoardVisibility', 'pg-workflow-board-visibility', 'active',
  ));
  #loads = createLatest();
  #latestLoad = null;
  #workspaceFeed = null;
  #resetQuota = createQuotaReset(() => this.#renderLoadStrip());
  // The scope key of the board on screen; a status projection or a failed refresh is matched against it.
  #boardKey = '';
  #boardValidator = null;
  // Cards with an action request in flight: busy on the board, their actions disabled.
  #pendingCardIds = new Set();
  #applyingAttributes = false;
  #routeSyncHandler = null;
  #stopTrackerWatch = null;
  #fallbackRefreshTimer = null;
  #fallbackConnected = false;
  #hiddenRefresh = createHiddenRefresh(() => {
    if (this.isConnected) this.loadBoard({ silent: true, reason: 'shown-sync' });
  });
  #focusSyncHandler = null;
  #visibilitySyncHandler = null;
  #realtimeUnsubscribers = [];
  #realtimeRefreshTimer = null;
  #realtimeRefreshMode = '';
  #statusAbortController = null;
  #visibilityTimer = null;
  #renderContext = null;
  #renderContextBoard = null;
  #renderContextArchives = '';
  #renderContextDeadline = null;
  #renderContextScopeKey = '';
  // Lazily-built graph/canvas model cache. Kept keyed on a cheap topology signature so a graph-view
  // re-render (or a switch back to graph without a data change) reuses the built models instead of
  // rebuilding. Kanban-view renders never touch this — the builders only run inside #renderGraph,
  // which #render calls only when #activeView === 'graph'.
  #graphRenderCache = null;
  // Instrumentation: how many times the (expensive) graph/canvas builders have actually run. A test
  // can read graphBuildCount to prove a kanban-view render did not invoke the builders.
  #graphBuildCount = 0;
  // Per-column header memoization: the same DOM node is returned while the column's rendered config
  // is unchanged, so the board's keyed reconciliation never rebuilds a header (or tears down its
  // open settings popover) on a silent refresh. Keyed by column id → { key, element, stale }.
  #columnHeaderCache = new Map();
  #columnHeaderRevision = 0;
  // One stable closure across setBoard calls — a fresh closure per render would read as a changed
  // renderer and force header rebuilds even when nothing changed.
  #renderColumnHeaderBound = (column) => this.#memoizedColumnHeader(column);
  // A related card of another project is on Global, where every project's cards are.
  #selectRequestHandler = (event) => {
    if ((event.detail?.scope ?? null) !== selectionScope(this)) return;
    let cardId = event.detail?.cardId;
    if (this.selectCard(cardId) || !this.#board?.projectId) return;
    navigate('workflow-board', '', { project: null, card: cardId });
  };
  #routeCardKey = '';
  // Project names arrive with the project list; card chips and the scope label show them.
  #projectNamesHandler = () => {
    this.#invalidateRenderContext();
    if (!this.#board || this.#hiddenRefresh.postpone() || (portalCycle && document.hidden)) return;
    this.#renderVisibilityChange('project-archive-change');
  };

  initCallback() {
    this.#localizeChrome();
    this.ref.pauseBoardBtn.onclick = () => this.controlBoard('pause');
    this.ref.resumeBoardBtn.onclick = () => this.controlBoard('resume');
    this.ref.drainBoardBtn.onclick = () => this.controlBoard('drain');
    this.ref.stopBoardBtn.onclick = () => this.controlBoard('stop');
    this.ref.importBtn.onclick = () => this.importWorkItems();
    this.ref.reconcileBtn.onclick = () => this.reconcileRecovery();
    this.ref.mainSession.append(document.createTextNode(tPortal('workflow.main')));
    this.ref.mainSession.onclick = () => this.#withBusyControl(this.ref.mainSession, async () => {
      try {
        let { chatId } = await openMainSession();
        openChat(chatId);
      } catch (error) {
        this.#setBanner('error', errorMessage(error));
      }
    });
    this.ref.policyBtn.onclick = () => openResourcePolicy(this.#board?.projectId);
    this.ref.saveBoardSettingsBtn.onclick = () => this.saveBoardSettings();
    this.ref.boardView.addEventListener('sn-board-card-select', (event) => this.#onBoardCardSelect(event));
    this.ref.boardView.addEventListener('sn-board-card-action', (event) => this.#onBoardCardAction(event));
    this.ref.boardView.addEventListener('sn-board-card-drop', (event) => this.#onBoardCardDrop(event));
    this.ref.boardView.addEventListener('click', (event) => this.#onBoardHeaderClick(event));
    this.ref.boardView.addEventListener('wb-add-parallel-stage', (event) => this.#onAddParallelStage(event));
    this.ref.visibilitySelect.value = this.#visibility;
    this.ref.visibilitySelect.onchange = () => {
      this.#setVisibility(this.ref.visibilitySelect.value);
      this.#renderVisibilityChange('visibility-change');
    };
    this.ref.kanbanViewBtn.onclick = () => this.setView('kanban');
    this.ref.graphViewBtn.onclick = () => this.setView('graph');
    this.ref.graphFitBtn.onclick = () => this.#fitGraph();
    this.ref.graphCanvas.addEventListener('file-selected', (event) => {
      let node = this.#graphRenderCache?.graphModel.nodes.find(item => item.id === event.detail?.path);
      if (node?.params.cardId) this.selectCard(node.params.cardId);
    });
    this.#syncViewControls();
    this.ref.region.setAttribute('retry-text', tPortal('text.retry'));
    this.ref.region.addEventListener('async-state-retry', () => this.loadBoard({ reason: 'retry' }));
    this.#routeSyncHandler = () => {
      // The first board can receive hashchange before the router suspends its workspace.
      let workspace = boardWorkspace(this, location.hash);
      if (workspace?.ownsRoute === false) return;
      // Reusing a mounted board must not cancel catch-up for changes received while hidden.
      if (workspace && this.#canReuseBoard()) {
        this.#syncRouteCard();
        return;
      }
      if (!this.#hiddenRefresh.postpone()) this.loadBoard({ reason: 'route-change' });
    };
    globalThis.addEventListener?.('hashchange', this.#routeSyncHandler);
    this.#focusSyncHandler = () => {
      if (!this.#hiddenRefresh.postpone()) this.loadBoard({ silent: true, reason: 'focus-sync' });
    };
    this.#visibilitySyncHandler = () => {
      if (globalThis.document?.hidden) {
        if (portalCycle) this.#stopWorkspace();
        return;
      }
      if (!this.#hiddenRefresh.postpone()) {
        if (this.#board) this.#renderVisibilityChange('visibility-sync');
        this.loadBoard({ silent: true, reason: 'visibility-sync' });
      }
    };
    globalThis.document?.addEventListener?.('visibilitychange', this.#visibilitySyncHandler);
    if (!portalCycle) {
      globalThis.addEventListener?.('focus', this.#focusSyncHandler);
      this.#subscribeRealtime();
      this.#startFallbackRefresh();
    }
    this.#stopTrackerWatch = watchTrackerQueue({
      badge: this.ref.trackerBadge,
      control: this.ref.trackerControl,
      onError: message => this.#setBanner('error', message),
    });
    selectionEvents.addEventListener('workflow-card-select-request', this.#selectRequestHandler);
    dashEvents.addEventListener('projects-history-updated', this.#projectNamesHandler);
    this.loadBoard();
  }

  // A layout move disconnects and reconnects the panel without a new initCallback, so teardown waits for destroy.
  destroyCallback() {
    globalThis.clearTimeout?.(this.#visibilityTimer);
    this.#resetQuota();
    this.#stopWorkspace();
    this.#stopTrackerWatch?.();
    this.#stopTrackerWatch = null;
    selectionEvents.removeEventListener('workflow-card-select-request', this.#selectRequestHandler);
    dashEvents.removeEventListener('projects-history-updated', this.#projectNamesHandler);
    this.#loads.dispose();
    this.#statusAbortController?.abort();
    this.#statusAbortController = null;
    if (this.#routeSyncHandler) {
      globalThis.removeEventListener?.('hashchange', this.#routeSyncHandler);
      this.#routeSyncHandler = null;
    }
    if (this.#focusSyncHandler) {
      globalThis.removeEventListener?.('focus', this.#focusSyncHandler);
      this.#focusSyncHandler = null;
    }
    if (this.#visibilitySyncHandler) {
      globalThis.document?.removeEventListener?.('visibilitychange', this.#visibilitySyncHandler);
      this.#visibilitySyncHandler = null;
    }
    if (this.#fallbackRefreshTimer) {
      globalThis.clearInterval?.(this.#fallbackRefreshTimer);
      this.#fallbackRefreshTimer = null;
    }
    for (let unsubscribe of this.#realtimeUnsubscribers) unsubscribe?.();
    this.#realtimeUnsubscribers = [];
    if (this.#realtimeRefreshTimer) {
      globalThis.clearTimeout?.(this.#realtimeRefreshTimer);
      this.#realtimeRefreshTimer = null;
    }
  }

  // A hidden workspace keeps its board; background refreshes wait until it is shown again.
  suspendLayout(context) {
    this.#hiddenRefresh.suspend(context);
    if (portalCycle && this.#hiddenRefresh.postpone()) this.#stopWorkspace();
  }

  resumeLayout(context) {
    this.#hiddenRefresh.resume(context);
    if (this.#board && context?.reason !== 'layout-move') {
      this.#renderVisibilityChange('workspace-resumed');
    }
  }

  attributeChangedCallback(name, oldValue, newValue) {
    super.attributeChangedCallback?.(name, oldValue, newValue);
    if (oldValue === newValue || this.#applyingAttributes || !this.isConnected) return;
    this.loadBoard({ reason: `attribute:${name}` });
  }

  setScope(options = {}) {
    this.#applyingAttributes = true;
    this.#setOptionalAttribute('scope', options.scope);
    this.#setOptionalAttribute('project-id', options.projectId);
    this.#setOptionalAttribute('board-id', options.boardId);
    this.#setOptionalAttribute('mode', options.mode);
    this.#applyingAttributes = false;
    if (this.isConnected) return this.loadBoard({ reason: 'set-scope' });
    return Promise.resolve(null);
  }

  setBoardData(payload = {}) {
    let filters = this.#scopeState();
    this.#board = normalizeWorkflowBoardPayload(payload, filters);
    this.#boardValidator = null;
    this.#boardKey = scopeKey(boardRequestScope(filters, workspaceIdOf(this)));
    this.ref.region.setAttribute('state', 'ready');
    this.#invalidateRenderContext();
    this.#ensureSelection();
    this.#render();
    this.#publishSelection('set-board-data', false);
    this.#dispatch('workflow-board-loaded', eventDetail(this.#board, this.#selectedCard()));
    return this.#board;
  }

  getBoard() {
    return this.#board;
  }

  getSelection() {
    let card = this.#selectedCard();
    return eventDetail(this.#board, card);
  }

  selectCard(cardId = '') {
    let id = normalizeText(cardId);
    if (!id || !this.#board?.cards?.some(card => card.id === id)) return null;
    this.#revealCard(id);
    this.#selectedCardId = id;
    this.#render();
    // The selected card stays in view beside the inspector, its actions included.
    this.ref.boardView.querySelector(`[data-sn-board-card-id="${CSS.escape(id)}"]`)?.scrollIntoView({
      block: 'nearest',
      inline: 'nearest',
    });
    let card = this.#selectedCard();
    this.#publishSelection('select-card');
    this.#dispatch('workflow-card-selected', eventDetail(this.#board, card));
    return card;
  }

  async loadBoard(options = {}) {
    let result = await this.#load(options);
    return result.status === 'stale' || result.status === 'failed' ? null : result.data;
  }

  #load(options = {}) {
    this.#hiddenRefresh.done();
    this.#latestLoad = this.#loadScope(options);
    return this.#latestLoad;
  }

  // A load superseded by a newer one (a realtime refresh right after an action) waits for the newest,
  // so an action reports what the board shows now.
  async #settledLoad(options = {}) {
    let load = this.#load(options);
    let result = await load;
    while (result.status === 'stale' && this.#latestLoad !== load) {
      load = this.#latestLoad;
      result = await load;
    }
    return result;
  }

  // Another scope clears the board before its first answer, so one project's cards never show under
  // another; a refresh of the same scope keeps the cards on screen and a failed refresh keeps them too.
  async #loadScope(options = {}) {
    let filters = this.#scopeState();
    let scope = boardRequestScope(filters, workspaceIdOf(this));
    let key = scopeKey(scope);
    this.#statusAbortController?.abort();
    let region = this.ref.region;
    region.setAttribute('failed-text', tPortal(key === this.#boardKey ? 'workflow.refreshFailed' : 'workflow.error.unavailable'));
    if (portalCycle) return this.#followBoard(filters, key, options.reason);
    let result = await loadInto(region, this.#loads, scope, async ({ signal }) => {
      let [board] = await Promise.all([
        fetchWorkflowBoard(filters, { signal }),
        // Agent identity (declared icon/color) rides along so chips render identity on first paint.
        fetchAgentCatalog().catch(() => null),
      ]);
      return board;
    }, {
      clear: () => this.#clearForScope(filters),
      apply: board => this.#showBoard(board, key, options.reason || 'load'),
      describeError: errorMessage,
    });
    if (result.status === 'failed') {
      this.#dispatch('workflow-board-error', {
        error: result.error,
        message: errorMessage(result.error),
        filters,
      });
    }
    return result;
  }

  #showBoard(board, key, reason) {
    this.#board = board;
    this.#boardKey = key;
    this.#invalidateRenderContext();
    this.#applyRouteCard();
    this.#ensureSelection();
    this.#render();
    let notify = () => {
      if (this.#board !== board || (portalCycle && this.#workspaceFeed?.key !== key)) return;
      this.#publishSelection(reason, false);
      this.#dispatch('workflow-board-loaded', {
        ...eventDetail(board, this.#selectedCard()), reason,
      });
    };
    // The tab strip may subscribe after the board. Wait for both consumers to install this transaction.
    if (portalCycle) queueMicrotask(notify);
    else notify();
  }

  #stopWorkspace() {
    let feed = this.#workspaceFeed;
    if (!feed) return;
    this.#workspaceFeed = null;
    // Keep a suspended view private without starting the loading indicator's minimum display timer.
    this.ref.region.hidden = true;
    feed.resolve({ status: 'stale' });
    feed.stop?.();
  }

  #followBoard(filters, key, reason) {
    if (this.#hiddenRefresh.postpone() || document.hidden) return { status: 'stale' };
    if (this.#workspaceFeed?.key === key && reason !== 'retry') {
      if (!this.#board) return this.#workspaceFeed.promise;
      this.#syncRouteCard();
      return { status: 'ready', data: this.#board };
    }
    this.#stopWorkspace();
    let region = this.ref.region;
    let feed = { key, ...Promise.withResolvers(), stop: null };
    this.#workspaceFeed = feed;
    let reset = () => {
      this.#routeCardKey = '';
      this.#clearForScope(filters);
      region.setAttribute('state', 'loading');
      region.hidden = false;
    };
    if (key !== this.#boardKey) reset();
    let onError = error => {
      if (this.#workspaceFeed !== feed) return;
      let message = errorMessage(error);
      region.setAttribute('state', 'failed');
      region.setAttribute('error-text', message);
      region.hidden = false;
      this.#dispatch('workflow-board-error', { error, message, filters });
      feed.resolve({ status: 'failed', error });
    };
    let receive = (snapshot, meta) => {
      if (this.#workspaceFeed !== feed) return;
      if (!snapshot) return reset();
      if (!meta.initial && meta.ops.every(op => op.type === 'counts')) return;
      if (!snapshot.board) return onError(new Error(tPortal('workflow.error.unavailable')));
      // Only the exact confirmed projection may keep its rendered board and inspector.
      if (meta.confirmed && meta.validator && meta.validator === this.#boardValidator && this.#boardKey === key) {
        this.#syncRouteCard();
      } else {
        let board = normalizeWorkflowBoardPayload({ projection: snapshot.board }, filters);
        this.#boardValidator = meta.validator ?? null;
        this.#showBoard(board, key, meta.initial ? 'load' : 'workspace');
      }
      region.setAttribute('state', 'ready');
      region.hidden = false;
      region.removeAttribute('error-text');
      feed.resolve({ status: 'ready', data: this.#board });
    };
    let cached = agentCatalogSnapshot();
    fetchAgentCatalog().then(catalog => {
      if (this.#workspaceFeed === feed && catalog !== cached && this.#board) this.#renderColumns();
    });
    feed.stop = followWorkspace(workspaceBoardParams(filters), receive, onError);
    return feed.promise;
  }

  #clearForScope(filters) {
    this.#board = null;
    this.#boardValidator = null;
    this.#boardKey = '';
    this.#selectedCardId = '';
    this.#invalidateRenderContext();
    this.#renderEmptyShell();
    this.$.scopeLabel = filters.projectId
      ? tPortal('workflow.scope.project', { projectId: projectName(filters.projectId) })
      : tPortal('workflow.scope.home');
  }

  #subscribeRealtime() {
    this.#realtimeUnsubscribers.push(stateSync.onStatus(status => {
      this.#fallbackConnected = status === 'open';
      if (!this.#fallbackConnected) this.#hiddenRefresh.postpone();
    }));
    let ready = false;
    let onPatch = (key, value, ops) => {
      // Ignore the synchronous initial delivery emitted while subscribing; the
      // first board load is driven by loadBoard() in initCallback.
      if (ready) this.#scheduleRealtimeRefresh(this.#realtimeRefreshDecision(key, value, ops));
    };
    for (let key of REALTIME_STATE_KEYS) {
      this.#realtimeUnsubscribers.push(stateSync.on(key, (value, _, ops) => onPatch(key, value, ops)));
    }
    ready = true;
  }

  #realtimeRefreshDecision(key, value, ops) {
    return decideWorkflowBoardRealtimeRefresh({
      key,
      ops,
      value,
      board: this.#board,
      scope: this.#scopeState(),
    });
  }

  #scheduleRealtimeRefresh(mode = 'full') {
    if (mode === 'skip') return;
    if (mode === 'full' || !this.#realtimeRefreshMode) this.#realtimeRefreshMode = mode;
    // Coalesce a burst of patches (e.g. a multi-card transition) into one refresh.
    if (this.#realtimeRefreshTimer) return;
    this.#realtimeRefreshTimer = globalThis.setTimeout?.(() => {
      let nextMode = this.#realtimeRefreshMode || 'full';
      this.#realtimeRefreshTimer = null;
      this.#realtimeRefreshMode = '';
      if (!this.isConnected || globalThis.document?.hidden || this.#hiddenRefresh.postpone()) return;
      if (nextMode === 'status') {
        this.#loadBoardStatus({ reason: 'realtime-status-sync' });
      } else {
        this.loadBoard({ silent: true, reason: 'realtime-sync' });
      }
    }, REALTIME_DEBOUNCE_MS) || null;
  }

  async #loadBoardStatus(options = {}) {
    if (!this.#board) return this.loadBoard({ silent: true, reason: options.reason || 'status-sync' });
    let filters = {
      ...this.#scopeState(),
      view: 'status',
      compact: true,
      includeCards: false,
      includeEvents: false,
      includeRuntime: true,
      eventLimit: 1,
    };
    let boardKey = scopeKey(boardRequestScope(filters, workspaceIdOf(this)));
    if (boardKey !== this.#boardKey) return this.loadBoard({ silent: true, reason: options.reason || 'status-sync' });
    this.#statusAbortController?.abort();
    let controller = new AbortController();
    this.#statusAbortController = controller;
    try {
      let projection = await fetchWorkflowBoardProjection(filters, {
        signal: controller.signal,
      });
      // A projection of another scope, or one a newer load superseded, never merges into this board.
      if (controller.signal.aborted || boardKey !== this.#boardKey) return null;
      this.#applyStatusProjection(projection);
      this.#renderStatusReadout();
      this.#dispatch('workflow-board-status-loaded', {
        ...eventDetail(this.#board, this.#selectedCard()),
        reason: options.reason || 'status-sync',
      });
      return projection;
    } catch (error) {
      if (error?.name !== 'AbortError') this.#dispatch('workflow-board-error', {
        error,
        message: error?.message || String(error),
        filters,
      });
      return null;
    }
  }

  #applyStatusProjection(projection = {}) {
    this.#boardValidator = null;
    let load = projection.load || {};
    let activity = projection.activity || {};
    let columns = asArray(projection.columns);
    this.#board = {
      ...this.#board,
      lastActivityAt: activity.latestEventAt || this.#board.lastActivityAt,
      counters: {
        ...(this.#board.counters || {}),
        active: Number.isFinite(Number(load.activeCardCount)) ? Number(load.activeCardCount) : this.#board.counters?.active,
        blocked: Number.isFinite(Number(load.blockedCardCount)) ? Number(load.blockedCardCount) : this.#board.counters?.blocked,
        recovery: columns.reduce((sum, column) => sum + (Number(column.recoveryCount) || 0), 0),
      },
      queue: load.queue ?? this.#board.queue,
      systemLoad: projection.systemLoad ?? this.#board.systemLoad,
      quota: Object.hasOwn(projection, 'quota') ? projection.quota : this.#board.quota,
      lowDisk: Object.hasOwn(projection, 'lowDisk') ? projection.lowDisk : this.#board.lowDisk,
      raw: {
        ...(this.#board.raw || {}),
        statusProjection: projection,
      },
    };
    this.#invalidateRenderContext();
  }

  #startFallbackRefresh() {
    // Heartbeat fallback only; realtime ws/state patches drive normal updates.
    if (this.#fallbackRefreshTimer) globalThis.clearInterval?.(this.#fallbackRefreshTimer);
    this.#fallbackRefreshTimer = globalThis.setInterval?.(() => {
      if (!this.isConnected || globalThis.document?.hidden || this.#hiddenRefresh.postpone()) return;
      this.loadBoard({ silent: true, reason: 'fallback-sync' });
    }, FALLBACK_REFRESH_INTERVAL_MS) || null;
  }

  async requestTransition(options = {}) {
    let card = this.#cardById(options.cardId || this.#selectedCardId);
    let board = this.#board;
    let toColumnId = normalizeText(options.toColumnId || options.to);
    if (!board || !card || !toColumnId) return null;

    let detail = eventDetail(board, card, {
      fromColumnId: card.columnId,
      toColumnId,
      actor: normalizeText(options.actor, 'human'),
      mode: normalizeText(options.mode, 'manual'),
      reason: normalizeText(options.reason),
      entityRefs: card.entityRefs || {},
      expectedVersion: card.version,
    });
    let event = this.#dispatch('workflow-board-transition-request', detail, {
      cancelable: true,
    });
    if (event.defaultPrevented) return null;

    return this.#withBusyCard(card, async () => {
      this.#setBanner('running', tPortal('workflow.banner.requestingTransition', {
        column: this.#columnTitle(toColumnId),
      }));
      try {
        let result = await requestWorkflowTransition(detail);
        this.#dispatch('workflow-board-transition-result', {
          ...detail,
          result,
        });
        await this.#reportAfterReload('transition-result', tPortal('workflow.banner.transitionRequested', { title: card.title }));
        return result;
      } catch (error) {
        this.#setBanner('error', errorMessage(error));
        this.#dispatch('workflow-board-transition-error', {
          ...detail,
          error,
          message: errorMessage(error),
        });
        return null;
      }
    });
  }

  async orchestrateCard(options = {}) {
    let card = this.#cardById(options.cardId || this.#selectedCardId);
    if (!this.#board || !card) return null;
    let boardId = this.#board.boardId;
    return this.#withBusyCard(card, async () => {
      this.#setBanner('running', tPortal('workflow.banner.requestingOrchestration', { title: card.title }));
      try {
        let payload = await orchestrateWorkflowCard({
          boardId,
          cardId: card.id,
          actor: 'human',
          mode: 'manual',
          reason: 'Requested from workflow board.',
          expectedVersion: card.version,
        });
        await this.#reportAfterReload('orchestrate-result', payload?.result?.sideEffects?.length
          ? tPortal('workflow.banner.orchestrationRequested', { title: card.title })
          : tPortal('workflow.banner.runRecorded', { title: card.title }));
        return payload;
      } catch (error) {
        this.#setBanner('error', errorMessage(error));
        return null;
      }
    });
  }

  async controlCard(action, options = {}) {
    let card = this.#cardById(options.cardId || this.#selectedCardId);
    if (!this.#board || !card || !action) return null;
    let boardId = this.#board.boardId;
    return this.#withBusyCard(card, async () => {
      this.#setBanner('running', tPortal('workflow.banner.controlRequested', {
        action: tEnum(action),
        title: card.title,
      }));
      try {
        let payload = await controlWorkflowCard({
          boardId,
          cardId: card.id,
          action,
          actor: 'human',
          reason: `${formatLabel(action)} from workflow board.`,
          expectedVersion: card.version,
        });
        await this.#reportAfterReload('control-result', tPortal('workflow.banner.controlApplied', {
          action: tEnum(action),
          title: card.title,
        }));
        return payload;
      } catch (error) {
        this.#setBanner('error', errorMessage(error));
        return null;
      }
    });
  }

  async deleteCard(options = {}) {
    let card = this.#cardById(options.cardId || this.#selectedCardId);
    if (!this.#board || !card || this.#pendingCardIds.has(card.id)) return null;
    let confirmed = globalThis.confirm?.(tPortal('workflow.confirm.delete', { title: card.title })) ?? true;
    if (!confirmed) return null;
    let boardId = this.#board.boardId;
    return this.#withBusyCard(card, async () => {
      this.#setBanner('running', tPortal('workflow.banner.deleting', { title: card.title }));
      try {
        let payload = await deleteWorkflowCard({
          boardId,
          cardId: card.id,
          actor: 'human',
          reason: 'Deleted from workflow board.',
          expectedVersion: card.version,
        });
        if (this.#selectedCardId === card.id) this.#selectedCardId = '';
        await this.#reportAfterReload('delete-result', tPortal('workflow.banner.deleted', { title: card.title }));
        return payload;
      } catch (error) {
        this.#setBanner('error', errorMessage(error));
        return null;
      }
    });
  }

  async saveColumnSettings(columnId = '') {
    let column = this.#columnById(columnId);
    if (!this.#board || !column) return null;
    let form = this.ref.boardView.querySelector(`[data-column-settings-form="${column.id}"]`);
    if (!form) return null;
    let valueFor = (field) => form.querySelector(`[data-column-field="${field}"]`)?.value?.trim() || '';
    let agents = valueFor('agents')
      .split(',')
      .map(item => normalizeText(item))
      .filter(Boolean);
    let parallelValue = Number(valueFor('parallelLimit'));
    let coordinatorField = form.querySelector('[data-column-field="coordinator"]');
    let hasCoordinator = Boolean(coordinatorField && !coordinatorField.closest('[hidden]'));
    let automation = {
      trigger: valueFor('trigger'),
      action: valueFor('action'),
      ...(hasCoordinator ? {
        coordinator: valueFor('action') === 'orchestrate' ? valueFor('coordinator') : '',
      } : {}),
      executionTarget: valueFor('action') === 'orchestrate' ? valueFor('executionTarget') : '',
      consultation: valueFor('consultation'),
      escalation: valueFor('escalation'),
      resourceGroup: valueFor('resourceGroup'),
      autoAdvance: valueFor('advance') === 'auto',
      mode: valueFor('mode'),
      approvalMode: valueFor('approvalMode'),
      agents,
      parallelLimit: Number.isFinite(parallelValue) && parallelValue > 0 ? Math.floor(parallelValue) : null,
    };
    let board = this.#board;
    let button = form.closest('details')?.querySelector('[data-column-settings-save]');
    return this.#withBusyControl(button, async () => {
      this.#setBanner('running', tPortal('workflow.banner.savingColumn', { column: column.title }));
      try {
        let payload = await updateWorkflowColumn({
          boardId: board.boardId,
          columnId: column.id,
          patch: { automation },
          actor: 'human',
          reason: 'Updated from workflow board column settings.',
          expectedVersion: board.version,
        });
        if (payload.result?.ok === false) throw new Error(payload.result.failures?.[0]?.reason || payload.result.status);
        await this.#reportAfterReload('column-settings-save', tPortal('workflow.banner.columnSaved', { column: column.title }));
        return payload;
      } catch (error) {
        this.#setBanner('error', errorMessage(error));
        return null;
      }
    });
  }

  async saveBoardSettings() {
    if (!this.#board) return null;
    let agents = normalizeText(this.ref.boardAgentsInput.value)
      .split(',')
      .map(item => normalizeText(item))
      .filter(Boolean);
    let parallelValue = Number(this.ref.boardParallelInput.value);
    let automation = {
      pickup: this.ref.boardPickupSelect.value,
      recovery: this.ref.boardRecoverySelect.value,
      defaultApprovalMode: this.ref.boardApprovalSelect.value,
      fallbackAgents: agents,
      globalParallelLimit: Number.isFinite(parallelValue) && parallelValue > 0 ? Math.floor(parallelValue) : null,
    };
    let board = this.#board;
    let checklistLoop = {
      ...board.automation?.checklistLoop,
      enabled: this.ref.boardChecklistLoopSelect.value === 'enabled',
      noProgressRounds: Number(this.ref.boardIdleRoundsInput.value) || undefined,
    };
    if (checklistLoop.enabled || board.automation?.checklistLoop) automation.checklistLoop = checklistLoop;
    let mode = this.ref.boardModeSelect.value;
    return this.#withBusyControl(this.ref.saveBoardSettingsBtn, async () => {
      this.#setBanner('running', tPortal('workflow.banner.savingBoard'));
      try {
        let payload = await updateWorkflowBoardAutomation({
          boardId: board.boardId,
          mode,
          patch: { automation },
          actor: 'human',
          reason: 'Updated from workflow board automation panel.',
          expectedVersion: board.version,
        });
        this.ref.boardSettings.open = false;
        await this.#reportAfterReload('board-settings-save', tPortal('workflow.banner.boardSaved'));
        return payload;
      } catch (error) {
        this.#setBanner('error', errorMessage(error));
        return null;
      }
    });
  }

  async controlBoard(action = '') {
    if (!this.#board || !action) return null;
    let button = this.ref[BOARD_CONTROL_BUTTONS[action]];
    if (button?.loading) return null;
    if (action === 'stop') {
      let confirmed = globalThis.confirm?.(tPortal('workflow.confirm.stopBoard')) ?? true;
      if (!confirmed) return null;
    }
    let filters = this.#scopeState();
    let boardId = this.#board.boardId;
    return this.#withBusyControl(button, async () => {
      this.#setBanner('running', tPortal('workflow.banner.boardControl', { action: tEnum(action) }));
      try {
        let payload = await controlWorkflowBoard({
          boardId,
          projectId: filters.projectId,
          action,
          actor: 'human',
          reason: `${formatLabel(action)} from workflow board automation panel.`,
        });
        await this.#reportAfterReload('board-control', tPortal('workflow.banner.boardControlApplied', { action: tEnum(action) }));
        return payload;
      } catch (error) {
        this.#setBanner('error', errorMessage(error));
        return null;
      }
    });
  }

  async reconcileRecovery() {
    let filters = this.#scopeState();
    let boardId = filters.boardId || this.#board?.boardId;
    return this.#withBusyControl(this.ref.reconcileBtn, async () => {
      this.#setBanner('running', tPortal('workflow.banner.reconciling'));
      try {
        let payload = await reconcileWorkflowRecovery({
          boardId,
          projectId: filters.projectId,
          actor: 'human',
        });
        let count = payload?.reconciled?.length ?? 0;
        await this.#reportAfterReload('recovery-reconcile', tPortal('workflow.banner.reconciled', { count }));
        return payload;
      } catch (error) {
        this.#setBanner('error', errorMessage(error));
        return null;
      }
    });
  }

  async importWorkItems() {
    let filters = this.#scopeState();
    let boardId = filters.boardId || this.#board?.boardId;
    return this.#withBusyControl(this.ref.importBtn, async () => {
      this.#setBanner('running', tPortal('workflow.banner.importing'));
      try {
        let payload = await importWorkflowWorkItems({
          boardId,
          projectId: filters.projectId,
          actor: 'human',
        });
        let count = payload?.count ?? payload?.imported?.length ?? 0;
        await this.#reportAfterReload('markdown-import', tPortal('workflow.banner.imported', { count }));
        return payload;
      } catch (error) {
        this.#setBanner('error', errorMessage(error));
        return null;
      }
    });
  }

  // An action reports success only after the board reloaded; a failed reload is reported instead.
  async #reportAfterReload(reason, successText) {
    let result = await this.#settledLoad({ reason });
    if (result.status === 'failed') {
      this.#setBanner('error', tPortal('workflow.banner.reloadFailed', {
        done: successText,
        message: errorMessage(result.error),
      }));
      return;
    }
    this.#setBanner('success', successText);
  }

  // One request per card at a time: the card shows busy and its actions stay disabled until it ends.
  async #withBusyCard(card, work) {
    if (this.#pendingCardIds.has(card.id)) return null;
    this.#pendingCardIds.add(card.id);
    if (this.#board) this.#render();
    try {
      return await work();
    } finally {
      this.#pendingCardIds.delete(card.id);
      if (this.#board) this.#render();
    }
  }

  // A board control is busy while its request runs; pressing it again sends nothing.
  async #withBusyControl(button, work) {
    if (button?.loading) return null;
    if (button) button.loading = true;
    try {
      return await work();
    } finally {
      if (button) button.loading = false;
    }
  }

  #setOptionalAttribute(name, value) {
    let text = normalizeText(value);
    if (text) {
      this.setAttribute(name, text);
    } else {
      this.removeAttribute(name);
    }
  }

  #scopeState() {
    let workspace = boardWorkspace(this, location.hash);
    let route = getRoute();
    let query = workspace?.ownsRoute === false ? {} : parseQuery(route.query || '');
    let routeProjectId = normalizeText(query.project || query.projectId);
    let activeProjectId = normalizeText(dashState.activeProjectId);
    let projectId = normalizeText(this.getAttribute('project-id') || (workspace ? workspace.projectId : routeProjectId || activeProjectId));
    let scope = normalizeText(this.getAttribute('scope'), projectId ? 'project' : DEFAULT_SCOPE);
    let boardId = normalizeText(this.getAttribute('board-id'));
    let mode = normalizeText(this.getAttribute('mode'));
    let goalId = normalizeText(query.goal || query.goalId);
    let chatId = normalizeText(query.chat || query.chatId);
    return { scope, projectId, boardId, mode, goalId, chatId };
  }

  #invalidateRenderContext() {
    globalThis.clearTimeout?.(this.#visibilityTimer);
    this.#visibilityTimer = null;
    this.#renderContext = null;
    this.#renderContextBoard = null;
    this.#renderContextScopeKey = '';
    this.#renderContextArchives = '';
    this.#renderContextDeadline = null;
  }

  #getRenderContext() {
    let scope = this.#scopeState();
    let scopeKey = workflowBoardRenderScopeKey(scope);
    let archivedProjects = archivedBoardProjects(dashState.projectHistory || []);
    let archiveKey = JSON.stringify([...archivedProjects].sort());
    let now = Date.now();
    if (
      this.#renderContext
      && this.#renderContextBoard === this.#board
      && this.#renderContextScopeKey === scopeKey
      && this.#renderContextArchives === archiveKey
      && (this.#renderContextDeadline === null || now < this.#renderContextDeadline)
    ) {
      return this.#renderContext;
    }
    this.#invalidateRenderContext();
    let deadline = nextBoardVisibilityChange(this.#board?.cards || [], this.#visibility, now, archivedProjects);
    if (deadline !== null) {
      this.#visibilityTimer = globalThis.setTimeout(() => {
        this.#invalidateRenderContext();
        if (this.isConnected) this.#renderVisibilityChange('visibility-expired');
      }, Math.min(deadline - now, 2147483647));
    }
    this.#renderContext = createWorkflowBoardRenderContext(this.#board, scope, {
      now,
      archivedProjects,
      columnTitle: localizedColumnTitle,
      visibility: this.#visibility,
    });
    this.#renderContextBoard = this.#board;
    this.#renderContextScopeKey = scopeKey;
    this.#renderContextArchives = archiveKey;
    this.#renderContextDeadline = deadline;
    return this.#renderContext;
  }

  #canReuseBoard() {
    if (!this.#fallbackConnected || !this.#board) return false;
    let region = this.ref.region;
    if (region.getAttribute('state') !== 'ready' || region.hasAttribute('error-text')) return false;
    return this.#boardKey === scopeKey(boardRequestScope(this.#scopeState(), workspaceIdOf(this)));
  }

  #syncRouteCard() {
    let selected = this.#selectedCardId;
    this.#applyRouteCard();
    if (this.#selectedCardId !== selected) this.selectCard(this.#selectedCardId);
  }

  // A link to a card (`card=<id>` in the route) selects it once per route.
  #applyRouteCard() {
    if (boardWorkspace(this, location.hash)?.ownsRoute === false) return;
    let route = getRoute();
    let cardId = normalizeText(parseQuery(route.query || '').card);
    let key = `${route.panel}?${route.query}`;
    if (!cardId || key === this.#routeCardKey || !this.#cardById(cardId)) return;
    this.#routeCardKey = key;
    this.#revealCard(cardId);
    this.#selectedCardId = cardId;
  }

  #setVisibility(value, persist = true) {
    this.#visibility = normalizeBoardVisibility(value);
    this.ref.visibilitySelect.value = this.#visibility;
    if (persist) {
      persistUiValue('ui/workflowBoardVisibility', this.#visibility, 'pg-workflow-board-visibility');
    }
    this.#invalidateRenderContext();
  }

  #revealCard(id) {
    let card = this.#cardById(id);
    if (card && !parentsOfUnfinishedWork(this.#board.cards).has(card.id) && !isBoardCardVisible(
      card, this.#visibility, Date.now(), archivedBoardProjects(dashState.projectHistory || []),
    )) this.#setVisibility('all', false);
  }

  #ensureSelection(context = this.#getRenderContext()) {
    let cards = context.visibleCards;
    if (context.visibleCardById.has(this.#selectedCardId)) return;
    this.#selectedCardId = cards[0]?.id || '';
  }

  #activeRunCount() {
    let count = 0;
    for (let card of this.#getRenderContext().cardsById.values()) {
      if (cardHasActiveRun(card)) count += 1;
    }
    return count;
  }

  #selectedCard() {
    return this.#cardById(this.#selectedCardId);
  }

  #cardById(cardId = '') {
    let id = normalizeText(cardId);
    return this.#getRenderContext().cardsById.get(id) || null;
  }

  #columnTitle(columnId = '') {
    let column = this.#getRenderContext().columnById.get(columnId);
    return column?.title || formatLabel(columnId);
  }

  #columnById(columnId = '') {
    let id = normalizeText(columnId);
    return this.#getRenderContext().columnById.get(id) || null;
  }

  #renderVisibilityChange(reason) {
    let selected = this.#selectedCardId;
    this.#render();
    if (selected !== this.#selectedCardId) this.#publishSelection(reason, false);
  }

  #render() {
    let board = this.#board;
    if (!board) {
      this.#renderEmptyShell();
      return;
    }
    let context = this.#getRenderContext();
    this.#ensureSelection(context);
    this.$.modeLabel = formatMode(board.mode);
    let allProjects = !board.projectId && (!board.scope || board.scope === DEFAULT_SCOPE);
    this.ref.mainSession.hidden = !allProjects;
    this.ref.mainSession.title = tPortal('workflow.main');
    this.ref.mainReturns.setAttribute('aria-label', tPortal('workflow.handoff'));
    this.ref.mainReturns.hidden = !allProjects;
    if (allProjects) {
      let returned = context.visibleCards.filter(card => hasMainReturn(card.raw?.metadata)
        && this.#columnById(card.columnId)?.automation?.action !== 'close');
      let picker = this.ref.mainReturns;
      picker.options.length = 0;
      picker.add(new Option(tPortal('workflow.handoff') + ' (' + returned.length + ')', ''));
      for (let card of returned) picker.add(new Option(card.title, card.id));
      picker.disabled = returned.length === 0;
      picker.onchange = () => {
        if (picker.value) this.selectCard(picker.value);
        picker.value = '';
      };
    }
    this.$.scopeLabel = board.projectId
      ? tPortal('workflow.scope.project', { projectId: projectName(board.projectId) })
      : allProjects
        ? tPortal('workflow.scope.home')
        : tPortal('workflow.scope.generic', { scope: formatLabel(board.scope) });
    this.ref.modeBadge.setAttribute('variant', BOARD_MODE_VARIANTS[board.mode] || 'info');
    this.#syncBoardAutomationControls();
    this.#renderBoardHistory();
    this.#renderStatusReadout(context);
    this.#renderColumns(context);
    if (this.#activeView === 'graph') this.#renderGraph(context);
  }

  setView(view = 'kanban') {
    let next = BOARD_VIEWS.has(view) ? view : 'kanban';
    if (next === this.#activeView) return;
    this.#activeView = next;
    this.#syncViewControls();
    if (next === 'graph') {
      this.#renderGraph();
      this.#fitGraph();
    }
  }

  #syncViewControls() {
    let isGraph = this.#activeView === 'graph';
    this.ref.kanbanRegion.hidden = isGraph;
    this.ref.graphRegion.hidden = !isGraph;
    this.ref.kanbanViewBtn.setAttribute('aria-pressed', String(!isGraph));
    this.ref.graphViewBtn.setAttribute('aria-pressed', String(isGraph));
    this.ref.kanbanViewBtn.classList.toggle('is-active', !isGraph);
    this.ref.graphViewBtn.classList.toggle('is-active', isGraph);
  }

  // Number of times the graph/canvas builders have actually executed. Stays flat across kanban-view
  // renders and across graph re-renders with unchanged topology; increments only on a material
  // data change while the graph view is active.
  get graphBuildCount() {
    return this.#graphBuildCount;
  }

  // Lazily build (or reuse) the graph + canvas models for the current topology. Returns whether the
  // models were rebuilt on this call. Only ever invoked from #renderGraph, i.e. in the graph view.
  #ensureGraphModel(context) {
    let signature = workflowBoardGraphTopologySignature(context);
    if (this.#graphRenderCache && this.#graphRenderCache.signature === signature) return false;
    let projection = buildWorkflowBoardProjectionFromContext(context);
    this.#graphRenderCache = {
      signature,
      graphModel: buildWorkflowBoardGraphModel(projection),
      canvasModel: buildWorkflowBoardCanvasGraphModel(projection),
    };
    this.#graphBuildCount += 1;
    return true;
  }

  #renderGraph(context = this.#getRenderContext()) {
    let rebuilt = this.#ensureGraphModel(context);
    let hasCards = context.visibleCards.length > 0;
    this.ref.graphEmpty.hidden = hasCards;
    if (rebuilt) this.ref.graphCanvas.setGraphModel?.(this.#graphRenderCache.canvasModel);
    this.#renderGraphStats(this.#graphRenderCache.graphModel);
  }

  #renderGraphStats(model) {
    let summary = summarizeWorkflowBoardGraphModel(model);
    let metadata = summary.metadata || {};
    let counts = [
      tPortal('workflow.graph.columns', { count: metadata.columnCount ?? 0 }),
      tPortal('workflow.graph.cards', { count: metadata.cardCount ?? 0 }),
      tPortal('workflow.graph.transitions', { count: metadata.transitionCount ?? 0 }),
      metadata.decompositionCount ? tPortal('workflow.graph.children', { count: metadata.decompositionCount }) : '',
      metadata.dependencyCount ? tPortal('workflow.graph.deps', { count: metadata.dependencyCount }) : '',
      metadata.blockedOnDependencyCount ? tPortal('workflow.graph.blocked', { count: metadata.blockedOnDependencyCount }) : '',
    ].filter(Boolean).join(' · ');
    // CanvasGraph draws undirected strokes. Read the direction and names from the same visible edges.
    let names = new Map(model.nodes.map(node => [node.id, node.params.title || node.label]));
    let lines = [counts];
    for (let [kind, key] of [['decomposition', 'inspector.children'], ['dependency', 'text.dependencies']]) {
      let groups = new Map();
      for (let edge of model.edges) {
        if (edge.kind !== 'workflow.board.' + kind) continue;
        let from = edge.source.nodeId;
        if (!groups.has(from)) groups.set(from, []);
        groups.get(from).push(names.get(edge.target.nodeId));
      }
      for (let [from, targets] of groups) {
        lines.push(`${tPortal(key)} · ${names.get(from)} → ${targets.join(' / ')}`);
      }
    }
    let text = lines.join('\n');
    if (this.ref.graphStats.textContent !== text) this.ref.graphStats.textContent = text;
  }

  #fitGraph() {
    if (this.#activeView !== 'graph') return;
    requestAnimationFrame(() => {
      let didFit = this.ref.graphCanvas.fitView?.({ padding: 48, animate: true });
      if (!didFit) this.ref.graphCanvas.resetView?.();
    });
  }

  #renderEmptyShell() {
    this.#resetQuota();
    this.#graphRenderCache = null;
    this.$.modeLabel = formatMode('passive');
    this.$.scopeLabel = tPortal('workflow.scope.none');
    this.ref.boardView.setBoard({ columns: [] });
    this.ref.lowDiskBanner.hidden = true;
    this.ref.boardReadout.textContent = '';
    this.$.loadChips = [];
    this.ref.missingCliBanner.hidden = true;
    this.#syncBoardAutomationControls();
    this.#renderBoardHistory();
    this.ref.emptyState.hidden = false;
    this.ref.graphCanvas.setGraphModel?.({ nodes: [], edges: [], rootNodes: [] });
    this.ref.graphStats.textContent = '';
    this.ref.graphEmpty.hidden = false;
  }

  // U10: the panel's static chrome (icon tooltips, group/region aria-labels, select option labels,
  // empty states) is localized once at init from portal.workflow.* keys. Board DATA — card titles and
  // summaries, agent names, resource-group names, column titles an owner set — is never translated; the
  // built-in column titles are (localizedColumnTitle).
  #localizeChrome() {
    let labelControl = (element, key) => {
      if (!element) return;
      let value = tPortal(key);
      element.setAttribute('title', value);
      element.setAttribute('aria-label', value);
    };
    this.ref.visibilitySelect.setAttribute('aria-label', tPortal('workflow.visibility.label'));
    for (let option of this.ref.visibilitySelect.options) {
      option.textContent = tPortal('workflow.visibility.' + option.value);
    }
    labelControl(this.ref.kanbanViewBtn, 'workflow.view.kanban');
    labelControl(this.ref.graphViewBtn, 'workflow.view.graph');
    labelControl(this.ref.pauseBoardBtn, 'workflow.toolbar.pause');
    labelControl(this.ref.resumeBoardBtn, 'workflow.toolbar.resume');
    labelControl(this.ref.drainBoardBtn, 'workflow.toolbar.drain');
    labelControl(this.ref.stopBoardBtn, 'workflow.toolbar.stop');
    labelControl(this.ref.importBtn, 'workflow.toolbar.import');
    labelControl(this.ref.reconcileBtn, 'workflow.toolbar.reconcile');
    labelControl(this.ref.policyBtn, 'workflow.toolbar.policy');
    labelControl(this.ref.graphFitBtn, 'workflow.graph.fit');
    labelControl(this.ref.boardSettings.querySelector('summary'), 'workflow.toolbar.settings');
    this.querySelector('.wb-controls')?.setAttribute('aria-label', tPortal('workflow.controls.label'));
    this.querySelector('.wb-view-toggle')?.setAttribute('aria-label', tPortal('workflow.view.group'));
    this.ref.kanbanRegion.setAttribute('aria-label', tPortal('workflow.kanban.region'));
    this.ref.graphRegion.setAttribute('aria-label', tPortal('workflow.graph.region'));
    this.ref.boardView.setAttribute('label', tPortal('workflow.kanban.region'));
    this.ref.boardView.setAttribute('empty-text', tPortal('workflow.empty.columns'));
    this.ref.emptyState.textContent = tPortal('workflow.empty.cards');
    this.ref.graphEmpty.textContent = tPortal('workflow.empty.graph');
    this.ref.lblBoardMode.textContent = tPortal('workflow.settings.mode');
    this.ref.lblBoardPickup.textContent = tPortal('workflow.settings.pickup');
    this.ref.lblBoardRecovery.textContent = tPortal('workflow.settings.recovery');
    this.ref.lblBoardParallel.textContent = tPortal('workflow.settings.parallelLimit');
    this.ref.lblBoardApproval.textContent = tPortal('workflow.settings.approval');
    this.ref.lblBoardAgents.textContent = tPortal('workflow.settings.fallbackAgents');
    this.ref.lblBoardChecklistLoop.textContent = tPortal('workflow.settings.checklistLoop');
    this.ref.boardChecklistLoopSelect.title = tPortal('workflow.settings.checklistLoopHint');
    this.ref.lblBoardIdleRounds.textContent = tPortal('workflow.settings.checklistIdleRounds');
    this.ref.saveBoardLabel.textContent = tPortal('workflow.settings.saveBoard');
    let optionSelects = [
      this.ref.boardModeSelect,
      this.ref.boardPickupSelect,
      this.ref.boardRecoverySelect,
      this.ref.boardApprovalSelect,
      this.ref.boardChecklistLoopSelect,
    ];
    for (let select of optionSelects) {
      for (let option of select.options) option.textContent = tEnum(option.value || 'default');
    }
    this.ref.modeGroup?.setAttribute('aria-label', tPortal('workflow.toolbar.modeGroup'));
    this.ref.destructiveGroup?.setAttribute('aria-label', tPortal('workflow.toolbar.dangerGroup'));
    this.ref.maintenanceGroup?.setAttribute('aria-label', tPortal('workflow.toolbar.maintenanceGroup'));
  }

  #syncBoardAutomationControls() {
    let board = this.#board;
    let mode = normalizeText(board?.mode, 'passive');
    let hasBoard = Boolean(board);
    let canResume = RESUMABLE_BOARD_MODES.has(mode) || mode === 'manual' || mode === 'passive';
    let isPaused = mode === 'paused' || mode === 'stopped';
    // Pause and Resume previously were both always visible regardless of board mode. Show only the
    // action that currently applies — a single mode-aware toggle instead of two competing buttons.
    this.ref.pauseBoardBtn.hidden = isPaused;
    this.ref.resumeBoardBtn.hidden = !isPaused;
    this.ref.pauseBoardBtn.disabled = !hasBoard || isPaused;
    this.ref.resumeBoardBtn.disabled = !hasBoard || !canResume;
    this.ref.drainBoardBtn.disabled = !hasBoard || mode === 'draining' || mode === 'stopped';
    this.ref.drainBoardBtn.classList.toggle('is-active', mode === 'draining');
    this.ref.drainBoardBtn.setAttribute('aria-pressed', String(mode === 'draining'));
    this.ref.stopBoardBtn.disabled = !hasBoard || mode === 'stopped';
    this.ref.stopBoardBtn.classList.toggle('is-active', mode === 'stopped');
    this.ref.stopBoardBtn.setAttribute('aria-pressed', String(mode === 'stopped'));
    this.ref.importBtn.disabled = !hasBoard;
    this.ref.reconcileBtn.disabled = !hasBoard;
    if (!hasBoard || this.ref.boardSettings?.open) return;
    let automation = board.automation || {};
    this.ref.boardModeSelect.value = [...this.ref.boardModeSelect.options].some(option => option.value === mode)
      ? mode
      : 'armed';
    this.ref.boardPickupSelect.value = automation.pickup || 'auto';
    this.ref.boardRecoverySelect.value = automation.recovery || 'manual';
    this.ref.boardApprovalSelect.value = automation.defaultApprovalMode || '';
    this.ref.boardParallelInput.placeholder = tPortal('workflow.settings.parallelLimitAuto');
    this.ref.boardParallelInput.value = automation.globalParallelLimit || '';
    this.ref.boardAgentsInput.value = asArray(automation.fallbackAgents).join(', ');
    let checklistLoop = normalizeChecklistLoop(automation.checklistLoop ?? {});
    this.ref.boardChecklistLoopSelect.value = checklistLoop.enabled ? 'enabled' : 'disabled';
    this.ref.boardIdleRoundsInput.value = checklistLoop.noProgressRounds;
  }

  // U12: the readout previously buried the one alarming signal (recovery count) among routine facts
  // in a single ellipsis-truncating string. Surface "N recovery" as its own warning-kind chip ahead
  // of the routine readout text, and give the routine text a title/aria-label carrying the FULL
  // string (not just the visibly truncated portion) so a hover or screen reader gets everything
  // that does not fit — an accessible alternative to a title-attribute-only tooltip.
  #renderStatusReadout(context = this.#getRenderContext()) {
    let scope = this.#scopeState();
    let count = context.visibleCards.length;
    let activeCount = context.visibleCards.filter(cardHasActiveRun).length;
    // "Updated" must reflect real board ACTIVITY (cards/runs/leases/events), not board.updatedAt —
    // that field only moves on board CONFIG changes and read days stale on a live autonomous board.
    let updated = formatDateTime(this.#board?.lastActivityAt || this.#board?.updatedAt);
    let counters = this.#board?.counters || {};
    let automation = this.#board?.automation || {};
    let lastEvent = asArray(this.#board?.events).filter(event => normalizeText(event.eventType).startsWith('board_')).at(-1);
    let recoveryCount = Number(counters.recovery) || 0;

    if (this.ref.boardRecoveryFlag) {
      this.ref.boardRecoveryFlag.hidden = recoveryCount <= 0;
      if (recoveryCount > 0) {
        let detail = tPortal('workflow.recovery.detail', { count: recoveryCount });
        this.ref.boardRecoveryFlag.textContent = tPortal('workflow.recovery.flag', { count: recoveryCount });
        // U15: the detail is exposed both visibly (title) and to assistive tech (aria-label), not
        // as a title-attribute-only tooltip.
        this.ref.boardRecoveryFlag.title = detail;
        this.ref.boardRecoveryFlag.setAttribute('aria-label', detail);
      }
    }

    let readoutText = [
      tPortal('workflow.readout.visible', { count }),
      scope.goalId ? tPortal('workflow.readout.goal', { id: scope.goalId.slice(0, 8) }) : '',
      scope.chatId ? tPortal('workflow.readout.chat', { id: scope.chatId.slice(0, 8) }) : '',
      activeCount ? tPortal('workflow.readout.active', { count: activeCount }) : '',
      automation.pickup ? tPortal('workflow.readout.pickup', { pickup: tEnum(automation.pickup) }) : '',
      automation.globalParallelLimit
        ? tPortal('workflow.readout.limit', { limit: automation.globalParallelLimit })
        : tPortal('workflow.settings.parallelLimitAuto'),
      lastEvent ? tPortal('workflow.readout.lastEvent', { event: formatLabel(lastEvent.eventType) }) : '',
      updated ? tPortal('workflow.readout.updated', { time: updated }) : '',
    ].filter(Boolean).join(' · ');
    this.ref.boardReadout.textContent = readoutText;
    this.ref.boardReadout.title = readoutText;
    this.ref.boardReadout.setAttribute('aria-label', readoutText);
    this.#renderLoadStrip();
  }

  #renderLoadStrip() {
    let missingClis = asArray(this.#board?.queue?.missingClis);
    this.ref.missingCliBanner.hidden = missingClis.length === 0;
    this.ref.missingCliBanner.textContent = missingClis.map(missingCliText).join(' ');
    this.#resetQuota(this.#board?.quota);
    this.$.loadChips = [
      ...boardLoadChips(this.#board?.queue, this.#board?.systemLoad, this.#activeRunCount()),
      boardQuotaChip(this.#board?.quota),
    ].filter(Boolean).map((chip) => ({
      label: chip.label || '',
      kind: chip.kind || '',
      icon: chip.icon || '',
      title: chip.title || '',
    }));
    let lowDisk = this.#board?.lowDisk;
    this.ref.lowDiskBanner.hidden = !lowDisk;
    this.ref.lowDiskBanner.textContent = lowDisk ? lowDiskText(lowDisk) : '';
  }

  #renderBoardHistory() {
    if (!this.ref.boardHistory) return;
    let events = asArray(this.#board?.events)
      .filter(event => normalizeText(event.eventType).startsWith('board_'))
      .slice(-3)
      .reverse();
    if (!events.length) {
      this.$.boardHistoryRows = [{ title: '', meta: '', empty: tPortal('workflow.history.empty') }];
      return;
    }
    this.$.boardHistoryRows = events.map((event) => ({
      title: formatLabel(event.eventType),
      meta: [
        event.note || event.reason,
        event.actor,
        formatDateTime(eventTimestamp(event)),
      ].filter(Boolean).join(' · '),
      empty: '',
    }));
  }

  #renderColumns(context = this.#getRenderContext()) {
    let columns = context.columns;
    // Empty columns carry their own placeholders.
    let filteredOut = context.cards.length > 0 && context.visibleCards.length === 0;
    this.ref.emptyState.hidden = !filteredOut;
    this.ref.emptyState.textContent = filteredOut ? tPortal('workflow.empty.filtered') : '';
    let downstream = context.downstreamDependencyCounts;
    this.ref.boardView.setBoard({
      id: this.#board?.boardId || this.#board?.id || '',
      title: this.#board?.title || tPortal('text.workflowBoard'),
      mode: this.#board?.mode || '',
      columns: columns.map(column => ({
        id: column.id,
        title: column.title,
        description: column.description || column.gate || '',
        automation: column.automation,
        boardMode: this.#board?.mode || '',
        headerRevision: this.#columnHeaderRevision,
        boardVersion: this.#board.version,
        projectId: this.#board.projectId,
        cards: column.cards.map(card => this.#toKanbanCard(card, downstream, !this.#board?.projectId)),
      })),
    }, {
      renderColumnHeader: this.#renderColumnHeaderBound,
    });
    // The board highlights the panel's selection (a card link or the inspector), not only its own clicks.
    if (this.#selectedCardId && this.ref.boardView.getSelectedCard()?.id !== this.#selectedCardId) {
      this.ref.boardView.selectCard(this.#selectedCardId);
    }
    for (let id of this.#columnHeaderCache.keys()) {
      if (!columns.some(column => column.id === id)) this.#columnHeaderCache.delete(id);
    }
  }

  // U05: chip budget. A card needs at most a handful of at-a-glance signals — everything else
  // belongs to the inspector, not the card face. `FOOTER_CHIP_BUDGET` footer chips render in full;
  // any remainder collapses into one "+N" overflow chip (sn-kanban-board's `data-kind="overflow"`
  // affordance) instead of dumping every available signal onto the card.
  static #FOOTER_CHIP_BUDGET = 4;

  // Agents declare their own identity (icon + color) in team-memory frontmatter; the chip carries
  // it so a card's executor reads at a glance. Unknown/undeclared agents fall back to the generic
  // robot marker with the theme accent.
  static #agentChip(agent) {
    let meta = agentCatalogSnapshot().get(agent);
    return {
      label: agent,
      icon: meta?.icon || 'smart_toy',
      kind: 'agent',
      accent: meta?.color || '',
      title: meta?.description || agent,
    };
  }

  #toKanbanCard(card, downstream = new Map(), showProject = true) {
    let nextColumn = card.displayColumnId ? null : getAdjacentColumn(this.#board, card.columnId, 1);
    // The stage role of the newest routed run (e.g. qa-engineer in audit), else the card's owner.
    let agent = normalizeText(card.routing?.role) || agentName(card, latestRun(card));
    let blockedBy = asArray(card.raw?.dependsOn ?? card.dependsOn).length;
    let unlocks = downstream.get(card.id) ?? 0;

    let footerCandidates = cardFooterChips(card, {
      blockedBy,
      unlocks,
      agentChip: agent ? WorkflowBoard.#agentChip(agent) : null,
    });
    let footer = footerCandidates.slice(0, WorkflowBoard.#FOOTER_CHIP_BUDGET);
    let overflowCount = footerCandidates.length - footer.length;
    if (overflowCount > 0) {
      footer.push({
        label: `+${overflowCount}`,
        kind: 'overflow',
        title: tPortal('workflow.card.overflowTitle', { count: overflowCount }),
      });
    }

    return {
      id: card.id,
      columnId: card.displayColumnId || card.columnId,
      title: workflowCardDisplayTitle(card),
      // Backward-compat only: the fixed-geometry card no longer renders a summary line (long texts
      // live in the inspector), but the normalized model still accepts the field.
      summary: card.summary || '',
      busy: isCardActive(card) || this.#pendingCardIds.has(card.id),
      // The one-line "last agent action / live status" row between title and footer.
      ticker: deriveCardTicker(card, { cardTitle: id => this.#cardById(id)?.title }),
      meta: cardMetaChips(card, { showProject, projectName }),
      footer,
      actions: this.#cardActions(card, nextColumn),
      draggable: !card.displayColumnId && !isDiscussionCard(card) && !this.#pendingCardIds.has(card.id),
      raw: card,
    };
  }

  #cardActions(card, nextColumn) {
    if (isDiscussionCard(card)) return [];
    let actions = [];
    if (card.entityRefs?.chatId) {
      actions.push({
        id: 'open:chat',
        icon: 'forum',
        title: tPortal('workflow.cardAction.openChat'),
      });
    }
    if (nextColumn && LAUNCH_COLUMNS.has(card.columnId)) {
      actions.push({
        id: `transition:${nextColumn.id}`,
        icon: 'play_arrow',
        title: tPortal('workflow.cardAction.launchTo', { column: nextColumn.title }),
      });
    } else if (!card.displayColumnId && card.columnId === 'ready') {
      actions.push({
        id: 'orchestrate',
        icon: 'play_arrow',
        title: tPortal('workflow.cardAction.orchestrate'),
      });
    } else if (nextColumn) {
      actions.push({
        id: `transition:${nextColumn.id}`,
        icon: 'arrow_forward',
        title: tPortal('workflow.cardAction.moveTo', { column: nextColumn.title }),
      });
    }

    if (ACTIVE_CONTROL_COLUMNS.has(card.columnId)) {
      actions.push(
        { id: 'control:pause', icon: 'pause', title: tPortal('workflow.cardAction.pause') },
        { id: 'control:stop', icon: 'stop', title: tPortal('workflow.cardAction.stop') },
        { id: 'control:cancel', icon: 'cancel', title: tPortal('workflow.cardAction.cancel') },
      );
    }
    // Cross-project navigation: Home opens a card in its project tab; a project board opens the global parent.
    if (!this.#board?.projectId && projectName(card.projectId) !== card.projectId) {
      actions.push({
        id: 'open:project',
        icon: 'folder_open',
        title: tPortal('workflow.cardAction.openInProject', { project: projectName(card.projectId) }),
      });
    }
    if (this.#board?.projectId && card.parentCardId && !this.#cardById(card.parentCardId)) {
      actions.push({
        id: 'open:parent',
        icon: 'account_tree',
        title: tPortal('workflow.cardAction.openParent'),
      });
    }
    let activeRun = cardHasActiveRun(card);
    actions.push({
      id: 'delete',
      icon: 'delete',
      title: activeRun ? tPortal('workflow.cardAction.deleteBlocked') : tPortal('workflow.cardAction.delete'),
      kind: 'danger',
      disabled: activeRun,
    });
    if (!this.#pendingCardIds.has(card.id)) return actions;
    return actions.map(action => (action.id.startsWith('open:') ? action : {
      ...action,
      disabled: true,
    }));
  }

  // Memoization wrapper around #renderColumnHeader: an unchanged column config returns the SAME
  // element (no rebuild); a changed config with an OPEN settings popover keeps serving the stale
  // header and reconciles when the popover closes, so a silent refresh never eats an in-progress edit.
  #memoizedColumnHeader(column) {
    let automation = column.raw?.automation || column.automation || {};
    let key = JSON.stringify({
      id: column.id,
      title: column.title,
      description: column.description || '',
      count: column.count ?? null,
      boardMode: this.#board?.mode || '',
      boardVersion: this.#board?.version,
      projectId: this.#board?.projectId,
      automation,
    });
    let cached = this.#columnHeaderCache.get(column.id);
    if (cached) {
      if (cached.key === key) return cached.element;
      if (cached.element.querySelector('details[open]')) {
        cached.stale = true;
        return cached.element;
      }
    }
    let element = this.#renderColumnHeader(column);
    let entry = { key, element, stale: false };
    element.addEventListener('wb-column-settings-toggle', (event) => {
      let open = Boolean(/** @type {CustomEvent} */ (event).detail?.open);
      if (!open && entry.stale) {
        entry.stale = false;
        this.#columnHeaderCache.delete(column.id);
        this.#columnHeaderRevision += 1;
        this.#renderColumns();
      }
    });
    this.#columnHeaderCache.set(column.id, entry);
    return element;
  }

  #renderColumnHeader(column) {
    let automation = column.raw?.automation || column.automation || {};
    let summary = effectiveColumnAutomation(this.#board?.mode, automation);
    let executionTargets = asArray(this.#board?.transitions)
      .filter((edge) => edge.from === column.id)
      .map((edge) => this.#columnById(edge.to))
      .filter((destination) => destination?.automation?.action === 'execute')
      .map((destination) => ({ id: destination.id, title: destination.title }));
    let root = new WbColumnHeader();
    root.$ = {
      columnId: column.id,
      title: column.title || '',
      description: column.description || '',
      count: String(column.count),
      policyLabel: summary.label || '',
      policyKind: summary.kind || '',
      policyIcon: summary.icon || '',
      policyTitle: summary.title || '',
      trigger: automation.trigger || 'manual',
      action: automation.action || '',
      mode: automation.mode || 'manual',
      approvalMode: automation.approvalMode || '',
      agents: asArray(automation.agents).join(', '),
      parallelLimit: automation.parallelLimit ? String(automation.parallelLimit) : '',
      coordinator: automation.coordinator || 'project',
      executionTarget: automation.executionTarget || '',
      executionTargets,
      advance: automation.autoAdvance === false ? 'manual' : 'auto',
      resourceGroup: automation.resourceGroup || '',
      consultation: automation.consultation || '',
      escalation: automation.escalation || '',
      showCoordinator: automation.action === 'orchestrate' && !this.#board?.projectId,
      showExecutionTarget: automation.action === 'orchestrate',
      showParallelStage: automation.action === 'execute',
    };
    return root;
  }

  #onAddParallelStage(event) {
    let { columnId, stageId, control } = event.detail || {};
    if (!columnId || !this.#board) return;
    this.#withBusyControl(control, async () => {
      try {
        let { result } = await addParallelStage({
          boardId: this.#board.boardId,
          columnId: normalizeText(stageId),
          parallelTo: columnId,
          after: columnId,
          expectedVersion: this.#board.version,
        });
        if (!result.ok) throw new Error(result.failures[0].reason);
        await this.loadBoard({ reason: 'parallel-stage' });
      } catch (error) {
        this.#setBanner('error', errorMessage(error));
      }
    });
  }

  #onBoardHeaderClick(event) {
    let columnSave = event.target?.closest?.('[data-column-settings-save]');
    if (columnSave) {
      event.preventDefault();
      event.stopPropagation();
      this.saveColumnSettings(columnSave.dataset.columnSettingsSave);
      return;
    }
    let settings = event.target?.closest?.('[data-column-settings-panel]');
    if (!settings) return;
    event.stopPropagation();
  }

  #onBoardCardSelect(event) {
    let cardId = event.detail?.card?.id;
    if (cardId && cardId !== this.#selectedCardId) this.selectCard(cardId);
  }

  #onBoardCardAction(event) {
    let cardId = event.detail?.card?.id;
    let actionId = normalizeText(event.detail?.actionId);
    if (!cardId || !actionId) return;
    if (actionId.startsWith('transition:')) {
      this.requestTransition({
        cardId,
        toColumnId: actionId.slice('transition:'.length),
      });
      return;
    }
    if (actionId === 'orchestrate') {
      this.orchestrateCard({ cardId });
      return;
    }
    if (actionId.startsWith('control:')) {
      this.controlCard(actionId.slice('control:'.length), { cardId });
      return;
    }
    if (actionId === 'delete') {
      this.deleteCard({ cardId });
      return;
    }
    if (actionId === 'open:project') {
      let card = this.#cardById(cardId);
      navigate('workflow-board', '', { project: card?.projectId, card: cardId });
      return;
    }
    if (actionId === 'open:parent') {
      let card = this.#cardById(cardId);
      navigate('workflow-board', '', { project: null, card: card?.parentCardId });
      return;
    }
    if (actionId === 'open:chat') {
      let card = this.#cardById(cardId);
      let chatId = card?.entityRefs?.chatId;
      openChat(chatId);
      this.#dispatch('workflow-card-open', eventDetail(this.#board, card, {
        refType: 'chat',
        refId: chatId,
      }));
    }
  }

  #onBoardCardDrop(event) {
    let cardId = event.detail?.card?.id;
    let toColumnId = event.detail?.toColumnId;
    if (!cardId || !toColumnId) return;
    this.requestTransition({ cardId, toColumnId });
  }

  #publishSelection(reason = '', preserveEmpty = false) {
    setWorkflowBoardSelection({
      ...eventDetail(this.#board, this.#selectedCard(), { reason }),
    }, {
      preserveEmpty,
      scope: selectionScope(this),
    });
  }

  #setBanner(kind, message) {
    this.ref.statusBanner.hidden = false;
    this.ref.statusBanner.setAttribute('variant', kind);
    this.ref.statusBanner.textContent = message;
  }

  #clearBanner() {
    this.ref.statusBanner.hidden = true;
    this.ref.statusBanner.textContent = '';
    this.ref.statusBanner.removeAttribute('variant');
  }

  #dispatch(name, detail = {}, options = {}) {
    let event = new CustomEvent(name, {
      bubbles: true,
      composed: true,
      cancelable: Boolean(options.cancelable),
      detail,
    });
    this.dispatchEvent(event);
    return event;
  }
}

WorkflowBoard.template = template;
WorkflowBoard.rootStyles = cssShared + cssLocal;
WorkflowBoard.reg('pg-workflow-board');

export default WorkflowBoard;
