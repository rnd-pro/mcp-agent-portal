import { Symbiote } from '@symbiotejs/symbiote';
import { events } from '../../explorer-context.js';
import { tPortal } from '../../common/localization.js';
import { isAbortError } from '../../common/http.js';
import { createLatest } from '../../common/request-scope.js';
import { parseQuery } from 'symbiote-ui/layout';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/layout';
import './SkillMetadata.js';
import template from './SkillManager.tpl.js';
import styles from './SkillManager.css.js';

const EDITABLE_EXTS = new Set(['.md', '.markdown', '.json', '.js', '.yml', '.yaml', '.txt']);

function extensionOf(path) {
  let match = String(path || '').match(/(\.[^.\\/]+)$/);
  return match ? match[1].toLowerCase() : '';
}

function portalRelativePath(path) {
  return String(path || '').replace(/^\.agent-portal\/?/, '');
}

function isMarkdown(path) {
  return /\.(md|markdown)$/i.test(path || '');
}

function activeProjectId() {
  let query = String(location.hash || '').split('?')[1] || '';
  return new URLSearchParams(query).get('project') || null;
}

function withActiveProject(url) {
  let projectId = activeProjectId();
  if (!projectId) return url;
  let separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}project=${encodeURIComponent(projectId)}`;
}

function normalizeRoutePath(path) {
  let value = String(path || '').trim();
  if (!value || value.includes('\0') || value.split('/').includes('..')) return '';
  if (value.startsWith('.agent-portal/') || value.startsWith('.open-library/')) return value;
  if (value.startsWith('agent-portal/') || value.startsWith('open-library/')) return `.${value}`;
  return `.agent-portal/${value.replace(/^\/+/, '')}`;
}

function routeFileRequest() {
  let hash = String(location.hash || '').replace(/^#/, '');
  let [routePart, query = ''] = hash.split('?');
  let panel = routePart.split('/')[0] || '';
  if (panel !== 'skills') return null;
  let params = parseQuery(query);
  let path = normalizeRoutePath(params.path);
  if (!path) return null;
  return {
    path,
    source: path.startsWith('.open-library/') ? 'open-library' : 'team',
  };
}

export class SkillManager extends Symbiote {
  init$ = {
    filename: tPortal('text.selectFile'),
    statusText: '',
    dirty: false,
    hasFile: false,
    canEdit: false,
    canInstall: false,
    editMode: false,
    saving: false,
    modeLabel: tPortal('skillEditor.edit'),
    onSave: () => this.saveCurrentFile(),
    onInstall: () => this.installCurrentOpenFile(),
    onToggleEdit: () => this.setEditMode(!this.$.editMode)
  };

  _teardown = new AbortController();
  _fileRequests = createLatest();
  _saves = createLatest();
  // Counts edits, so a save knows whether the text changed while it was written.
  _editVersion = 0;

  initCallback() {
    let { signal } = this._teardown;
    events.addEventListener('file-selected', /** @param {CustomEvent} event */ (event) => {
      let path = event.detail.path || '';
      if (path.startsWith('.agent-portal/')) this.loadFile(path);
      if (path.startsWith('.open-library/')) this.loadFile(path, { source: 'open-library' });
    }, { signal });
    window.addEventListener('hashchange', () => this._loadRouteFile(), { signal });
    this.ref.editor.$.ariaLabel = tPortal('skillEditor.source');
    this.ref.editor.addEventListener('source-editor-input', () => {
      this._editVersion += 1;
      this.setDirty(true);
      this.syncPreview();
      this.dispatchMetadata();
    });
    this.ref.preview.addEventListener('click', () => {
      if (this._currentPath && !this.ref.editor.disabled) this.setEditMode(true);
    });
    this._loadRouteFile();
  }

  // A layout move disconnects and reconnects the panel without a new initCallback, so teardown waits for destroy.
  destroyCallback() {
    this._teardown.abort();
    this._fileRequests.dispose();
    this._saves.dispose();
  }

  _loadRouteFile() {
    let request = routeFileRequest();
    if (!request || request.path === this._routePath) return;
    this._routePath = request.path;
    events.dispatchEvent(new CustomEvent('file-selected', {
      detail: {
        path: request.path,
        source: request.source,
        fromRoute: true,
      },
    }));
  }

  async fetchJson(url, options) {
    let res = await fetch(url, options);
    let data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async loadFile(path, { source = 'team' } = {}) {
    if (this.$.dirty && !confirm(tPortal('text.unsavedOpenConfirm'))) return;
    this._currentPath = path;
    this._currentSource = source;
    this.$.filename = path;
    this.$.hasFile = false;
    this.$.canEdit = false;
    this.$.canInstall = false;
    this.$.statusText = tPortal('text.loadingDots');
    // The previous file's text goes at once and the last opened file wins: a slower answer for a file opened before
    // never fills this one, so Save cannot write one file's text under another's path.
    this.ref.editor.setContent('');
    this.ref.editor.disabled = true;
    this.setDirty(false);
    let ticket = this._fileRequests.begin({
      project: activeProjectId() || 'global',
      tab: 'skills',
      panel: 'skill-manager',
      operation: 'file',
    });
    try {
      let relPath = portalRelativePath(path.replace(/^\.open-library\/?/, ''));
      let url = source === 'open-library'
        ? `/api/agent-portal/open-library/file?path=${encodeURIComponent(relPath)}`
        : withActiveProject(`/api/agent-portal/file?path=${encodeURIComponent(relPath)}`);
      let data = await this.fetchJson(url, {
        signal: ticket.signal,
      });
      if (!ticket.isCurrent()) return;
      this.ref.editor.setContent(data.content || '');
      this.ref.editor.disabled = source === 'open-library' || !EDITABLE_EXTS.has(extensionOf(path));
      this.ref.editor.setLanguage(isMarkdown(path) ? 'markdown' : extensionOf(path).replace(/^\./, '') || 'plain');
      this.syncPreview();
      this.setEditMode(source !== 'open-library' && !isMarkdown(path));
      this.$.hasFile = true;
      this.$.canEdit = source !== 'open-library' && !this.ref.editor.disabled;
      this.$.canInstall = source === 'open-library';
      this.setDirty(false);
      this.dispatchMetadata();
    } catch (err) {
      if (!ticket.isCurrent() || isAbortError(err)) return;
      this.ref.editor.setContent(tPortal('text.errorWithMessage', { message: err.message }));
      this.ref.editor.disabled = true;
      this.$.hasFile = true;
      this.$.canEdit = false;
      this.$.canInstall = false;
      this.$.statusText = tPortal('text.error');
    }
  }

  setDirty(dirty) {
    this.$.dirty = dirty;
    this.$.statusText = dirty ? tPortal('text.modified') : '';
    this.dispatchMetadata();
  }

  setEditMode(editMode) {
    this.$.editMode = !!editMode;
    this.$.modeLabel = tPortal(this.$.editMode ? 'skillEditor.view' : 'skillEditor.edit');
    this.toggleAttribute('mode-edit', this.$.editMode);
    if (this.$.editMode) {
      requestAnimationFrame(() => this.ref.editor.focus());
    } else {
      this.syncPreview();
    }
  }

  syncPreview() {
    let preview = this.ref.preview;
    if (!preview) return;
    let path = this._currentPath || '';
    let markdown = isMarkdown(path);
    preview.setBasePath(path);
    preview.$.lang = markdown ? 'md' : 'plain';
    preview.$.code = this.ref.editor.getContent();
  }

  dispatchMetadata() {
    if (!this._currentPath) return;
    events.dispatchEvent(new CustomEvent('agent-portal-file-loaded', {
      detail: {
        path: this._currentPath,
        content: this.ref.editor.getContent(),
        editable: !this.ref.editor.disabled
      }
    }));
  }

  applyContent(content) {
    this._editVersion += 1;
    this.ref.editor.setContent(content, { dirty: true });
    this.syncPreview();
    this.setDirty(true);
  }

  // One save at a time, written to the file it started for. Text typed while it runs stays unsaved.
  saveCurrentFile() {
    let path = this._currentPath;
    if (!path || this.ref.editor.disabled) return;
    return this._saves.run({
      project: activeProjectId() || 'global',
      tab: 'skills',
      panel: 'skill-manager',
      operation: 'save',
    }, async () => {
      let savedVersion = this._editVersion;
      this.$.saving = true;
      this.$.statusText = tPortal('text.saving');
      try {
        await this.fetchJson(withActiveProject('/api/agent-portal/file'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: activeProjectId(),
            path: portalRelativePath(path),
            content: this.ref.editor.getContent()
          })
        });
        if (this._currentPath !== path) return;
        if (this._editVersion !== savedVersion) {
          this.setDirty(true);
          return;
        }
        this.setDirty(false);
        if (isMarkdown(path)) this.setEditMode(false);
        this.$.statusText = tPortal('text.saved');
        setTimeout(() => {
          if (!this.$.dirty) this.$.statusText = '';
        }, 1200);
      } catch (err) {
        if (this._currentPath === path) this.$.statusText = tPortal('text.errorWithMessage', { message: err.message });
      } finally {
        this.$.saving = false;
      }
    });
  }

  async installCurrentOpenFile() {
    if (!this._currentPath?.startsWith('.open-library/')) return;
    let sourcePath = this._currentPath.replace(/^\.open-library\/?/, '');
    this.$.statusText = tPortal('text.installing');
    try {
      let data = await this.fetchJson(withActiveProject('/api/agent-portal/open-library/install'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: activeProjectId(),
          sourcePath
        })
      });
      events.dispatchEvent(new CustomEvent('agent-portal-tree-refresh'));
      this.$.statusText = tPortal('text.installed');
      let teamPath = `.agent-portal/${data.targetPath || sourcePath}`;
      setTimeout(() => this.loadFile(teamPath), 150);
    } catch (err) {
      this.$.statusText = tPortal('text.errorWithMessage', { message: err.message });
    }
  }
}

SkillManager.template = template;
SkillManager.rootStyles = styles;
SkillManager.reg('pg-skill-manager');

export default SkillManager;
