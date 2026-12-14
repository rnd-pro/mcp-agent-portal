// @ctx .context/web/components/quick-open.ctx
import { QuickOpen as BaseQuickOpen, collectQuickOpenFilesFromSkeleton } from 'symbiote-ui/ui/navigation';
import { buildHash, getRoute, parseQuery } from 'symbiote-ui/layout';
import { state, events, emit, getActiveRouteProjectId, skeletonMatchesProject } from '../../app.js';
import { events as dashEvents } from '../../dashboard-state.js';
import { tPortal } from '../../common/localization.js';

// Lists the files of the active project only; until its skeleton arrives the list says it is loading.
export class QuickOpen extends BaseQuickOpen {
  _portalQuickOpenInitialized = false;

  renderCallback() {
    super.renderCallback();

    if (this._portalQuickOpenInitialized) return;
    this._portalQuickOpenInitialized = true;
    this.setAttribute('loading-text', tPortal('text.loadingFiles'));

    events.addEventListener('skeleton-loaded', /** @param {CustomEvent} event */ (event) => this._collectFiles(event.detail));
    events.addEventListener('skeleton-failed', /** @param {CustomEvent} event */ (event) => {
      if ((event.detail.projectId || null) === getActiveRouteProjectId()) this.setLoading(false);
    });
    dashEvents.addEventListener('active-project-changed', () => this._syncProject());
    this.addEventListener('quick-open-select', /** @param {CustomEvent} event */ (event) => this._openSelection(event.detail));

    this._syncProject();
  }

  _syncProject() {
    let projectId = getActiveRouteProjectId();
    if (state.skeleton && (state.skeletonProjectId ?? null) === projectId && skeletonMatchesProject(state.skeleton, projectId)) {
      this._collectFiles(state.skeleton);
      return;
    }
    this.setFiles([]);
    this.setLoading(true);
  }

  _collectFiles(skeleton) {
    if (!skeletonMatchesProject(skeleton, getActiveRouteProjectId())) return;
    this.setFiles(collectQuickOpenFilesFromSkeleton(skeleton));
    this.setLoading(false);
  }

  _openSelection(item) {
    let file = item.value;
    if (!file) return;

    state.activeFile = file;
    emit('file-selected', { path: file, source: 'quick-open' });

    let route = getRoute();
    let params = parseQuery(route.query || '');
    let nextHash = buildHash('explorer', file, params);
    if (location.hash.startsWith('#explorer')) {
      history.replaceState(null, '', `#${nextHash}`);
    } else {
      location.hash = nextHash;
    }
  }
}

QuickOpen.reg('pg-quick-open');
