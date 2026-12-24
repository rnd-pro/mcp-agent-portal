import { tPortal } from '../common/localization.js';
import { isAbortError } from '../common/http.js';
import { createLatest } from '../common/request-scope.js';
import { panelProjectId } from '../common/workspace-scope.js';

/**
 * The app functions the loader uses (web/app.js), passed in so the loader runs without the app shell.
 * @typedef {object} GraphApp
 * @property {(route: string, params?: object, options?: { signal?: AbortSignal }) => Promise<any>} api
 * @property {{ skeleton: object | null, skeletonProjectId?: string | null }} state
 * @property {(name: string, detail?: any) => void} emit
 * @property {() => string | null} getActiveRouteProjectId
 * @property {(skeleton: object, projectId: string | null) => boolean} skeletonMatchesProject
 */

/**
 * @typedef {HTMLElement & {
 *   _showLoader(): void,
 *   _hideLoader(): void,
 *   _setProgress(pct: number, phase: string, sub?: string): void,
 *   _routePrefix?: string,
 * }} GraphPanel
 */

/**
 * Skeleton load feedback of a graph panel. The build overlay shows progress while the skeleton loads; a failure
 * replaces it with a failed region and Retry. An ordinary refresh may keep a drawn graph. On authorization
 * changes the panel masks the graph immediately and discards its contents before reporting a rejection.
 */
export class GraphLoadState {
  #requests = createLatest();
  #inflight = null;
  #panel;
  #region;
  #app;

  /**
   * @param {GraphPanel} panel
   * @param {HTMLElement} region An `sn-async-state` element over the graph
   * @param {object} options
   * @param {GraphApp} options.app
   * @param {(projectId: string | null) => boolean} options.hasGraph Whether the panel shows a graph of that project
   */
  constructor(panel, region, { app, hasGraph }) {
    this.#panel = panel;
    this.#region = region;
    this.#app = app;
    this.hasGraph = hasGraph;
    region.setAttribute('retry-text', tPortal('text.retry'));
    region.addEventListener('async-state-retry', () => this.fetch(this.projectId()));
  }

  /**
   * The project the panel draws: its workspace's project, or the active route's outside a workspace.
   * @returns {string | null}
   */
  projectId() {
    return panelProjectId(/** @type {any} */ (this.#panel), this.#app.getActiveRouteProjectId());
  }

  /**
   * The shared skeleton of a project when it carries file imports, which the graph needs; otherwise null.
   * @param {string | null} projectId
   * @returns {object | null}
   */
  loadedSkeleton(projectId) {
    let { state, skeletonMatchesProject } = this.#app;
    let loaded = state.skeleton
      && state.skeletonProjectId === projectId
      && skeletonMatchesProject(state.skeleton, projectId)
      && state.skeleton.I;
    return loaded ? state.skeleton : null;
  }

  /**
   * Shows the overlay until the graph's data arrives. A visible panel requests the imports detail once; a hidden one
   * requests nothing and waits for its next visible check.
   * @param {string | null} projectId
   */
  waitForSkeleton(projectId) {
    if (projectId !== this.#app.getActiveRouteProjectId()) return;
    this.#showLoading();
    if (this.#isVisible() && !this.loadedSkeleton(projectId)) this.fetch(projectId);
  }

  /** @returns {boolean} */
  #isVisible() {
    return this.#panel.style.display !== 'none' && this.#panel.offsetWidth > 0;
  }

  /** @param {string | null} projectId */
  async fetch(projectId) {
    if (this.projectId() !== projectId || this.#app.getActiveRouteProjectId() !== projectId) return;
    if (this.#inflight?.projectId === projectId) return;
    let { api, state, emit, skeletonMatchesProject } = this.#app;
    let ticket = this.#requests.begin({
      project: projectId || 'global',
      tab: this.#panel._routePrefix || 'graph',
      panel: 'dep-graph',
      operation: 'skeleton',
    });
    let inflight = { projectId };
    this.#inflight = inflight;
    if (this.hasGraph(projectId)) {
      this.#write('refreshing');
    } else {
      this.#showLoading();
    }
    try {
      let skeleton = await api('/api/skeleton', { projectId, imports: true }, { signal: ticket.signal });
      if (!ticket.isCurrent() || this.projectId() !== projectId) return;
      if (this.#app.getActiveRouteProjectId() !== projectId) return;
      if (!skeletonMatchesProject(skeleton, projectId)) return;
      let hadShared = Boolean(state.skeleton)
        && state.skeletonProjectId === projectId
        && skeletonMatchesProject(state.skeleton, projectId);
      state.skeleton = skeleton;
      state.skeletonProjectId = projectId;
      this.settle();
      emit(hadShared ? 'skeleton-detailed' : 'skeleton-loaded', skeleton);
    } catch (error) {
      if (isAbortError(error) || !ticket.isCurrent()) return;
      if (this.projectId() !== projectId || this.#app.getActiveRouteProjectId() !== projectId) return;
      this.fail(projectId, error);
    } finally {
      if (this.#inflight === inflight) this.#inflight = null;
    }
  }

  /**
   * @param {string | null} projectId
   * @param {unknown} error
   * @param {string} [failedText]
   */
  fail(projectId, error, failedText = '') {
    let keep = this.hasGraph(projectId);
    let text = failedText || tPortal(keep ? 'graph.refreshFailed' : 'graph.loadFailed');
    if (!keep) this.#panel._hideLoader();
    this.#region.setAttribute('failed-text', text);
    this.#write(keep ? 'ready' : 'failed', /** @type {any} */ (error)?.message || String(error), text);
  }

  /** Clears the failure and refresh states once the skeleton arrived. */
  settle() {
    this.#write('idle');
  }

  /** Supersede a pending request when the router starts a new validation, clears this scope or shows another project. */
  cancel() {
    this.#requests.dispose();
    this.#requests = createLatest();
    if (!this.#inflight) return;
    this.#inflight = null;
    this.settle();
  }

  dispose() {
    this.#requests.dispose();
  }

  #showLoading() {
    this.settle();
    this.#panel._showLoader();
    this.#panel._setProgress(5, tPortal('graph.phase.loading'));
  }

  /**
   * @param {string} value
   * @param {string} [errorText]
   * @param {string} [statusText]
   */
  #write(value, errorText = '', statusText = '') {
    for (let [name, text] of [
      ['error-text', errorText],
      ['status-text', statusText],
    ]) {
      if (text) {
        this.#region.setAttribute(name, text);
      } else {
        this.#region.removeAttribute(name);
      }
    }
    this.#region.setAttribute('state', value);
  }
}
