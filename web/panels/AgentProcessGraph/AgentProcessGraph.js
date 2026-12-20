import { renderProcessSteps } from './process-steps.js';
import { Symbiote } from '@symbiotejs/symbiote';
import { getRoute, parseQuery } from 'symbiote-ui/layout';
import { sharedUiStyles } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/canvas';
import 'symbiote-ui/ui/control';
import { tPortal } from '../../common/localization.js';
import { persistLayout, persistUiValue, readLayout, readUiValue } from '../../common/ui-state.js';
import { state as dashState, events as dashEvents, emit as dashEmit } from '../../dashboard-state.js';
import {
  buildAgentProcessCanvasGraphModel,
  buildAgentProcessGraphModel,
  buildHistoryGraph,
  safePromptHintPreview,
  summarizeAgentProcessGraphModel,
} from '../../services/agent-process-graph.js';
import { nodeDetailLines } from '../../services/graph-node-details.js';
import { updateProcessGraph } from '../../services/process-graph-updates.js';
import { processFrame, GRAPH_WINDOWS, filterChatsAsOf, filterChatsByWindow, historySpan, normalizeGraphWindow, LEVEL_DEFAULT_WINDOW } from '../../services/graph-time-window.js';
import { fetchDevelopmentMap } from '../../services/orchestration-development-map.js';
import { createHiddenRefresh } from '../../common/hidden-refresh.js';
import { panelWorkspaceProject } from '../../common/workspace-scope.js';
import { followProcess, portalCycle } from '../../services/portal-client.js';
import { stateSync } from '../../state-sync.js';
import template from './AgentProcessGraph.tpl.js';
import css from './AgentProcessGraph.css.js';

const DEFAULT_LAYOUT_ALGORITHM = 'organic';
const LAYOUT_ALGORITHMS = new Set(['organic', 'oil-cloud', 'spring']);
const LAYOUT_ALGORITHM_PATH = 'ui/preferences/agentProcessGraph/layoutAlgorithm';
const LAYOUT_ALGORITHM_KEY = 'agent-process-graph:layout-algorithm';

function activeRouteChatId() {
  let route = getRoute();
  let globals = parseQuery(route.query);
  return globals.chat || dashState.activeChatId || null;
}

function processGraphLayoutKey(chatId) {
  return `agent-process-graph:${encodeURIComponent(String(chatId || 'active'))}:layout`;
}

function normalizeLayoutSnapshot(snapshot) {
  return snapshot && typeof snapshot === 'object' ? snapshot : null;
}

function normalizeLayoutAlgorithm(value) {
  let normalized = String(value || '').trim();
  return LAYOUT_ALGORITHMS.has(normalized) ? normalized : DEFAULT_LAYOUT_ALGORITHM;
}

function isLayoutSnapshotUsable(snapshot, canvasModel = {}) {
  if (!snapshot || typeof snapshot !== 'object') return false;
  let nodes = Array.isArray(canvasModel.nodes) ? canvasModel.nodes : [];
  if (nodes.length <= 1) return true;
  let positions = snapshot.positions && typeof snapshot.positions === 'object'
    ? snapshot.positions
    : {};
  let nodeIds = new Set(nodes.map(node => node.id));
  let matchedPositions = Object.keys(positions).filter(id => nodeIds.has(id)).length;
  return matchedPositions >= Math.max(2, Math.ceil(nodes.length * 0.5));
}

function findGraphNode(model = {}, nodeId = '') {
  let nodes = Array.isArray(model.nodes) ? model.nodes : [];
  return nodes.find(node => node?.id === nodeId) || null;
}

function normalizeMessageIndex(value) {
  let index = Number(value);
  return Number.isInteger(index) && index >= 0 ? index : null;
}

function formatDurationMs(value) {
  let ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  let seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds >= 10 ? 0 : 1)}s`;
  let minutes = Math.floor(seconds / 60);
  let rest = Math.round(seconds % 60);
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function compactMapLabel(value = '', limit = 54) {
  let text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit - 3)}...` : text;
}

function formatDevelopmentTool(tool = null) {
  if (!tool) return '';
  return [
    tool.name || 'tool',
    tool.detailLabel || tool.detail || '',
    tool.status || 'unknown',
    formatDurationMs(tool.usageMs ?? tool.elapsedMs ?? tool.durationMs),
    tool.timingSource || '',
  ].filter(Boolean).join(' · ');
}

function formatDevelopmentLiveness(liveness = null) {
  if (!liveness) return '';
  let state = liveness.state || '';
  let details = [];
  if (liveness.warningTaskCount) details.push(`${liveness.warningTaskCount} warning`);
  if (liveness.noEventTaskCount) details.push(`${liveness.noEventTaskCount} no events`);
  if (liveness.quietTaskCount) details.push(`${liveness.quietTaskCount} quiet`);
  if (liveness.coldStartTaskCount) details.push(`${liveness.coldStartTaskCount} cold`);
  return [state, details.join(', ')].filter(Boolean).join(' · ');
}

function developmentMapSubagents(map = {}) {
  let rootChatId = map.rootChatId || map.subagentMap?.rootChatId || null;
  return asArray(map.activityMap?.subagents?.length ? map.activityMap.subagents : map.subagentMap?.nodes)
    .filter(node => node?.chatId && (!rootChatId || node.chatId !== rootChatId))
    .slice(0, 6);
}

function getNodeChatEventTarget(node = {}) {
  let params = node?.params || {};
  let chatId = params.chatId || params.sourceChatId || null;
  let messageIndex = normalizeMessageIndex(params.messageIndex);
  if (messageIndex == null) messageIndex = normalizeMessageIndex(params.sourceMessageIndex);
  if (!chatId || messageIndex == null) return null;
  return {
    nodeId: node.id,
    chatId,
    messageIndex,
  };
}

function setRouteChatId(chatId) {
  if (!chatId || !globalThis.location) return;
  let hash = globalThis.location.hash || '#agent-chat';
  let body = hash.startsWith('#') ? hash.slice(1) : hash;
  let separatorIndex = body.indexOf('?');
  let routeName = separatorIndex >= 0 ? body.slice(0, separatorIndex) : body;
  let query = separatorIndex >= 0 ? body.slice(separatorIndex + 1) : '';
  let params = new URLSearchParams(query);
  params.set('chat', chatId);
  globalThis.location.hash = `${routeName || 'agent-chat'}?${params.toString()}`;
}

