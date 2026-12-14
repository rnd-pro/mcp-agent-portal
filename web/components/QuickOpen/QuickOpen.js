// @ctx .context/web/components/quick-open.ctx
import { QuickOpen as BaseQuickOpen, collectQuickOpenFilesFromSkeleton, searchQuickOpenItems } from 'symbiote-ui/ui/navigation';
import { buildHash, getRoute, parseQuery } from 'symbiote-ui/layout';
import { state, events, emit, api, getActiveRouteProjectId, skeletonMatchesProject } from '../../explorer-context.js';
import { events as dashEvents } from '../../dashboard-state.js';
import { tPortal } from '../../common/localization.js';
import { skeletonSymbols } from '../../common/code-navigation.js';

/**
 * Items of the quick open modes: "@name" lists the project's exported functions and classes, ":120" goes to a line
 * of the open file.
 * @param {string} query
 * @param {any} skeleton
 * @param {string | null} activeFile
 * @param {number} limit
 * @returns {Array<{ item: object, score: number }> | null} null for the file mode
 */
export function searchQuickOpenMode(query, skeleton, activeFile, limit) {
  if (query.startsWith('@')) {
    let symbols = skeleton ? skeletonSymbols(skeleton).map((symbol) => ({
      id: `${symbol.file}#${symbol.name}`,
      label: symbol.name,
      path: symbol.file,
      value: symbol.file,
      symbol: symbol.name,
      line: symbol.line,
    })) : [];
    return searchQuickOpenItems(symbols, query.slice(1), limit);
  }
  if (query.startsWith(':')) {
    let line = Number(query.slice(1).trim());
    if (!activeFile || !Number.isInteger(line) || line < 1) return [];
    return [
      {
        item: {
          id: `${activeFile}:${line}`,
          label: tPortal('nav.goToLine', { line }),
          path: activeFile,
          value: activeFile,
          line,
        },
        score: 1,
      },
    ];
  }
  return null;
}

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

  _search(query) {
    let projectId = getActiveRouteProjectId();
    let skeleton = skeletonMatchesProject(state.skeleton, projectId) ? state.skeleton : null;
    let results = searchQuickOpenMode(String(query || '').trim(), skeleton, state.activeFile, this.$.maxResults);
    if (!results) {
      super._search(query);
      return;
    }
    this._results = results;
    this._renderResults();
  }

  async _openSelection(item) {
    let file = item.value;
    if (!file) return;
    let line = item.line || null;
    if (!line && item.symbol) line = Number((await api('/api/expand', { symbol: item.symbol }).catch(() => null))?.line) || null;

    state.activeFile = file;
    emit('file-selected', { path: file, line, source: 'quick-open' });

    let route = getRoute();
    let params = parseQuery(route.query || '');
    delete params.line;
    if (line) params.line = String(line);
    let nextHash = buildHash('explorer', file, params);
    if (location.hash.startsWith('#explorer')) {
      history.replaceState(null, '', `#${nextHash}`);
    } else {
      location.hash = nextHash;
    }
  }
}

QuickOpen.reg('pg-quick-open');
