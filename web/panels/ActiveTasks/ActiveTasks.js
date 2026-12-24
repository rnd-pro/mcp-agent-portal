import { Symbiote } from '@symbiotejs/symbiote';
import { getRoute, navigate, parseQuery } from 'symbiote-ui/layout';
import { stateSync } from '../../state-sync.js';
import { tPortal } from '../../common/localization.js';
import { state as dashState, events as dashEvents } from '../../dashboard-state.js';
import { byId, recordProjectId } from '../../common/project-scope.js';
import { projectName } from '../../common/project-name.js';
import { mcpCall } from '../../common/mcp-call.js';
import { taskDisplayStatus } from '../../../src/iso/workflow-card-facts.js';
import { createLatest } from '../../common/request-scope.js';
import { portalCycle } from '../../services/portal-client.js';
import { isFinishedTaskStatus } from '../AgentChat/delegation-poller.js';
import template from './ActiveTasks.tpl.js';
import { sharedUiStyles as cssShared, uiConfirm } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/layout';
import css from './ActiveTasks.css.js';
import './TaskCard.js';

export class ActiveTasks extends Symbiote {
  init$ = {
    tasks: [],
    refreshText: tPortal('text.refresh'),
    projectFilterLabel: tPortal('activeTasks.projectFilter'),
    hideProjectFilter: false,
    showAllLabel: tPortal('text.activeTasks'),
    hideShowAll: true,
    onShowAll: () => navigate('orchestration', '', { task: null }),
    onCancelTask: async (e) => {
      await this.cancelTask(e.currentTarget.dataset.taskId);
    },
    onFinishTask: async (e) => {
      await this.finishTask(e.currentTarget.dataset.taskId);
    },
  };