/**
 * @typedef {HTMLElement & {
 *   getScrollContainer?: () => HTMLElement | null,
 *   findMessageItem?: (messageIndex: number) => HTMLElement | null,
 *   updateScrollBottomButton?: () => void,
 * }} ChatTranscriptHost
 */

/**
 * @typedef {{
 *   transcript?: ChatTranscriptHost | null,
 *   container?: HTMLElement | null,
 *   item?: HTMLElement | null,
 * }} ChatMessageTarget
 */

/**
 * @param {number} messageIndex
 * @returns {ChatMessageTarget}
 */
function findChatMessageTarget(messageIndex) {
  let transcript = /** @type {ChatTranscriptHost | null} */ (document.querySelector('pg-agent-chat chat-transcript')
    || document.querySelector('chat-workspace chat-transcript')
    || document.querySelector('chat-transcript'));
  let container = transcript?.getScrollContainer?.() || transcript?.querySelector?.('.chat-messages') || null;
  let item = transcript?.findMessageItem?.(messageIndex) || null;
  return { transcript, container, item };
}

/**
 * @param {ChatMessageTarget} [target]
 */
function scrollChatMessageTargetIntoView({ transcript, container, item } = {}) {
  if (!container || !item) {
    item?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    return;
  }

  let maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
  let targetTop = item.offsetTop - Math.max(0, (container.clientHeight - item.offsetHeight) / 2);
  targetTop = Math.min(maxScrollTop, Math.max(0, targetTop));
  if (typeof container.scrollTo === 'function') {
    container.scrollTo({ top: targetTop, behavior: 'smooth' });
  } else {
    container.scrollTop = targetTop;
  }
  transcript?.updateScrollBottomButton?.();
}

