import { Symbiote } from '@symbiotejs/symbiote';
import { getRoute, navigate, parseQuery } from 'symbiote-ui/layout';
import { sharedUiStyles } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/canvas';
import 'symbiote-ui/ui/control';
import { panelWorkspaceProject } from '../../common/workspace-scope.js';
import { tPortal } from '../../common/localization.js';
import { stateSync } from '../../state-sync.js';
import { state as dashState, events } from '../../dashboard-state.js';
import { buildAgentProcessCanvasGraphModel, formatDurationMs } from '../../services/agent-process-graph.js';
import { LIVE_KEYS, liveOrchestration } from '../../services/live-orchestration.js';
import { updateProcessGraph } from '../../services/process-graph-updates.js';
import { subscribeHost } from '../../services/monitoring-sources.js';
import { graphText } from './locales.js';
import template from './LiveOrchestration.tpl.js';
import css from './LiveOrchestration.css.js';

function options(select, entries, value) {
  let changed = select.length !== entries.length || entries.some(([id, label], index) => {
    let option = select.options[index];
    return option.value !== id || option.text !== label;
  });
  if (changed) select.replaceChildren(...entries.map(([id, label]) => new Option(label, id)));
  if (select.value !== value) select.value = value;
}

function description(node) {
  let data = node.params;
  let running = ['running', 'waiting', 'recovering', 'granted'].includes(data.status);
  let end = data.completedAt || (running ? Date.now() : null);
  let duration = data.startedAt && end ? formatDurationMs(end - data.startedAt) : '';
  return [
    node.label, data.status, data.stage, duration,
    data.wait && `${graphText('waiting')} ${data.wait}`,
    data.role && data.role !== node.label && `${graphText('role')} ${data.role}`,
    data.model, data.skill, data.resources, data.workspace, data.pid && `PID ${data.pid}`,
    Number.isFinite(data.cpu) && `${graphText('peak')} CPU ${Math.round(data.cpu)}%`,
    Number.isFinite(data.ram) && `${graphText('peak')} RAM ${Math.round(data.ram)} MB`,
    data.runId && `${graphText('run')} ${data.runId}`,
    data.taskId && `${graphText('task')} ${data.taskId}`,
    data.leaseId,
  ].filter(Boolean).join(' · ');
}

function nodeLabel(node) {
  let disambiguate = ['agent', 'run', 'operation', 'orchestrator'].includes(node.kind);
  let suffix = disambiguate ? ` · ${node.id.split(':').at(-1).slice(0, 8)}` : '';
  return `${graphText(node.kind)} · ${node.label}${suffix}`;
}

function targetNode(nodes, target) {
  if (target.task) return nodes.find(node => node.id === `task:${target.task}`);
  if (target.lease) return nodes.find(node => node.id === `lease:${target.lease}`);
  if (target.agent) {
    let matches = node => node.params.role === target.agent;
    return nodes.find(node => node.kind === 'agent' && matches(node)) || nodes.find(matches);
  }
  return null;
}

