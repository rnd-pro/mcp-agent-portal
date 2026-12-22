import { Symbiote } from '@symbiotejs/symbiote';
import { mcpCall } from '../../common/mcp-call.js';
import './ActiveContextItem.js';
import template from './ActiveContext.tpl.js';
import css from './ActiveContext.css.js';
import { events } from '../../dashboard-state.js';
import { createHiddenRefresh } from '../../common/hidden-refresh.js';
import { tPortal } from '../../common/localization.js';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/list';
import 'symbiote-ui/ui/layout';

export class ActiveContext extends Symbiote {
  _teardown = new AbortController();

  // Tracked-file changes while the workspace is hidden load nothing; one load runs when it is shown.
  _hiddenRefresh = createHiddenRefresh(() => this.loadContext());

  suspendLayout(context) {
    this._hiddenRefresh.suspend(context);
  }

  resumeLayout(context) {
    this._hiddenRefresh.resume(context);
  }

  init$ = {
    files: [],
    hasFiles: false,
    emptyMessage: tPortal('text.loadingDots'),
    emptyClass: 'ctx-empty-loading',
    onRefresh: () => {
      this.loadContext();
    },
  };

  initCallback() {
    this.loadContext();

    // Delegated click handler for untrack buttons
    this.ref.fileList.addEventListener('click', (e) => {
      let btn = e.target?.closest?.('[data-untrack]');
      if (btn) this.untrack(btn.dataset.untrack);
    });

    // Auto-refresh when tools are called
    events.addEventListener('global-tool-event', /** @param {CustomEvent} e */ (e) => {
      let t = e.detail;
      if (t && t.server === 'agent-pool' && (t.tool === 'track_files' || t.tool === 'untrack_files')) {
        clearTimeout(this._refreshTimer);
        this._refreshTimer = setTimeout(() => {
          if (!this._hiddenRefresh.postpone()) this.loadContext();
        }, 500);
      }
    }, { signal: this._teardown.signal });
  }

  destroyCallback() {
    this._teardown.abort();
    clearTimeout(this._refreshTimer);
  }

  async loadContext() {
    this._hiddenRefresh.done();
    try {
      this.set$({
        files: [],
        hasFiles: false,
        emptyMessage: tPortal('text.loadingDots'),
        emptyClass: 'ctx-empty-loading',
      });
      let res = await mcpCall('agent-pool', 'get_tracked_files', {});

      let data = res;
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch { data = { tracked_files: [] }; }
      }
      if (!data) data = { tracked_files: [] };

      let files = data.tracked_files || [];
      if (files.length === 0) {
        this.set$({
          files: [],
          hasFiles: false,
          emptyMessage: tPortal('text.noFilesTracked'),
          emptyClass: 'ctx-empty-muted',
        });
        return;
      }

      this.set$({
        files: files.map((file) => ({
          file,
          label: file.split('/').pop(),
        })),
        hasFiles: true,
        emptyMessage: '',
        emptyClass: '',
      });
    } catch (err) {
      this.set$({
        files: [],
        hasFiles: false,
        emptyMessage: err.message,
        emptyClass: 'ctx-empty-error',
      });
    }
  }

  async untrack(path) {
    try {
      await mcpCall('agent-pool', 'untrack_files', { files: [path] });
      this.loadContext();
    } catch (e) {
      console.error('Untrack failed', e);
    }
  }
}

ActiveContext.template = template;
ActiveContext.rootStyles = css;
ActiveContext.reg('pg-active-context');

export default ActiveContext;