async function fetchJson(url, options = {}) {
  let res = await fetch(url, options);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function unpackEvent([ts, type, messageIndex, name, status, end, chatId]) {
  return { ts, type, messageIndex, name, status, end, chatId };
}

function collectDescendantMetas(chats = [], rootChatId, limit = 24) {
  let result = [];
  let queue = [rootChatId];
  let seen = new Set([rootChatId]);

  while (queue.length && result.length < limit) {
    let parentId = queue.shift();
    for (let chat of chats) {
      if (!chat?.id || chat.parentChatId !== parentId || seen.has(chat.id)) continue;
      seen.add(chat.id);
      result.push(chat);
      queue.push(chat.id);
      if (result.length >= limit) break;
    }
  }
  return result;
}

export class AgentProcessGraph extends Symbiote {
  init$ = {};
  _processChat = null;
  _processMap = null;
  _processError = '';
  _historyRevision = 0;
  _historyReaders = [];

  // Route changes and chat events while the workspace is hidden refresh nothing; one refresh runs when it is shown.
  _hiddenRefresh = createHiddenRefresh(() => this._scheduleRefresh(0));

  suspendLayout(context) {
    this._hiddenRefresh.suspend(context);
    if (context?.reason !== 'layout-move') {
      this._stopProcess();
      this._pauseHistory();
      this._refreshTicket = null;
      this._hiddenRefresh.postpone();
    }
  }

  resumeLayout(context) {
    this._hiddenRefresh.resume(context);
  }

  initCallback() {
    this._canvasGraph = /** @type {import('../../../types/symbiote-ui-elements').CanvasGraph | null} */ (this.querySelector('canvas-graph'));
    this._empty = /** @type {HTMLElement | null} */ (this.querySelector('[data-empty]'));
    this._stats = this.ref.stats || this.querySelector('.apg-stats');
    this._emptyText = this.ref.emptyText || this.querySelector('[ref="emptyText"]');
    this._developmentMapSummary = this.ref.developmentMapSummary || this.querySelector('[data-development-map-summary]');
    this._layoutAlgorithmSelect = this.ref.layoutAlgorithm || this.querySelector('[data-field="layout-algorithm"]');
    this._emptyText.textContent = tPortal('text.noChatsNew');
    this._onLayoutSnapshot = (event) => this._persistLayoutSnapshot(event.detail);
    this._canvasGraph?.addEventListener('layout-snapshot', this._onLayoutSnapshot);
    this._onGraphNodeSelected = (event) => this._handleGraphNodeSelected(event.detail || {});
    this._canvasGraph?.addEventListener('file-selected', this._onGraphNodeSelected);

    this.querySelector('[data-action="fit"]')?.addEventListener('click', () => this._fit());
    this.querySelector('[data-action="refresh"]')?.addEventListener('click', () => {
      this._historyRevision++;
      this._stopProcess();
      this._scheduleRefresh(0);
    });
    this._steps = /** @type {HTMLElement} */ (this.querySelector('.apg-steps'));
    let toolbar = /** @type {HTMLElement} */ (this.querySelector('.apg-toolbar'));
    this._toolbarObserver = new ResizeObserver(() => {
      this._steps.style.setProperty('--steps-top', (toolbar.offsetTop + toolbar.offsetHeight + 5) + 'px');
    });
    this._toolbarObserver.observe(toolbar);
    this._mode = /** @type {HTMLSelectElement} */ (this.querySelector('[data-field="presentation"]'));
    this._mode.addEventListener('change', () => this._scheduleRefresh(0));
    this._levelPicker = /** @type {HTMLSelectElement} */ (this.querySelector('[data-field="level"]'));
    this._cardPicker = /** @type {HTMLSelectElement} */ (this.querySelector('[data-field="card"]'));
    this._from = /** @type {HTMLInputElement} */ (this.querySelector('[data-field="from"]'));
    this._to = /** @type {HTMLInputElement} */ (this.querySelector('[data-field="to"]'));
    if (!activeRouteChatId() && location.hash.startsWith('#dashboard')) this._levelPicker.value = 'dashboard';
    this._levelPicker.addEventListener('change', () => {
      this._resetReplay?.();
      this._timeWindow = null;
      this._from.hidden = this._to.hidden = true;
      this._scheduleRefresh(0);
    });
    this._onTaskView = /** @param {CustomEvent} event */ (event) => {
      let { detail } = event;
      if (detail.chatId !== activeRouteChatId()) return;
      this._levelPicker.value = 'auto';
      this._from.hidden = this._to.hidden = true;
      this._targetCard = null;
      this._timeWindow = null;
      this._refreshTicket = null;
      this._resetReplay?.();
      this._scheduleRefresh(0);
    };
    dashEvents.addEventListener('orchestrator-view-changed', this._onTaskView);
    this._cardPicker.addEventListener('change', () => {
      let chatId = activeRouteChatId();
      let cardId = this._cardPicker.value;
      this._resetReplay?.();
      this._refreshTicket = null;
      this._targetCard = cardId;
      if (this._levelPicker.value === 'auto') this._levelPicker.value = 'task';
      if (this._levelPicker.value === 'task') dashEmit('graph-task-selected', { chatId, cardId });
      this._scheduleRefresh(0);
    });
    for (let input of [this._from, this._to]) input.addEventListener('change', () => this._scheduleRefresh(0));
    let timeWindowSelect = /** @type {HTMLSelectElement} */ (this.querySelector('[data-field="time-window"]'));
    if (timeWindowSelect) {
      timeWindowSelect.value = normalizeGraphWindow(this._timeWindow ?? LEVEL_DEFAULT_WINDOW.task);
      timeWindowSelect.addEventListener('change', () => {
        this._timeWindow = timeWindowSelect.value;
        this._from.hidden = this._to.hidden = this._timeWindow !== 'custom';
        this._scheduleRefresh(0);
      });
    }
    this._bindReplayControls();
    this.querySelector('[data-action="follow"]')?.addEventListener('click', event => {
      this._follow = !this._follow;
      if (event.currentTarget instanceof Element) event.currentTarget.setAttribute('aria-pressed', String(this._follow));
      if (this._follow) this._scheduleRefresh(0);
    });
    this._layoutAlgorithm = normalizeLayoutAlgorithm(
      readUiValue(LAYOUT_ALGORITHM_PATH, LAYOUT_ALGORITHM_KEY, DEFAULT_LAYOUT_ALGORITHM),
    );
    this._syncLayoutAlgorithmControl();
    this._applyLayoutAlgorithm({ restart: false });
    this._onLayoutAlgorithmChange = () => this._handleLayoutAlgorithmChange();
    this._layoutAlgorithmSelect?.addEventListener('change', this._onLayoutAlgorithmChange);

    this._onRoute = event => {
      // A sidebar selection can reopen the same project chat after the MAIN view.
      if (event.type === 'active-chat-changed' && event.detail?.id && !event.detail.fromRoute) {
        this._scopeChatId = null;
        this._refreshTicket = null;
      }
      this._scheduleRefresh(0);
    };
    this._onChatUpdate = (event) => this._handleChatUpdate(event.detail || {});
    this._onChatsUpdate = () => this._scheduleRefresh(120);
    this._onChatLiveUpdate = (event) => this._handleChatLiveUpdate(event.detail || {});

    window.addEventListener('hashchange', this._onRoute);
    dashEvents.addEventListener('active-chat-changed', this._onRoute);
    dashEvents.addEventListener('chat-updated', this._onChatUpdate);
    dashEvents.addEventListener('chats-updated', this._onChatsUpdate);
    dashEvents.addEventListener('chat-live-updated', this._onChatLiveUpdate);

    this._resizeObserver = new ResizeObserver(() => {
      if (!this.clientWidth || !this.clientHeight) {
        this._visibleWidth = 0;
        this._refreshTicket = null;
        this._stopProcess();
        this._pauseHistory();
        return;
      }
      if (this.clientWidth && !this._visibleWidth) this._scheduleRefresh(0);
      this._visibleWidth = this.clientWidth;
      if (!this._hasRestoredLayout) this._fit({ soft: true });
    });
    this._resizeObserver.observe(this);

    this._scheduleRefresh(0);
  }

  // A layout move disconnects and reconnects the panel without a new initCallback, so teardown waits for destroy.
  destroyCallback() {
    this._refreshTicket = null;
    this._stopProcess();
    this._pauseHistory();
    dashEvents.removeEventListener('orchestrator-view-changed', this._onTaskView);
    window.removeEventListener('hashchange', this._onRoute);
    dashEvents.removeEventListener('active-chat-changed', this._onRoute);
    dashEvents.removeEventListener('chat-updated', this._onChatUpdate);
    dashEvents.removeEventListener('chats-updated', this._onChatsUpdate);
    dashEvents.removeEventListener('chat-live-updated', this._onChatLiveUpdate);
    this._layoutAlgorithmSelect?.removeEventListener('change', this._onLayoutAlgorithmChange);
    this._toolbarObserver?.disconnect();
    this._resizeObserver?.disconnect();
    clearTimeout(this._refreshTimer);
    clearInterval(this._replayTimer);
    clearTimeout(this._expiryTimer);
    clearTimeout(this._fitFallbackTimer);
    if (this._canvasGraph && this._layoutTickHandler) {
      this._canvasGraph.removeEventListener('layout-tick', this._layoutTickHandler);
      this._canvasGraph.removeEventListener('layout-done', this._layoutDoneHandler);
    }
    this._canvasGraph?.removeEventListener('layout-snapshot', this._onLayoutSnapshot);
    this._canvasGraph?.removeEventListener('file-selected', this._onGraphNodeSelected);
    clearTimeout(this._chatSyncTimer);
    this._clearChatSyncHighlight();
  }

  _handleChatUpdate(detail = {}) {
    if (portalCycle && detail.source === 'monitor') return;
    let chatId = activeRouteChatId();
    if (!chatId || !detail.id || detail.id === chatId || this._childChatIds?.has(detail.id)) {
      this._scheduleRefresh(120);
    }
  }

  _handleChatLiveUpdate(detail = {}) {
    if (detail.source === 'meta') return;
    let eventChatId = detail.id || detail.chatId || null;
    let chatId = activeRouteChatId();
    if (!chatId || !eventChatId) return;
    if (eventChatId === chatId || this._childChatIds?.has(eventChatId)) {
      this._historyRevision++;
      this._scheduleRefresh(detail.source === 'pull' ? 0 : 35);
    }
  }

  _pauseHistory() {
    if (this._historyScope) this._historyRevision++;
    this._historyScope = null;
    for (let off of this._historyReaders.splice(0)) off();
  }

  _historyChange(key, records, ops) {
    if (!this._historyScope) return;
    let { projectId, cardId } = this._historyScope;
    if (ops && (cardId || projectId)) {
      let touches = ops.some(op => {
        let [type, id] = op.path.split('/');
        if (type !== key) return false;
        if (!id) return true;
        let record = records?.[id];
        if (type === 'orchestratorInboxes') return !projectId || !record || record.projectId === projectId;
        let target = type === 'workflowCards' ? id : record?.cardId ?? this._history?.runs.find(run => run.id === id)?.cardId;
        if (cardId) return target === cardId;
        return stateSync.get('workflowCards')?.[target]?.projectId === projectId
          || this._history?.cards.some(card => card.id === target);
      });
      if (!touches) return;
    }
    this._historyRevision++;
    if (this._replayAt == null) this._scheduleRefresh();
  }

  _stopProcess() {
    this._processChat = null;
    this._offProcess?.();
    this._offProcess = null;
    this._processMap = null;
    this._processError = '';
  }

  _followProcess(chatId) {
    if (this._processChat === chatId) return;
    this._stopProcess();
    if (!chatId) return;
    this._processChat = chatId;
    this._offProcess = followProcess(chatId, (snapshot, meta) => {
      if (this._processChat !== chatId) return;
      if (!snapshot && meta?.clear === false) return;
      this._processMap = snapshot;
      this._processError = '';
      this._scheduleRefresh(0);
    }, error => {
      if (this._processChat !== chatId) return;
      this._processMap = null;
      this._processError = error.message || String(error);
      this._scheduleRefresh(0);
    });
  }

  _scheduleRefresh(delay = 80) {
    clearTimeout(this._refreshTimer);
    if (this._hiddenRefresh.postpone() || !this.clientWidth) return;
    this._refreshTimer = setTimeout(() => {
      if (!this._hiddenRefresh.postpone() && this.clientWidth && this.clientHeight) this._refresh();
    }, delay);
  }

  async _refresh() {
    this._hiddenRefresh.done();
    let chatId = activeRouteChatId();
    let ticket = this._refreshTicket = Symbol();
    clearTimeout(this._expiryTimer);
    if (this._scopeChatId !== chatId) {
      this._scopeChatId = chatId;
      if (chatId) {
        this._levelPicker.value = 'auto';
        this._targetCard = null;
        this._timeWindow = null;
        this._from.hidden = this._to.hidden = true;
        this._resetReplay?.();
      }
    }
    let selected = this._levelPicker.value;
    let meta = dashState.chats?.find(item => item.id === chatId || item.previousChatIds?.includes(chatId));
    let ownProject = panelWorkspaceProject(this);
    if (portalCycle && ownProject && meta?.projectId !== ownProject) {
      this._stopProcess();
      this._pauseHistory();
      return this._renderEmpty(tPortal('text.selectChat'));
    }
    let view = dashState.orchestratorViews.get(chatId);
    if (!view && selected === 'auto' && meta?.activeGoalId) {
      let task = meta.workflowTasks?.find(item => item.goalId === meta.activeGoalId);
      if (task) view = 'task:' + task.id;
    }
    if (view?.startsWith('task:')) meta = { ...meta, workItemKey: view.slice(5) };
    let level = selected === 'auto' ? (meta?.workItemKey ? 'task' : meta?.workflowTasks && meta.projectId ? 'project' : meta?.isMain ? 'global' : null) : selected;
    if (level) {
      this._stopProcess();
      try {
        await this._showHistory(level, meta, ticket);
      } catch (error) {
        if (ticket === this._refreshTicket) this._renderEmpty(error.message);
      }
      return;
    }
    this._steps.hidden = true;
    this._pauseHistory();
    this._canvasGraph.hidden = false;
    this._mode.hidden = true;
    this._cardPicker.hidden = true;
    if (!chatId) {
      this._stopProcess();
      this._renderEmpty(tPortal('text.noChatsNew'));
      return;
    }

    try {
      let chat = meta;
      if (!chat) {
        this._stopProcess();
        return this._renderEmpty(tPortal('text.selectChat'));
      }
      let chats = dashState.chats || [];
      if (portalCycle) {
        chats = chats.filter(item => (item.projectId || null) === (chat.projectId || null));
        this._followProcess(this._replayAt == null ? chat.id : null);
        if (this._processError) return this._renderEmpty(tPortal('text.errorWithMessage', { message: this._processError }));
        if (this._replayAt == null && !this._processMap) return this._renderEmpty(tPortal('text.loading'));
      }
      let chatChanged = this._currentChatId !== chat.id;
      this._currentChatId = chat.id;
      let childChats = collectDescendantMetas(chats, chat.id);
      this._childChatIds = new Set(childChats.map(child => child.id));
      let agents = [];
      let developmentMap = portalCycle ? this._processMap : await fetchDevelopmentMap({
        chatId: chat.id,
        taskId: chat.pendingTaskId || '',
      }).catch(() => null);

      if (ticket !== this._refreshTicket) return;
      this._replaySpan = historySpan([chat, ...childChats]);
      let timeWindow = normalizeGraphWindow(this._timeWindow ?? LEVEL_DEFAULT_WINDOW.task);
      let windowOptions = { window: timeWindow, now: Date.now(), rootId: chat.id };
      if (this._replayAt != null) {
        chat = filterChatsAsOf([chat], this._replayAt)[0];
        if (!chat) return this._renderEmpty('No events at this time');
        developmentMap = null;
        chats = filterChatsAsOf(chats, this._replayAt);
        childChats = filterChatsAsOf(childChats, this._replayAt);
      } else {
        chats = filterChatsByWindow(chats, windowOptions);
        childChats = filterChatsByWindow(childChats, windowOptions);
      }
      let graphModel = buildAgentProcessGraphModel({ chat, chats, childChats, agents, developmentMap });
      let canvasModel = buildAgentProcessCanvasGraphModel(graphModel);
      let savedSnapshot = normalizeLayoutSnapshot(readLayout(processGraphLayoutKey(chat.id)));
      let layoutSnapshot = isLayoutSnapshotUsable(savedSnapshot, canvasModel) ? savedSnapshot : null;
      this._layoutKey = processGraphLayoutKey(chat.id);
      this._rootNodeId = graphModel.metadata.rootNodeId || canvasModel.rootNodes?.[0] || null;
      this._hasRestoredLayout = Boolean(layoutSnapshot);
      this._nodeCount = canvasModel.nodes?.length || 0;
      this._lastModel = graphModel;
      this._attachNodeDetails(graphModel, canvasModel);
      let initial = chatChanged || !this._lastCanvasModel?.nodes.length;
      let replaced = updateProcessGraph(this._canvasGraph, chatChanged ? null : this._lastCanvasModel, canvasModel, () => {
        this._applyLayoutAlgorithm({ restart: false });
        this._canvasGraph?.setLayoutSnapshot?.(layoutSnapshot || null);
      });
      this._lastCanvasModel = canvasModel;
      this._followNode(graphModel, chat);
      this._renderStats(graphModel);
      this._renderDevelopmentMapSummary(developmentMap);
      this._setEmpty(false);
      if (replaced && initial) this._fitAfterLayout({ restoreLayout: Boolean(layoutSnapshot) && !chatChanged });
    } catch (err) {
      if (ticket === this._refreshTicket) this._renderEmpty(`${tPortal('text.error')}: ${err.message}`);
    }
  }

  async _showHistory(level, meta, ticket) {
    if (portalCycle && !this._historyReaders.length) {
      for (let key of ['workflowCards', 'workflowRuns', 'orchestratorInboxes']) {
        this._historyReaders.push(stateSync.on(key, (records, path, ops) => this._historyChange(path, records, ops)));
      }
    }
    let revision = this._historyRevision;
    let detail = level === 'task' || level === 'archive';
    let projectId = level === 'project' ? meta?.projectId ?? dashState.activeProjectId : null;
    if (level === 'project' && !projectId) return this._renderEmpty('Select a project');
    let selected = this._targetCard || (level === 'task' && meta?.workItemKey) || this._cardPicker.value;
    if (detail && level === 'task' && meta?.workflowTasks?.length) projectId = meta.projectId;
    let key = [level, projectId, detail ? selected : null].join(':');
    this._historyScope = { projectId, cardId: detail && selected };
    let reusable = this._replayAt != null || (portalCycle && revision === this._loadedRevision);
    let history = reusable && this._historyKey === key ? this._history : null;
    if (!history) {
      let params = new URLSearchParams();
      if (projectId) params.set('projectId', projectId);
      let overview = level === 'task' && meta?.workflowTasks?.length
        ? { cards: meta.workflowTasks }
        : await fetchJson('/api/chats/process-history?' + params);
      if (ticket !== this._refreshTicket) return;
      this._cardPicker.hidden = !detail;
      history = overview;
      if (detail) {
        let cards = overview.cards.filter(card => level !== 'archive' || card.closed);
        if (level === 'task' && meta?.workflowTasks?.length) {
          let ids = new Set(meta.workflowTasks.map(task => task.id));
          cards = cards.filter(card => ids.has(card.id));
        }
        this._cardPicker.replaceChildren(...cards.map(card => new Option(card.title || card.id, card.id)));
        if (!cards.length) return this._renderEmpty('No tasks');
        if (level === 'task' && meta?.workItemKey && !cards.some(card => card.id === selected)) return this._renderEmpty('Task unavailable');
        if (cards.some(card => card.id === selected)) this._cardPicker.value = selected;
        this._targetCard = null;
        history = await fetchJson('/api/chats/process-history?compact=1&cardId=' + encodeURIComponent(this._cardPicker.value));
        history.events = history.events.map(unpackEvent);
        for (let run of history.runs) run.events = run.events.map(unpackEvent);
        if (ticket !== this._refreshTicket) return;
      }
      this._historyKey = detail ? [level, projectId, this._cardPicker.value].join(':') : key;
      this._loadedRevision = revision;
      this._history = history;
    }
    let windowName = this._timeWindow ?? LEVEL_DEFAULT_WINDOW[level];
    /** @type {HTMLSelectElement} */ (this.querySelector('[data-field="time-window"]')).value = windowName;
    let custom = windowName === 'custom';
    let live = this._replayAt == null && !custom;
    let end = custom && this._to.value ? Date.parse(this._to.value) : live && portalCycle ? Date.now() : history.at;
    let at = this._replayAt ?? end;
    let from = custom ? Date.parse(this._from.value) || 0 : Math.max(0, at - GRAPH_WINDOWS[windowName]);
    if (from > end) return this._renderEmpty('Choose an earlier start');
    this._replaySpan = { from: Math.max(custom ? from : 0, history.runs.reduce((min, run) => Math.min(min, run.start), end)), to: end };
    let frame = processFrame(history, { at, from, live });
    let model = buildHistoryGraph(history, frame, { level, live, from });
    if (!model.nodes.length) return this._renderEmpty('No recorded activity');
    this._mode.hidden = !detail;
    this._steps.hidden = !detail || this._mode.value !== 'steps';
    this._canvasGraph.hidden = !this._steps.hidden;
    if (!this._steps.hidden) renderProcessSteps(this._steps, history.cards[0], frame, live);
    let canvas = buildAgentProcessCanvasGraphModel(model);
    let changed = this._layoutKey !== processGraphLayoutKey(key);
    this._layoutKey = processGraphLayoutKey(key);
    if (!changed && (level === 'global' || level === 'dashboard') && this._previousFrame?.at <= frame.at) {
      let ids = new Set(model.nodes.map(node => node.id));
      if (this._lastModel?.nodes.some(node => !ids.has(node.id))) this._fadePreviousFrame();
    }
    this._lastModel = model;
    this._childChatIds = new Set(history.runs.map(run => run.chatId));
    this._rootNodeId = model.metadata.rootNodeId;
    this._nodeCount = canvas.nodes.length;
    if (changed) this._canvasGraph?.setLayoutSnapshot?.(normalizeLayoutSnapshot(readLayout(this._layoutKey)));
    this._attachNodeDetails(model, canvas);
    updateProcessGraph(this._canvasGraph, changed ? null : this._lastCanvasModel, canvas);
    this._lastCanvasModel = canvas;
    if (this._steps.hidden && !changed && this._previousFrame?.at <= frame.at) {
      let before = new Map(this._previousFrame.runs.map(run => [run.id, run]));
      let visible = new Set(model.nodes.map(node => node.id));
      let incoming = new Map(model.edges.filter(edge => edge.label !== 'retry')
        .map(edge => [edge.target.nodeId, edge.source.nodeId]));
      for (let run of frame.runs) {
        if (!visible.has(run.id)) continue;
        let last = before.get(run.id);
        if (!last && run.start > this._previousFrame.at) this._canvasGraph.queueTransitionMarkers?.(run.cardId, [run.id]);
        else if (last && !last.end && run.end) this._canvasGraph.queueTransitionMarkers?.(run.id, [run.cardId]);
        else if (last && run.events.some(event => event.type === 'tool' && event.ts > this._previousFrame.at)) {
          this._canvasGraph.queueTransitionMarkers?.(incoming.get(run.id) ?? run.cardId, [run.id], { transitionMs: 400 });
          this._canvasGraph.pulseNode?.(run.id, 800);
        }
      }
    }
    this._previousFrame = frame;
    if (!this._steps.hidden && this._follow) {
      let rows = this._steps.querySelectorAll('li');
      let focus = this._steps.querySelector('li[data-status="running"]') ?? rows[frame.runs.length - 1];
      if (focus instanceof HTMLElement) this._steps.scrollTop = focus.offsetTop - this._steps.clientHeight / 2;
    } else this._followNode(model, meta ?? {});
    this._renderStats(model);
    this._renderDevelopmentMapSummary(null);
    this._setEmpty(false);
    if (!this._canvasGraph.hidden && !this._follow && (changed || this._wasSteps)) this._fitAfterLayout();
    this._wasSteps = !this._steps.hidden;
    if (live && Number.isFinite(GRAPH_WINDOWS[windowName])) {
      let next = frame.runs.reduce((time, run) => run.end > from ? Math.min(time, run.end - from) : time, Infinity);
      if (Number.isFinite(next)) this._expiryTimer = setTimeout(() => this._scheduleRefresh(0), next + 50);
    }
  }

  // Preserve the outgoing pixels only. Removed nodes are no longer interactive.
  _fadePreviousFrame() {
    let canvas = this._canvasGraph.querySelector('canvas');
    if (!canvas?.width || !canvas.height || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let layer = document.createElement('canvas');
    layer.width = canvas.width;
    layer.height = canvas.height;
    layer.style.pointerEvents = 'none';
    layer.setAttribute('aria-hidden', 'true');
    let context = layer.getContext('2d');
    if (!context) return;
    context.drawImage(canvas, 0, 0);
    canvas.after(layer);
    let fade = layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 360, easing: 'ease-out' });
    fade.onfinish = fade.oncancel = () => layer.remove();
  }

  _renderStats(model) {
    let summary = summarizeAgentProcessGraphModel(model);
    let developmentMap = summary.metadata.developmentMap || null;
    if (!this._stats) return;
    if (!this._steps.hidden && summary.metadata.stageCount != null) {
      this._stats.replaceChildren(this._stat('stages', summary.metadata.stageCount), this._stat('tools', summary.metadata.toolCount));
      return;
    }
    let stats = [
      this._stat('nodes', summary.nodes),
      this._stat('edges', summary.edges),
      this._stat('tools', summary.metadata.toolCount || 0),
      this._stat('files', summary.metadata.fileCount || 0),
      this._stat('agents', summary.metadata.childChatCount || 0),
    ];
    if (developmentMap) {
      stats.push(
        this._stat('tasks', `${developmentMap.runningTasks}/${developmentMap.totalTasks}`),
        this._stat('live tools', developmentMap.latestToolCount || 0),
        this._stat('tool time', formatDurationMs(developmentMap.toolUsageMs) || '0ms'),
      );
    }
    // The canvas draws no node description, so the model and effort of the open chat are written here.
    let root = model.nodes.find(node => node.id === model.metadata.rootNodeId);
    if (root?.metadata?.description) {
      let run = document.createElement('span');
      run.className = 'graph-explorer-stat apg-run';
      run.textContent = root.metadata.description;
      run.toggleAttribute('data-mismatch', root.params.effortMismatch === true);
      stats.unshift(run);
    }
    this._stats.replaceChildren(...stats);
  }

  _stat(label, value) {
    let item = document.createElement('span');
    item.className = 'graph-explorer-stat';
    item.innerHTML = `<span class="graph-explorer-stat-val">${String(value)}</span> ${label}`;
    return item;
  }

  _renderDevelopmentMapSummary(map) {
    if (!this._developmentMapSummary) return;
    this._developmentMapSummary.replaceChildren();
    if (!map) {
      this._developmentMapSummary.hidden = true;
      return;
    }

    let activityMap = map.activityMap || {};
    let usage = activityMap.summary || map.usage || {};
    let latestTools = Array.isArray(activityMap.latestTools)
      ? activityMap.latestTools.slice(0, 4)
      : Array.isArray(map.latestTools) ? map.latestTools.slice(0, 4) : [];
    let subagents = developmentMapSubagents(map);
    let hints = Array.isArray(activityMap.promptHints)
      ? activityMap.promptHints.slice(0, 3)
      : Array.isArray(map.promptHintMap?.hints) ? map.promptHintMap.hints.slice(0, 3) : [];

    let header = document.createElement('div');
    header.className = 'apg-map-summary-head';
    header.append(
      this._summaryMetric('Tasks', `${usage.runningTasks || 0}/${usage.totalTasks || 0}`),
      this._summaryMetric('Agents', usage.subagents || 0),
      this._summaryMetric('Tools', usage.toolUses || 0),
      this._summaryMetric('Time', formatDurationMs(usage.toolUsageMs) || '0ms'),
      this._summaryMetric('Live', formatDevelopmentLiveness(usage.liveness) || 'idle'),
    );
    this._developmentMapSummary.append(header);

    if (activityMap.stateError || map.stateError) {
      let error = document.createElement('div');
      error.className = 'apg-map-summary-error';
      error.textContent = activityMap.stateError || map.stateError;
      this._developmentMapSummary.append(error);
    }

    if (latestTools.length) {
      let tools = document.createElement('div');
      tools.className = 'apg-map-summary-list';
      for (let tool of latestTools) {
        let item = document.createElement('div');
        item.className = 'apg-map-summary-row';
        item.textContent = formatDevelopmentTool(tool);
        tools.append(item);
      }
      this._developmentMapSummary.append(tools);
    }

    if (subagents.length) {
      let agentList = document.createElement('div');
      agentList.className = 'apg-map-summary-subagents';
      for (let node of subagents) {
        let item = document.createElement('div');
        item.className = 'apg-map-summary-subagent';
        let title = document.createElement('span');
        title.className = 'apg-map-summary-subagent-title';
        title.textContent = [
          compactMapLabel(node.agent || node.name || 'agent'),
          `${node.runningTaskCount || 0}/${node.totalTaskCount || 0} tasks`,
          formatDurationMs(node.totalElapsedMs),
          formatDevelopmentLiveness(node.liveness),
        ].filter(Boolean).join(' · ');
        item.append(title);
        let toolText = formatDevelopmentTool(node.latestTool || asArray(node.latestTools)[0] || null);
        if (toolText) {
          let tool = document.createElement('span');
          tool.className = 'apg-map-summary-subagent-tool';
          tool.textContent = toolText;
          item.append(tool);
        }
        agentList.append(item);
      }
      this._developmentMapSummary.append(agentList);
    }

    if (hints.length) {
      let hintList = document.createElement('div');
      hintList.className = 'apg-map-summary-hints';
      for (let hint of hints) {
        let item = document.createElement('div');
        item.className = 'apg-map-summary-hint';
        let title = document.createElement('span');
        title.className = 'apg-map-summary-hint-title';
        title.textContent = [hint.label || hint.id, hint.tool].filter(Boolean).join(' · ');
        item.append(title);
        let promptPreview = safePromptHintPreview(hint.prompt);
        if (promptPreview) {
          let prompt = document.createElement('span');
          prompt.className = 'apg-map-summary-hint-prompt';
          prompt.textContent = promptPreview;
          item.append(prompt);
        }
        hintList.append(item);
      }
      this._developmentMapSummary.append(hintList);
    }

    this._developmentMapSummary.hidden = false;
  }

  _summaryMetric(label, value) {
    let item = document.createElement('span');
    item.className = 'apg-map-summary-metric';
    let valueEl = document.createElement('strong');
    valueEl.textContent = String(value ?? 0);
    let labelEl = document.createElement('span');
    labelEl.textContent = label;
    item.append(valueEl, labelEl);
    return item;
  }

  _renderEmpty(text) {
    if (this._emptyText) this._emptyText.textContent = text;
    this._stats?.replaceChildren();
    this._setEmpty(true);
    this._layoutKey = null;
    this._rootNodeId = null;
    this._hasRestoredLayout = false;
    this._nodeCount = 0;
    this._currentChatId = null;
    this._lastCanvasModel = null;
    this._renderDevelopmentMapSummary(null);
    this._canvasGraph?.setLayoutSnapshot?.(null);
    this._canvasGraph?.setGraphModel?.({ nodes: [], edges: [], rootNodes: [] });
  }

  _setEmpty(isEmpty) {
    if (isEmpty) this._steps.hidden = true;
    if (this._empty) this._empty.hidden = !isEmpty;
  }

  _fitAfterLayout({ restoreLayout = false } = {}) {
    if (!this._canvasGraph) return;
    if (this._fitFallbackTimer) clearTimeout(this._fitFallbackTimer);
    if (this._layoutTickHandler) {
      this._canvasGraph.removeEventListener('layout-tick', this._layoutTickHandler);
      this._canvasGraph.removeEventListener('layout-done', this._layoutDoneHandler);
    }
    this._layoutTickHandler = null;
    this._layoutDoneHandler = null;
    if (restoreLayout) return;

    let tickCount = 0;
    let done = () => {
      if (!this._layoutTickHandler) return;
      this._canvasGraph.removeEventListener('layout-tick', this._layoutTickHandler);
      this._canvasGraph.removeEventListener('layout-done', this._layoutDoneHandler);
      this._layoutTickHandler = null;
      this._layoutDoneHandler = null;
      clearTimeout(this._fitFallbackTimer);
      this._fitFallbackTimer = null;
      this._fitInitialGraph();
    };

    this._layoutTickHandler = () => {
      tickCount += 1;
      if (tickCount >= 8) done();
    };
    this._layoutDoneHandler = done;
    this._canvasGraph.addEventListener('layout-tick', this._layoutTickHandler);
    this._canvasGraph.addEventListener('layout-done', this._layoutDoneHandler);
    this._fitFallbackTimer = setTimeout(done, 1200);
  }

  _fitInitialGraph() {
    if ((this._nodeCount || 0) > 1) {
      this._fitAll();
      return;
    }
    this._fitRoot();
  }

  _fitAll() {
    let rect = this.getBoundingClientRect();
    if (rect.width < 80 || rect.height < 120) return;
    requestAnimationFrame(() => {
      let didFit = this._canvasGraph?.fitView?.({ padding: 48, animate: true });
      if (!didFit) this._canvasGraph?.resetView?.();
      this._persistCurrentLayoutSnapshot(didFit ? 700 : 0);
    });
  }

  _fitRoot() {
    let rect = this.getBoundingClientRect();
    if (!this._rootNodeId || rect.width < 80 || rect.height < 120) return;
    requestAnimationFrame(() => {
      let didFit = this._canvasGraph?.fitNodes?.([this._rootNodeId], {
        padding: 96,
        maxZoom: 1.35,
        animate: true,
      });
      if (!didFit) this._canvasGraph?.resetView?.();
      this._persistCurrentLayoutSnapshot(didFit ? 700 : 0);
    });
  }

  _fit({ soft = false } = {}) {
    let rect = this.getBoundingClientRect();
    if (rect.width < 80 || rect.height < 120) return;
    requestAnimationFrame(() => {
      let didFit = false;
      if ((this._nodeCount || 0) > 1) {
        didFit = this._canvasGraph?.fitView?.({ padding: 48, animate: true });
      } else if (this._rootNodeId) {
        didFit = this._canvasGraph?.fitNodes?.([this._rootNodeId], {
          padding: 96,
          maxZoom: soft ? 1.2 : 1.35,
          animate: true,
        });
      }
      if (!didFit) {
        this._canvasGraph?.resetView?.();
      } else {
        this._canvasGraph?.animateNodeAppearance?.(null, { durationMs: 520, staggerMs: 4 });
      }
      this._persistCurrentLayoutSnapshot(didFit ? 700 : 0);
    });
  }

  _handleLayoutAlgorithmChange() {
    let nextAlgorithm = normalizeLayoutAlgorithm(this._layoutAlgorithmSelect?.value);
    if (nextAlgorithm === this._layoutAlgorithm) return;
    this._layoutAlgorithm = nextAlgorithm;
    this._syncLayoutAlgorithmControl();
    persistUiValue(LAYOUT_ALGORITHM_PATH, nextAlgorithm, LAYOUT_ALGORITHM_KEY);
    this._applyLayoutAlgorithm({ restart: false });

    if (this._lastCanvasModel) {
      this._canvasGraph?.resetLayoutState?.();
      this._canvasGraph?.setLayoutSnapshot?.(null);
      this._hasRestoredLayout = false;
      this._canvasGraph?.setGraphModel?.(this._lastCanvasModel);
      this._applyLayoutAlgorithm({ restart: true });
      this._fitAfterLayout({ restoreLayout: false });
    }
  }

  // Hover details: the lines the canvas info panel shows for a node.
  _attachNodeDetails(graphModel, canvasModel) {
    let byId = new Map((graphModel.nodes || []).map(node => [node.id, node]));
    for (let node of canvasModel.nodes || []) {
      let lines = nodeDetailLines(byId.get(node.id));
      if (lines.length) node.exports = lines;
    }
    try {
      this._canvasGraph.$.infoText = { ...(this._canvasGraph.$.infoText || {}), exports: 'Details' };
    } catch {
      // The canvas shows the node label and id without the details.
    }
  }

  // Follow mode: the camera stays on the active chat's node, or on the running ones, without re-laying out.
  _followNode(graphModel, chat) {
    if (!this._follow || !this._canvasGraph?.focusNodes) return;
    let nodes = graphModel.nodes || [];
    let target = nodes.find(node => node.id === this._followId)
      ?? nodes.find(node => node.params?.cardId === this._followCard && node.state?.status === 'running')
      ?? nodes.find(node => getNodeChatEventTarget(node)?.chatId === chat.id)
      ?? nodes.find(node => node.state?.status === 'running');
    if (target) this._canvasGraph.focusNodes([target.id], { animate: true });
  }

  _bindReplayControls() {
    let button = /** @type {HTMLElement} */ (this.querySelector('[data-action="replay"]'));
    let slider = /** @type {HTMLInputElement} */ (this.querySelector('[data-field="replay-position"]'));
    let speed = /** @type {HTMLSelectElement} */ (this.querySelector('[data-field="replay-speed"]'));
    if (!button || !slider || !speed) return;
    let stop = () => {
      clearInterval(this._replayTimer);
      this._replayTimer = null;
    };
    this._resetReplay = () => {
      stop();
      this._replayAt = null;
      slider.hidden = speed.hidden = true;
    };
    let seek = () => {
      let span = this._replaySpan || historySpan([]);
      this._replayAt = span.from + (span.to - span.from) * (Number(slider.value) / 1000);
      this._scheduleRefresh(0);
    };
    slider.addEventListener('input', seek);
    button.addEventListener('click', () => {
      if (this._replayAt == null) {
        slider.hidden = false;
        speed.hidden = false;
        slider.value = '0';
        this._replayAt = (this._replaySpan || historySpan([])).from;
        this._replayTimer = setInterval(() => {
          let next = Math.min(1000, Number(slider.value) + Number(speed.value) * 2);
          slider.value = String(next);
          if (next >= 1000) {
            stop();
            this._replayAt = null;
            slider.hidden = true;
            speed.hidden = true;
            this._scheduleRefresh(0);
            return;
          }
          seek();
        }, 400);
        this._scheduleRefresh(0);
      } else {
        stop();
        this._replayAt = null;
        slider.hidden = true;
        speed.hidden = true;
        this._scheduleRefresh(0);
      }
    });
  }

  _handleGraphNodeSelected(detail = {}) {
    let nodeId = detail.path || detail.nodeId || detail.id || '';
    let node = findGraphNode(this._lastModel, nodeId);
    this._followId = node?.id;
    this._followCard = node?.params?.cardId;
    let target = getNodeChatEventTarget(node);
    if (!target && node?.params?.cardId) {
      this._levelPicker.value = 'task';
      this._targetCard = node.params.cardId;
      dashEmit('graph-task-selected', { chatId: activeRouteChatId(), cardId: this._targetCard });
      this._timeWindow = null;
      this._scheduleRefresh(0);
      return;
    }
    if (!target) {
      this._clearChatSyncHighlight();
      return;
    }
    this._syncChatToGraphNode(target);
  }

  _syncChatToGraphNode(target, attempt = 0) {
    if (!target?.chatId) return;
    if (attempt > 10) return;
    if (activeRouteChatId() !== target.chatId) {
      setRouteChatId(target.chatId);
      clearTimeout(this._chatSyncTimer);
      this._chatSyncTimer = setTimeout(() => this._syncChatToGraphNode(target, attempt + 1), 180);
      return;
    }

    let messageTarget = findChatMessageTarget(target.messageIndex);
    let item = messageTarget.item;
    if (!item) {
      if (attempt < 10) {
        clearTimeout(this._chatSyncTimer);
        this._chatSyncTimer = setTimeout(() => this._syncChatToGraphNode(target, attempt + 1), 140);
      }
      return;
    }

    this._clearChatSyncHighlight();
    item.setAttribute('data-process-sync-active', '');
    requestAnimationFrame(() => scrollChatMessageTargetIntoView(messageTarget));
  }

  _clearChatSyncHighlight() {
    for (let activeItem of document.querySelectorAll('chat-message-item[data-process-sync-active]')) {
      activeItem.removeAttribute('data-process-sync-active');
    }
  }

  _syncLayoutAlgorithmControl() {
    if (!this._layoutAlgorithmSelect) return;
    this._layoutAlgorithmSelect.value = this._layoutAlgorithm || DEFAULT_LAYOUT_ALGORITHM;
  }

  _applyLayoutAlgorithm({ restart = false } = {}) {
    this._canvasGraph?.setForceLayoutOptions?.({
      layoutAlgorithm: this._layoutAlgorithm || DEFAULT_LAYOUT_ALGORITHM,
    }, { restart });
  }

  _persistCurrentLayoutSnapshot(delay = 0) {
    setTimeout(() => {
      let snapshot = this._canvasGraph?.getLayoutSnapshot?.();
      this._persistLayoutSnapshot(snapshot);
    }, delay);
  }

  _persistLayoutSnapshot(snapshot) {
    if (!this._layoutKey || !snapshot || typeof snapshot !== 'object') return;
    persistLayout(this._layoutKey, snapshot);
    this._hasRestoredLayout = true;
  }
}

AgentProcessGraph.template = template;
AgentProcessGraph.rootStyles = sharedUiStyles + css;
AgentProcessGraph.reg('pg-agent-process-graph');

export default AgentProcessGraph;