export class LiveOrchestration extends Symbiote {
  init$ = {
    following: 'false',
    collapsed: 'false',
    notice: '',
    details: '',
    hideChat: true,
    hideCard: true,
    hideTask: true,
    hideProcess: true,
    onFilter: () => {
      this.#target = {};
      this.#pendingTarget = false;
      this.#fit = true;
      this.#schedule();
    },
    onCollapse: () => {
      this.$.collapsed = String(this.$.collapsed !== 'true');
      this.#fit = true;
      this.#schedule();
    },
    onFollow: () => {
      this.$.following = String(this.$.following !== 'true');
      if (this.$.following === 'true') this.#schedule();
    },
    onSelect: () => this.#choose(this.ref.node.value, true),
    onFit: () => this.#fitView(),
    onZoomIn: () => this.#zoom(1.25),
    onZoomOut: () => this.#zoom(0.8),
    onFullscreen: () => this.#fullscreen(),
    onCard: () => this.#open('workflow-board', { card: this.#selection.cardId }),
    onChat: () => this.#open(this.#selection.projectId ? 'agent-chat' : 'dashboard', {
      chat: this.#selection.chatId,
    }),
    onTask: () => this.#open('orchestration', { task: this.#selection.taskId }),
    onProcess: () => this.#open('runtime', { project: null, lease: this.#selection.leaseId }),
  };

  #subscriptions = [];
  #canvasModel = null;
  #visibility = null;
  #suspended = false;
  #pendingTarget = false;
  #focus = null;
  #selectedId = null;
  /** @type {Record<string, string>} */
  #target = {};
  #nodes = [];
  /** @type {Record<string, string>} */
  #selection = {};
  #fit = true;
  #frame = 0;
  #status = '';
  #host = { data: null, error: null };

  /** @returns {void} */
  initCallback() {
    this.ref.canvas.addEventListener('file-selected', this.#onCanvas);
    this.ref.canvas.addEventListener('layout-done', this.#onLayout);
    this.#visibility = new ResizeObserver(() => this.#syncVisibility());
    this.#visibility.observe(this);
  }

  /** @returns {void} */
  destroyCallback() {
    this.#visibility?.disconnect();
    this.suspendLayout();
    this.ref.canvas.removeEventListener('file-selected', this.#onCanvas);
    this.ref.canvas.removeEventListener('layout-done', this.#onLayout);
  }

  /**
   * @param {Record<string, any>} [context]
   * @returns {void}
   */
  suspendLayout(context = {}) {
    if (context.reason === 'layout-move') return;
    this.#suspended = true;
    this.#stop();
  }

  #stop() {
    for (let unsubscribe of this.#subscriptions.splice(0)) unsubscribe();
    events.removeEventListener('global-tool-event', this.#schedule);
    window.removeEventListener('hashchange', this.#onRoute);
    cancelAnimationFrame(this.#frame);
    this.#frame = 0;
  }

  /**
   * @param {Record<string, any>} [context]
   * @returns {void}
   */
  resumeLayout(context = {}) {
    if (context.reason === 'layout-move') return;
    this.#suspended = false;
    this.#syncVisibility();
  }

  #syncVisibility() {
    if (this.#suspended || !this.isConnected || !this.offsetWidth || !this.offsetHeight) return this.#stop();
    if (!this.#visibility || this.#subscriptions.length) return;
    events.addEventListener('global-tool-event', this.#schedule);
    window.addEventListener('hashchange', this.#onRoute);
    this.#subscriptions.push(
      ...LIVE_KEYS.map(name => stateSync.on(name, this.#schedule)),
      stateSync.onStatus(status => {
        this.#status = status;
        this.#schedule();
      }),
      subscribeHost(snapshot => {
        this.#host = snapshot;
        this.#schedule();
      }),
    );
    this.#onRoute();
  }

  #onRoute = () => {
    let route = getRoute();
    this.#target = route.panel === 'live-orchestration' ? parseQuery(route.query) : {};
    this.#pendingTarget = Boolean(this.#target.task || this.#target.lease || this.#target.agent);
    this.#schedule();
  };

  #onCanvas = event => {
    let id = event.detail?.path || event.detail?.nodeId || event.detail?.id;
    if (id) this.#choose(id, false);
  };

  #schedule = () => {
    if (this.#frame) return;
    this.#frame = requestAnimationFrame(() => {
      this.#frame = 0;
      if (!this.isConnected || !this.#subscriptions.length || !this.offsetWidth || !this.offsetHeight) return;
      try {
        this.#refresh();
      } catch (error) {
        this.$.notice = graphText('error');
        console.error('[live-orchestration] cannot update graph', error);
      }
    });
  };

  #refresh() {
    let state = Object.fromEntries(LIVE_KEYS.map(name => [name, stateSync.get(name)]));
    let workspace = panelWorkspaceProject(this);
    let projects = Object.entries(state.projects || {}).map(([id, project]) => [id, project.name || id]);
    let filterId = this.ref.project.value;
    let projectId = workspace || (state.projects?.[filterId] ? filterId : '');
    this.ref.project.hidden = Boolean(workspace);
    if (!workspace) {
      options(this.ref.project, [['', tPortal('activeTasks.allProjects')], ...projects], projectId);
    }
    let model = liveOrchestration(state, {
      label: graphText, projectId, activeOnly: this.ref.mode.value === 'active',
      collapsed: this.$.collapsed === 'true', target: this.#target,
      host: this.#host.data, monitor: dashState.events,
    });
    let next = buildAgentProcessCanvasGraphModel(model);
    updateProcessGraph(this.ref.canvas, this.#canvasModel, next);
    this.#canvasModel = next;
    this.#nodes = model.nodes;
    let latest = this.#nodes.reduce((current, node) =>
      !current || (node.params.updatedAt || 0) > (current.params.updatedAt || 0) ? node : current, null);
    let target = this.#pendingTarget && targetNode(this.#nodes, this.#target);
    if (target) this.#pendingTarget = false;
    let following = this.$.following === 'true';
    let previous = this.#nodes.find(node => node.id === this.#selectedId);
    let selected = target || (following && latest) || previous || latest;
    options(this.ref.node, this.#nodes.map(node => [node.id, nodeLabel(node)]), selected?.id || '');
    if (target || (following && selected?.id !== this.#selectedId)) this.#focus = selected?.id;
    this.#inspect(selected);
    this.$.notice = [
      this.#status !== 'open' && graphText('offline'),
      this.#host.error && graphText('hostError'),
      (this.#pendingTarget || !selected) && graphText('noTarget'),
    ].filter(Boolean).join(' · ');
    this.#onLayout();
  }

  #inspect(node) {
    this.#selectedId = node?.id;
    this.#selection = node?.params || {};
    let { chatId, cardId, taskId, pid, leaseId } = this.#selection;
    this.set$({
      details: node ? description(node) : '',
      hideChat: !chatId, hideCard: !cardId, hideTask: !taskId, hideProcess: !pid && !leaseId,
    });
  }

  #choose(id, focus) {
    let selected = this.#nodes.find(node => node.id === id);
    if (!selected) return;
    this.$.following = 'false';
    this.#pendingTarget = false;
    this.#focus = null;
    this.ref.node.value = id;
    this.#inspect(selected);
    if (focus) this.ref.canvas.focusNodes([id], { animate: true });
    this.ref.canvas.pulseNode(id);
  }

  #onLayout = () => {
    if (this.#focus && this.ref.canvas.focusNodes([this.#focus], { animate: true })) {
      this.ref.canvas.pulseNode(this.#focus);
      this.#focus = null;
      this.#fit = false;
    } else if (this.#fit) {
      this.#fitView();
    }
  };

  #fitView() {
    this.#fit = !this.ref.canvas.fitView({ padding: 44, animate: true, refitOnResize: true });
  }

  #zoom(factor) {
    let canvas = this.ref.canvas;
    let { zoom, panX, panY } = canvas.getViewport();
    let x = canvas.clientWidth / 2;
    let y = canvas.clientHeight / 2;
    canvas.setViewport({
      zoom: zoom * factor, panX: x + (panX - x) * factor, panY: y + (panY - y) * factor, animate: true,
    });
  }

  async #fullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (document.fullscreenEnabled) await this.requestFullscreen();
      else navigate('live-orchestration', '', { project: null });
    } catch (error) {
      console.warn('[live-orchestration] fullscreen unavailable', error);
      navigate('live-orchestration', '', { project: null });
    }
  }

  async #open(panel, query) {
    if (document.fullscreenElement === this) await this.#fullscreen();
    navigate(panel, '', { project: this.#selection.projectId || null, ...query });
  }
}

LiveOrchestration.template = template;
LiveOrchestration.rootStyles = sharedUiStyles + css;
LiveOrchestration.reg('pg-live-orchestration');

export default LiveOrchestration;