  _tasksById = {};
  _revision = 0;
  _signature = '';
  _suspended = false;
  #routeTask = '';
  #readTaskRoute = () => {
    let route = getRoute();
    let query = parseQuery(route.query);
    let own = this._workspaceProjectId();
    if (own !== (query.project || '')) return;
    let id = route.panel === 'orchestration' ? query.task || '' : '';
    if (this.#routeTask === id) return;
    this.#routeTask = id;
    this.$.hideShowAll = !this.#routeTask;
    this.$.hideProjectFilter = Boolean(own || this.#routeTask);
    this.renderGrid();
  };
  _projectFilter = '';
  _taskActions = createLatest();
  /** @type {Set<string>} tasks with a cancel or finish call in flight */
  _busyTaskIds = new Set();

  initCallback() {
    this.ref.refreshBtn.onclick = () => this._forceRefresh();
    this.ref.projectFilter.addEventListener('change', () => {
      this._projectFilter = this.ref.projectFilter.value || '';
      this.renderGrid();
    });
    this._onProjectsUpdated = () => {
      this._renderProjectOptions();
      this.renderGrid();
    };
    dashEvents.addEventListener('projects-history-updated', this._onProjectsUpdated);
    this._renderProjectOptions();
    globalThis.addEventListener?.('hashchange', this.#readTaskRoute);
    this.#readTaskRoute();

    if (globalThis.ResizeObserver) {
      this._visibility = new ResizeObserver(() => this._syncVisibility());
      this._visibility.observe(this);
    }
    this._syncVisibility();
  }

  _hidden() {
    return this._suspended || !this.isConnected || this.offsetWidth === 0 || this.offsetHeight === 0;
  }

  _syncVisibility() {
    if (this._hidden()) return this._pause();
    if (this._unsub) return;
    this._unsub = stateSync.on('tasks', (tasks) => {
      this._revision++;
      this._tasksById = tasks || {};
      this.renderGrid();
    });
    this._offCards = stateSync.on('workflowCards', () => this.renderGrid());
    this.renderGrid();
  }

  _pause() {
    this._revision++;
    this._unsub?.();
    this._unsub = null;
    this._offCards?.();
    this._offCards = null;
  }

  /**
   * @param {Record<string, any>} [context]
   * @returns {void}
   */
  suspendLayout(context = {}) {
    if (context.reason === 'layout-move') return;
    this._suspended = true;
    this._pause();
  }

  /**
   * @param {Record<string, any>} [context]
   * @returns {void}
   */
  resumeLayout(context = {}) {
    if (context.reason === 'layout-move') return;
    this._suspended = false;
    if (this.ref.taskGrid) this._syncVisibility();
  }

  // A layout move disconnects and reconnects the panel without a new initCallback, so teardown waits for destroy.
  destroyCallback() {
    this._visibility?.disconnect();
    this._pause();
    globalThis.removeEventListener?.('hashchange', this.#readTaskRoute);
    dashEvents.removeEventListener('projects-history-updated', this._onProjectsUpdated);
  }

  // A project tab shows its own tasks; Home shows all with an optional project filter.
  _workspaceProjectId() {
    let workspace = /** @type {import('../../components/PgWorkspace/PgWorkspace.js').PgWorkspace | null} */ (this.closest('pg-workspace'));
    let workspaceId = workspace?._projectId;
    return workspaceId && workspaceId !== 'global' ? workspaceId : '';
  }

  _renderProjectOptions() {
    let select = this.ref.projectFilter;
    let options = [
      new Option(tPortal('activeTasks.allProjects'), ''),
      ...(dashState.projectHistory || []).map((project) => new Option(project.name || project.id, project.id)),
    ];
    select.replaceChildren(...options);
    if (!options.some((option) => option.value === this._projectFilter)) this._projectFilter = '';
    select.value = this._projectFilter;
    this.$.hideProjectFilter = Boolean(this._workspaceProjectId() || this.#routeTask);
  }

  /** Manual refresh — re-fetch from agent-pool AND trigger re-render from graph */
  async _forceRefresh() {
    let revision = this._revision;
    this.ref.refreshBtn.classList.add('at-refreshing');
    try {
      let res = await fetch('/api/mcp-call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverName: 'agent-pool',
          method: 'tools/call',
          params: { name: 'list_tasks', arguments: {} },
        }),
      });
      if (!res.ok) throw new Error(`API error: ${res.status}`);
      // The MCP call itself triggers notifications which update StateGraph.
      // The reactive subscription above handles the re-render.
      // But for tasks that already exist in agent-pool but not in graph,
      // parse and merge them locally.
      let data = await res.json();
      if (portalCycle && revision !== this._revision) return;
      let text = data.result?.content?.[0]?.text || data.content?.[0]?.text || '';
      try {
        let parsed = JSON.parse(text);
        let list = Array.isArray(parsed) ? { tasks: parsed, staleProcesses: [] } : parsed;
        let taskList = Array.isArray(list?.tasks) ? list.tasks : [];
        let staleProcesses = Array.isArray(list?.staleProcesses) ? list.staleProcesses : [];
        if (taskList.length > 0 || staleProcesses.length > 0) {
          // Merge into local view if state-sync hasn't caught up yet
          let merged = { ...(this._tasksById || {}) };
          for (let t of taskList) {
            if (!t.id || isFinishedTaskStatus(merged[t.id]?.status)) continue;
            merged[t.id] = {
              ...(merged[t.id] || {}),
              status: t.status,
              suspended: t.suspended ?? merged[t.id]?.suspended ?? null,
              prompt: t.prompt,
              pid: t.pid,
              startedAt: t.startedAt,
              completedAt: t.completedAt,
              eventCount: t.eventCount || merged[t.id]?.eventCount || 0,
              approvalMode: t.approvalMode,
              trackedChildren: t.trackedChildren || [],
            };
          }
          for (let p of staleProcesses) {
            if (!p.taskId || isFinishedTaskStatus(merged[p.taskId]?.status)) continue;
            merged[p.taskId] = {
              ...(merged[p.taskId] || {}),
              status: 'stale',
              prompt: tPortal('text.trackedProcessWithoutTask', { label: p.label || 'process' }),
              pid: p.pid,
              startedAt: p.startTime,
              eventCount: 0,
              trackedChildren: [p],
              isStaleProcess: true,
            };
          }
          this._tasksById = merged;
          this.renderGrid();
        }
      } catch (e) { console.warn('[ActiveTasks] Failed to parse task list:', e.message); }
    } catch (err) {
      console.error('[ActiveTasks] refresh error:', err);
    } finally {
      this.ref.refreshBtn.classList.remove('at-refreshing');
    }
  }

  async cancelTask(taskId) {
    if (!(await uiConfirm(tPortal('text.cancelTaskConfirm', { id: taskId.substring(0, 8) })))) return;
    await this._runTaskAction(taskId, 'cancel_task', 'text.cancelTaskFailed');
  }

  async finishTask(taskId) {
    if (!(await uiConfirm(tPortal('text.finishTaskConfirm', { id: taskId.substring(0, 8) })))) return;
    await this._runTaskAction(taskId, 'finish_task', 'text.finishTaskFailed');
  }

  /**
   * One call per task at a time; the task's buttons stay busy until the pool answers. A failed call (HTTP or a tool
   * error) is shown and the task stays as the pool reports it.
   * @param {string} taskId
   * @param {string} tool
   * @param {string} failedKey
   */
  _runTaskAction(taskId, tool, failedKey) {
    return this._taskActions.run({
      project: this._workspaceProjectId() || 'global',
      tab: 'tasks',
      panel: 'active-tasks',
      operation: taskId,
    }, async () => {
      this._busyTaskIds.add(taskId);
      this.renderGrid();
      try {
        await mcpCall('agent-pool', tool, {
          task_id: taskId,
        });
        if (!portalCycle) await this._forceRefresh();
      } catch (err) {
        alert(tPortal(failedKey, { message: err.message }));
      } finally {
        this._busyTaskIds.delete(taskId);
        this.renderGrid();
      }
    });
  }

  renderGrid() {
    if (this._hidden()) return;

    let scopeProjectId = this._workspaceProjectId() || (!this.#routeTask && this._projectFilter);
    let cards = byId(stateSync.get('workflowCards'));
    let lookups = {
      projects: dashState.projectHistory || [],
      chats: byId(dashState.chats),
      cards,
    };
    let entries = Object.entries(this._tasksById || {})
      .filter(([taskId]) => !this.#routeTask || taskId === this.#routeTask)
      .map(([taskId, task]) => [taskId, task, recordProjectId(task, lookups)])
      .filter(([, , projectId]) => !scopeProjectId || projectId === scopeProjectId);
    let signature = JSON.stringify([scopeProjectId, entries.map(([id, task, projectId]) => [
      id, task.status, task.prompt, task.pid, task.slug, task.startedAt, task.completedAt, task.eventCount,
      task.chatName, task.trackedChildren?.length, cards[task.workflowCardId]?.title, this._busyTaskIds.has(id),
      projectId && projectName(projectId),
    ])]);
    if (signature === this._signature) return;
    this._signature = signature;
    if (entries.length === 0) {
      this.$.tasks = [];
      this.ref.emptyState.hidden = false;
      this.ref.emptyState.textContent = tPortal('text.noActiveTasks');
      return;
    }
    this.ref.emptyState.hidden = true;

    // Sort: running first, then by startedAt desc
    entries.sort(([, a], [, b]) => {
      if (a.status === 'running' && b.status !== 'running') return -1;
      if (b.status === 'running' && a.status !== 'running') return 1;
      return (b.startedAt || 0) - (a.startedAt || 0);
    });

    this.$.tasks = entries.map(([taskId, task, projectId]) => {
      let status = taskDisplayStatus(task);
      let isRunning = status === 'running';
      let elapsed = task.startedAt ? Math.max(0, Math.floor(((task.completedAt || Date.now()) - task.startedAt) / 1000)) : 0;
      let timeStr = elapsed > 60 ? `${Math.floor(elapsed / 60)}m ${elapsed % 60}s` : `${elapsed}s`;

      let badgeVariant = 'info';
      if (status === 'running') badgeVariant = 'success';
      else if (['error', 'failed', 'lost'].includes(status)) badgeVariant = 'error';
      else if (status === 'cancelled') badgeVariant = 'warning';
      else if (status === 'stale') badgeVariant = 'warning';
      else if (status === 'suspended') badgeVariant = 'warning';
      else if (status === 'done') badgeVariant = 'info';

      let promptText = (task.prompt || '').substring(0, 120);
      if ((task.prompt || '').length > 120) promptText += '…';

      return {
        id: taskId,
        shortId: taskId.substring(0, 8),
        status,
        badgeVariant,
        slug: task.slug || '',
        description: promptText,
        fullDescription: task.prompt || '',
        duration: timeStr,
        chatName: task.chatName || '',
        cardTitle: cards[task.workflowCardId]?.title || '',
        projectName: projectId ? projectName(projectId) : '',
        hideCard: !cards[task.workflowCardId]?.title,
        hideProject: !projectId || Boolean(scopeProjectId),
        pidLabel: tPortal('activeTasks.pid'),
        trackedLabel: tPortal('activeTasks.tracked'),
        eventsLabel: tPortal('activeTasks.events'),
        cancelText: tPortal('text.cancel'),
        finishText: tPortal('activeTasks.finish'),
        pid: task.pid || '',
        events: task.eventCount ? String(task.eventCount) : '',
        trackedChildren: task.trackedChildren?.length ? String(task.trackedChildren.length) : '',
        hidePid: !task.pid,
        hideEvents: !task.eventCount,
        hideTracked: !task.trackedChildren?.length,
        hideCancel: !isRunning,
        hideFinish: false,
        busy: this._busyTaskIds.has(taskId),
      };
    });
  }
}

ActiveTasks.template = template;
ActiveTasks.rootStyles = cssShared + css;
ActiveTasks.reg('pg-active-tasks');

export default ActiveTasks;
