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

function makeIcon(name, className = '') {
  let icon = document.createElement('span');
  icon.className = `material-symbols-outlined${className ? ` ${className}` : ''}`;
  icon.textContent = name;
  return icon;
}

function setListItem(item, data) {
  if (typeof item.setItem === 'function') {
    item.setItem(data);
    return;
  }
  customElements.whenDefined('sn-list-item').then(() => item.setItem(data));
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
    const skeleton = state.skeleton;
    if (!skeleton) {
      this._clearOutline();
      return;
    }

    const exportsByFile = skeleton.X || {};
    const labels = skeleton.L || {};
    const exports = exportsByFile[file];
    if (!exports || exports.length === 0) {
      this._clearOutline();
      return;
    }

    let section = document.createElement('div');
    section.className = 'pg-outline-section';

    let title = document.createElement('sn-section-header');
    title.setAttribute('icon', 'account_tree');
    title.setAttribute('heading', tPortal('graph.info.exports'));
    title.setAttribute('description', String(exports.length));

    let items = exports.map((exportName) => {
      let item = document.createElement('sn-list-item');
      item.className = 'pg-outline-item';
      item.title = exportName;
      setListItem(item, {
        icon: 'function',
        label: labels[exportName] || exportName,
        description: exportName,
        item: { exportName },
      });
      return item;
    });

    section.replaceChildren(title, ...items);
    this.ref.outline.replaceChildren(section);
  }

  // Loading shows the region placeholder (aria-busy); a failure shows the failed state with Retry, distinct from
  // a file without documentation (empty).
  async _loadCtx(file, projectId = getActiveRouteProjectId()) {
    this._shownDoc = { file, projectId };
    let clear = () => this.ref.content.replaceChildren();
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
          this.ref.content.replaceChildren();
          return;
        }
        this._renderDocs(docsOf(response));
      },
    });
  }

  _renderDocs(docs) {
    if (typeof docs === 'string') {
      this._renderCtx(docs);
      return;
    }
    let raw = /** @type {import('../../../types/symbiote-ui-elements').CodeBlock} */ (document.createElement('code-block'));
    raw.className = 'pg-ctx-raw';
    this.ref.content.replaceChildren(raw);
    customElements.whenDefined('code-block').then(() => {
      if (raw.isConnected) raw.setContent(JSON.stringify(docs, null, 2), 'json');
    });
  }

  _clearOutline() {
    this.ref.outline.replaceChildren();
  }

  // The region's sn-empty-state shows the message.
  _renderContentEmpty(message) {
    this.ref.content.replaceChildren();
    let region = this.ref.region;
    region.setAttribute('empty-text', message);
    region.removeAttribute('error-text');
    region.removeAttribute('status-text');
    region.setAttribute('state', 'empty');
  }

  _renderCtx(value) {
    let nodes = value.split('\n').map((line) => this._lineNode(line)).filter(Boolean);
    this.ref.content.replaceChildren(...nodes);
  }

  _lineNode(line) {
    if (!line.trim()) return null;

    if (line.startsWith('export ') || line.match(/^\s+\w/)) {
      let sig = document.createElement('div');
      sig.className = 'pg-ctx-sig';
      sig.textContent = line;
      return sig;
    }

    if (line.startsWith('- [x]') || line.startsWith('- [ ]')) {
      let passed = line.startsWith('- [x]');
      let test = document.createElement('div');
      test.className = `pg-ctx-test ${passed ? 'passed' : 'pending'}`;
      test.append(
        makeIcon(passed ? 'check_circle' : 'radio_button_unchecked', 'pg-ctx-test-icon'),
        document.createTextNode(line.slice(5)),
      );
      return test;
    }

    let desc = document.createElement('div');
    desc.className = 'pg-ctx-desc';
    desc.textContent = line;
    return desc;
  }
}

CtxPanel.template = template;
CtxPanel.rootStyles = css;
CtxPanel.reg('pg-ctx-panel');
