// @ctx .context/web/panels/ctx-panel.ctx
import Symbiote from '@symbiotejs/symbiote';
import { getSourceLanguage } from 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/list';
import 'symbiote-ui/ui/layout';
import { api, events, getActiveRouteProjectId, state } from '../../explorer-context.js';
import { tPortal } from '../../common/localization.js';
import '../../common/async-feedback-locales.js';
import { panelShowsProject } from '../../common/workspace-scope.js';
import { createLatest, loadInto } from '../../common/request-scope.js';
import './CtxPanelItems.js';
import template from './CtxPanel.tpl.js';
import css from './CtxPanel.css.js';

/** @param {any} response */
function docsOf(response) {
  return response?.docs || response?.content || '';
}

/** @param {any} response */
function hasNoDocs(response) {
  let docs = docsOf(response);
  return !docs || (typeof docs === 'string' && !docs.trim());
}

/**
 * @param {string} line
 */
function parseDocLine(line) {
  if (!line.trim()) return null;

  if (line.startsWith('export ') || line.match(/^\s+\w/)) {
    return {
      isSig: true,
      isTest: false,
      isDesc: false,
      text: line,
      icon: '',
      testClass: 'pg-ctx-test',
    };
  }

  if (line.startsWith('- [x]') || line.startsWith('- [ ]')) {
    let passed = line.startsWith('- [x]');
    return {
      isSig: false,
      isTest: true,
      isDesc: false,
      text: line.slice(5),
      icon: passed ? 'check_circle' : 'radio_button_unchecked',
      testClass: `pg-ctx-test ${passed ? 'passed' : 'pending'}`,
    };
  }

  return {
    isSig: false,
    isTest: false,
    isDesc: true,
    text: line,
    icon: '',
    testClass: 'pg-ctx-test',
  };
}

/**
 * @param {string} projectId
 * @param {string} file
 */
function docScope(projectId, file) {
  return {
    project: projectId || 'global',
    tab: 'explorer',
    panel: 'ctx-panel',
    operation: `docs:${file}`,
  };
}

export class CtxPanel extends Symbiote {
  init$ = {
    hasOutline: false,
    outlineCount: '0',
    outlineItems: [],
    hasDocLines: false,
    docLines: [],
    hasRawDocs: false,
  };

  // Latest wins: a late answer for an earlier file or project never replaces the shown file's documentation.
  _docRequests = createLatest();
  _teardown = new AbortController();
  _shownDoc = null;

  initCallback() {
    let region = this.ref.region;
    region.setAttribute('failed-text', tPortal('docs.failed'));
    region.setAttribute('retry-text', tPortal('text.retry'));
    region.addEventListener('async-state-retry', () => {
      if (this._shownDoc) this._loadCtx(this._shownDoc.file, this._shownDoc.projectId);
    }, { signal: this._teardown.signal });
    this._renderContentEmpty(tPortal('text.selectFileDocumentation'));

    let { signal } = this._teardown;
    let clearOutline = /** @param {CustomEvent} event */ (event) => {
      let { projectId } = event.detail;
      if (projectId === undefined || panelShowsProject(this, projectId)) this._clearOutline();
    };
    events.addEventListener('skeleton-pending', clearOutline, { signal });
    events.addEventListener('skeleton-cleared', clearOutline, { signal });
    events.addEventListener('skeleton-loaded', () => {
      if (this._shownDoc && this._shownDoc.projectId === state.skeletonProjectId && getSourceLanguage(this._shownDoc.file) !== 'md') {
        this._loadOutline(this._shownDoc.file);
      }
    }, { signal });

    events.addEventListener('file-selected', /** @param {CustomEvent} event */ (event) => {
      this._handleFileSelected(event.detail);
    }, { signal: this._teardown.signal });
  }

  destroyCallback() {
    this._teardown.abort();
    this._docRequests.dispose();
  }

  _handleFileSelected(detail = {}) {
    let file = detail.path;
    let projectId = detail.projectId || getActiveRouteProjectId();
    if (!panelShowsProject(this, projectId)) return;
    if (getSourceLanguage(file) === 'md') {
      this._clearOutline();
      this._loadCtx(file, projectId);
      return;
    }
    this._loadOutline(file);
    this._loadCtx(file, projectId);
  }

  _loadOutline(file) {
    let skeleton = state.skeleton;
    if (!skeleton) {
      this._clearOutline();
      return;
    }

    let exportsByFile = skeleton.X || {};
    let labels = skeleton.L || {};
    let exports = exportsByFile[file];
    if (!exports || exports.length === 0) {
      this._clearOutline();
      return;
    }

    this.set$({
      hasOutline: true,
      outlineCount: String(exports.length),
      outlineItems: exports.map((exportName) => ({
        exportName,
        label: labels[exportName] || exportName,
      })),
    });
  }

  // Loading shows the region placeholder (aria-busy); a failure shows the failed state with Retry, distinct from
  // a file without documentation (empty).
  async _loadCtx(file, projectId = getActiveRouteProjectId()) {
    this._shownDoc = { file, projectId };
    let clear = () => this._clearContent();
    if (getSourceLanguage(file) === 'md') {
      this.ref.region.setAttribute('empty-text', tPortal('text.markdownShownInViewer'));
      await loadInto(this.ref.region, this._docRequests, docScope(projectId, file), async () => null, {
        clear,
        isEmpty: () => true,
      });
      return;
    }

    this.ref.region.setAttribute('empty-text', tPortal('text.noCtxDocumentation'));
    await loadInto(this.ref.region, this._docRequests, docScope(projectId, file), ({ signal }) => api('/api/docs', { file, projectId }, { signal }), {
      clear,
      isEmpty: hasNoDocs,
      apply: (response) => {
        if (hasNoDocs(response)) {
          this._clearContent();
          return;
        }
        this._renderDocs(docsOf(response));
      },
    });
  }

  _clearContent() {
    this.set$({
      hasDocLines: false,
      docLines: [],
      hasRawDocs: false,
    });
  }

  _renderDocs(docs) {
    if (typeof docs === 'string') {
      this._renderCtx(docs);
      return;
    }
    this.set$({
      hasDocLines: false,
      docLines: [],
      hasRawDocs: true,
    });
    let raw = /** @type {import('../../../types/symbiote-ui-elements').CodeBlock | null} */ (this.ref.rawCode);
    if (!raw) return;
    customElements.whenDefined('code-block').then(() => {
      if (raw.isConnected) raw.setContent(JSON.stringify(docs, null, 2), 'json');
    });
  }

  _clearOutline() {
    this.set$({
      hasOutline: false,
      outlineCount: '0',
      outlineItems: [],
    });
  }

  // The region's sn-empty-state shows the message.
  _renderContentEmpty(message) {
    this._clearContent();
    let region = this.ref.region;
    region.setAttribute('empty-text', message);
    region.removeAttribute('error-text');
    region.removeAttribute('status-text');
    region.setAttribute('state', 'empty');
  }

  _renderCtx(value) {
    let lines = value.split('\n').map(parseDocLine).filter(Boolean);
    this.set$({
      hasDocLines: lines.length > 0,
      docLines: lines,
      hasRawDocs: false,
    });
  }
}

CtxPanel.template = template;
CtxPanel.rootStyles = css;
CtxPanel.reg('pg-ctx-panel');
