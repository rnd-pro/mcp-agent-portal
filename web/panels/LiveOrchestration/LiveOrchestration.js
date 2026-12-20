import { Symbiote } from '@symbiotejs/symbiote';
import { getRoute, navigate, parseQuery } from 'symbiote-ui/layout';
import { sharedUiStyles } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/canvas';
import 'symbiote-ui/ui/control';
import { isInternalOperationCard } from '../../../src/iso/workflow-board-overview.js';
import { panelWorkspaceProject } from '../../common/workspace-scope.js';
import { tPortal } from '../../common/localization.js';
import { stateSync } from '../../state-sync.js';
import { state as dashState, events } from '../../dashboard-state.js';
import { buildAgentProcessCanvasGraphModel, formatDurationMs } from '../../services/agent-process-graph.js';
import { LIVE_KEYS, liveOrchestration } from '../../services/live-orchestration.js';
import { createMainDiagnostics } from '../../services/main-diagnostics.js';
import { updateProcessGraph } from '../../services/process-graph-updates.js';
import { refreshHost, subscribeHost } from '../../services/monitoring-sources.js';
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
  let role = node.kind === 'main' ? graphText('main') : data.role;
  if (node.kind === 'orchestrator' && role === 'orchestrator') role = graphText('orchestrator');
  return [
    node.label, data.status, data.stage, duration,
    data.wait && `${graphText('waiting')} ${data.wait}`,
    role && role !== node.label && `${graphText('role')} ${role}`,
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
    hideDiagnostics: true,
    hideDiagnosticText: true,
    diagnosticText: '',
    onDiagnostics: () => {
      let chatId = stateSync.get('orchestrationMain')?.chatId;
      if (this.#selectedId === 'main' && chatId && this.#selection.chatId === chatId) {
        this.#diagnostics.open(chatId, graphText('diagnosticUnavailable'), graphText('reflection'));
      }
    },
    onCloseDiagnostics: () => this.#diagnostics.close(),
    onFilter: () => {
      this.#target = {};
      this.#pendingTarget = false;
      this.#fit = true;
      this.#schedule();
    },
    onCollapse: () => {
      this.$.collapsed = String(this.$.collapsed !== 'true');
      if (this.#selectedId?.startsWith('lease:')) this.#selectedId = null;
      this.#fit = true;
      this.#schedule();
    },
    onFollow: () => {
      this.$.following = String(this.$.following !== 'true');
      if (this.$.following === 'true') {
        this.#pendingTarget = false;
        this.#schedule();
      }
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

  #diagnostics = createMainDiagnostics(text => {
    this.set$({ diagnosticText: text, hideDiagnosticText: !text });
  });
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
  #renderedHost = null;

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
    this.#diagnostics.close();
    this.#renderedHost = null;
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
        this.#renderedHost = null;
        this.$.hideProcess = true;
        this.$.notice = graphText('error');
        console.error('[live-orchestration] cannot update graph', error);
      }
    });
  };

  #projection(host) {
    let state = Object.fromEntries(LIVE_KEYS.map(name => [name, stateSync.get(name)]));
    let workspace = panelWorkspaceProject(this);
    let projects = Object.entries(state.projects || {}).map(([id, project]) => [id, project.name || id]);
    let projectId = workspace || this.ref.project.value;
    let model = liveOrchestration(state, {
      label: graphText, projectId, activeOnly: this.ref.mode.value === 'active',
      collapsed: this.$.collapsed === 'true', target: this.#target,
      host, monitor: dashState.events,
    });
    return { model, projects, projectId, workspace };
  }

  #refresh() {
    let { model, projects, projectId, workspace } = this.#projection(this.#host.data);
    this.ref.project.hidden = Boolean(workspace);
    if (!workspace) {
      if (projectId && !projects.some(([id]) => id === projectId)) projects.push([projectId, projectId]);
      options(this.ref.project, [['', tPortal('activeTasks.allProjects')], ...projects], projectId);
    }
    let next = buildAgentProcessCanvasGraphModel(model);
    updateProcessGraph(this.ref.canvas, this.#canvasModel, next);
    this.#canvasModel = next;
    this.#nodes = model.nodes;
    this.#renderedHost = this.#host.data;
    let latest = this.#nodes.reduce((current, node) =>
      !current || (node.params.updatedAt || 0) > (current.params.updatedAt || 0) ? node : current, null);
    let target = this.#pendingTarget && targetNode(this.#nodes, this.#target);
    if (target) this.#pendingTarget = false;
    let following = this.$.following === 'true';
    let previous = this.#nodes.find(node => node.id === this.#selectedId);
    let fallback = this.#selectedId?.startsWith('lease:') ? null : latest;
    let selected = this.#pendingTarget
      ? null : target || (following && latest) || previous || fallback;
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

  #processLease() {
    if (this.#status !== 'open' || this.#host.error || !this.#renderedHost
      || this.#renderedHost !== this.#host.data) return '';
    return this.#selection.leaseId;
  }

  #inspect(node) {
    if (this.#selectedId === 'main'
      && (node?.id !== 'main' || node.params.chatId !== this.#selection.chatId)) this.#diagnostics.close();
    if (node) this.#selectedId = node.id;
    this.#selection = node?.params || {};
    let { chatId, cardId, taskId } = this.#selection;
    let card = cardId && stateSync.get('workflowCards')?.[cardId];
    this.set$({
      details: node ? description(node) : '',
      hideChat: !chatId,
      hideCard: !card || isInternalOperationCard(card),
      hideTask: !taskId,
      hideProcess: !this.#processLease(),
      hideDiagnostics: node?.id !== 'main' || !chatId,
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
      if (document.fullscreenElement) return await document.exitFullscreen();
      if (document.fullscreenEnabled) return await this.requestFullscreen();
    } catch (error) {
      console.warn('[live-orchestration] fullscreen unavailable', error);
    }
    let target = this.#selectedId?.startsWith('lease:')
      ? { lease: this.#processLease() } : { task: this.#selection.taskId };
    navigate('live-orchestration', '', { project: null, ...target });
  }

  async #open(panel, query) {
    let project = this.#selection.projectId || null;
    if (document.fullscreenElement === this) await this.#fullscreen();
    if (panel === 'runtime') {
      let id = this.#selectedId;
      if (!query.lease || query.lease !== this.#processLease()) return;
      // A lease can end between updates. Recheck only on explicit navigation.
      let sample = await refreshHost();
      if (!this.#subscriptions.length || this.#status !== 'open' || this.#host.error
        || this.#selectedId !== id || this.#selection.leaseId !== query.lease) return;
      let current = !sample.error && this.#projection(sample.data).model.nodes.find(node => node.id === id);
      if (!current || current.params.leaseId !== query.lease || current.params.projectId !== this.#selection.projectId
        || current.params.taskId !== this.#selection.taskId) {
        this.#renderedHost = null;
        this.$.hideProcess = true;
        this.$.notice = graphText(sample.error ? 'hostError' : 'noTarget');
        return;
      }
    }
    navigate(panel, '', { project, ...query });
  }
}

LiveOrchestration.template = template;
LiveOrchestration.rootStyles = sharedUiStyles + css;
LiveOrchestration.reg('pg-live-orchestration');

export default LiveOrchestration;
