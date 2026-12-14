// @ctx .context/web/panels/live-monitor.ctx
import Symbiote from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/display';
import { events as globalEvents } from '../../app.js';
import { state as dashState, events as dashEvents } from '../../dashboard-state.js';
import { stateSync } from '../../state-sync.js';
import { toToolEventFeedItems } from '../../common/tool-event-feed-adapter.js';
import { byId, recordInScope } from '../../common/project-scope.js';
import { createHiddenRefresh } from '../../common/hidden-refresh.js';
import template from './OpsPanel.tpl.js';
import css from './OpsPanel.css.js';

const MAX_EVENTS = 100;

// Home shows every event; a project tab shows the events of its own project.
export class OpsPanel extends Symbiote {
  _events = [];

  // Events that arrive while the workspace is hidden are kept and rendered once when it is shown.
  _hiddenRefresh = createHiddenRefresh(() => this._render());

  suspendLayout(context) {
    this._hiddenRefresh.suspend(context);
  }

  resumeLayout(context) {
    this._hiddenRefresh.resume(context);
  }

  initCallback() {
    this._onEvent = (e) => this._addEvent(e.detail);
    globalEvents.addEventListener('tool-event', this._onEvent);
    dashEvents.addEventListener('global-tool-event', this._onEvent);
    this._events = [...(dashState.events || [])].reverse().slice(0, MAX_EVENTS);
    this._render();
  }

  // A layout move disconnects and reconnects the panel without a new initCallback, so teardown waits for destroy.
  destroyCallback() {
    globalEvents.removeEventListener('tool-event', this._onEvent);
    dashEvents.removeEventListener('global-tool-event', this._onEvent);
  }

  _scopeProjectId() {
    let workspace = /** @type {import('../../components/PgWorkspace/PgWorkspace.js').PgWorkspace | null} */ (this.closest('pg-workspace'));
    let workspaceId = workspace?._projectId;
    return workspaceId && workspaceId !== 'global' ? workspaceId : null;
  }

  _addEvent(event) {
    if (!event) return;
    this._events.unshift(event);
    if (this._events.length > MAX_EVENTS) {
      this._events.pop();
    }
    if (!this._hiddenRefresh.postpone()) this._render();
  }

  _render() {
    this._hiddenRefresh.done();
    let scopeProjectId = this._scopeProjectId();
    let lookups = {
      projects: dashState.projectHistory || [],
      chats: byId(dashState.chats),
      tasks: byId(stateSync.get('tasks')),
      cards: byId(stateSync.get('workflowCards')),
    };
    let scoped = this._events.filter((event) => recordInScope(event, scopeProjectId, lookups));
    this.ref.eventFeed?.setEvents(toToolEventFeedItems(scoped), { maxItems: MAX_EVENTS });
  }
}

OpsPanel.template = template;
OpsPanel.rootStyles = css;

OpsPanel.reg('pg-ops-panel');
