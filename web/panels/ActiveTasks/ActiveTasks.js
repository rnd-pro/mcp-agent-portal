import { Symbiote } from '@symbiotejs/symbiote';
import { stateSync } from '../../state-sync.js';
import { tPortal } from '../../common/localization.js';
import { state as dashState, events as dashEvents } from '../../dashboard-state.js';
import { byId, recordProjectId } from '../../common/project-scope.js';
import { projectName } from '../../common/project-name.js';
import { mcpCall } from '../../common/mcp-call.js';
import { createLatest } from '../../common/request-scope.js';
import template from './ActiveTasks.tpl.js';
import { sharedUiStyles as cssShared, uiConfirm } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import css from './ActiveTasks.css.js';
import './TaskCard.js';

export class ActiveTasks extends Symbiote {
  init$ = {
    tasks: [],
    titleText: tPortal('activeTasks.title'),
    refreshText: tPortal('text.refresh'),
    projectFilterLabel: tPortal('activeTasks.projectFilter'),
    hideProjectFilter: false,
    onCancelTask: async (e) => {
      await this.cancelTask(e.currentTarget.dataset.taskId);
    },
    onFinishTask: async (e) => {
      await this.finishTask(e.currentTarget.dataset.taskId);
    },
  };

  _tasksById = {};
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

    // Reactive: subscribe to tasks from StateGraph
    this._unsub = stateSync.on('tasks', (tasks) => {
      this._tasksById = tasks || {};
      this.renderGrid();
    });
  }

  // A layout move disconnects and reconnects the panel without a new initCallback, so teardown waits for destroy.
  destroyCallback() {
    if (this._unsub) this._unsub();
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
    this.$.hideProjectFilter = Boolean(this._workspaceProjectId());
  }

  /** Manual refresh — re-fetch from agent-pool AND trigger re-render from graph */
  async _forceRefresh() {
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
            if (!t.id) continue;
            merged[t.id] = {
              ...(merged[t.id] || {}),
              status: t.status,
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
            if (!p.taskId) continue;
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
        await this._forceRefresh();
      } catch (err) {
        alert(tPortal(failedKey, { message: err.message }));
      } finally {
        this._busyTaskIds.delete(taskId);
        this.renderGrid();
      }
    });
  }

  renderGrid() {
    this.$.tasks = [];
    this.ref.emptyState.hidden = true;

    let scopeProjectId = this._workspaceProjectId() || this._projectFilter;
    let cards = byId(stateSync.get('workflowCards'));
    let lookups = {
      projects: dashState.projectHistory || [],
      chats: byId(dashState.chats),
      cards,
    };
    let entries = Object.entries(this._tasksById || {})
      .map(([taskId, task]) => [taskId, task, recordProjectId(task, lookups)])
      .filter(([, , projectId]) => !scopeProjectId || projectId === scopeProjectId);
    if (entries.length === 0) {
      this.ref.emptyState.hidden = false;
      this.ref.emptyState.textContent = tPortal('text.noActiveTasks');
      return;
    }

    // Sort: running first, then by startedAt desc
    entries.sort(([, a], [, b]) => {
      if (a.status === 'running' && b.status !== 'running') return -1;
      if (b.status === 'running' && a.status !== 'running') return 1;
      return (b.startedAt || 0) - (a.startedAt || 0);
    });

    this.$.tasks = entries.map(([taskId, task, projectId]) => {
      let isRunning = task.status === 'running';
      let elapsed = task.startedAt ? Math.floor((Date.now() - task.startedAt) / 1000) : 0;
      let timeStr = elapsed > 60 ? `${Math.floor(elapsed / 60)}m ${elapsed % 60}s` : `${elapsed}s`;

      let badgeVariant = 'info';
      if (task.status === 'running') badgeVariant = 'success';
      else if (task.status === 'error') badgeVariant = 'error';
      else if (task.status === 'cancelled') badgeVariant = 'warning';
      else if (task.status === 'stale') badgeVariant = 'warning';
      else if (task.status === 'done') badgeVariant = 'info';

      let promptText = (task.prompt || '').substring(0, 120);
      if ((task.prompt || '').length > 120) promptText += '…';

      return {
        id: taskId,
        shortId: taskId.substring(0, 8),
        status: task.status,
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
