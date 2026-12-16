/**
 * Global Console panel: opens along the bottom edge from any panel menu and shows backend and browser log lines.
 *
 * @module panels/PortalConsole
 */
import { Symbiote } from '@symbiotejs/symbiote';
import { sharedUiStyles as cssShared } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/control';
import { tPortal } from '../../common/localization.js';
import { createPanelPolling } from '../../common/panel-polling.js';
import { browserLog, clearBrowserLog, hookBrowserConsole } from './browser-log.js';
import cssLocal from './PortalConsole.css.js';
import template, { CONSOLE_LEVELS } from './PortalConsole.tpl.js';

const ROW_LIMIT = 500;
const POLL_MS = 1500;
const COPIED_MS = 1400;

/** @typedef {import('./browser-log.js').LogEntry} LogEntry */

/**
 * @param {string} className
 * @param {string} text
 */
function span(className, text) {
  let node = document.createElement('span');
  node.className = className;
  node.textContent = text;
  return node;
}

export class PortalConsole extends Symbiote {
  /** @type {LogEntry[]} */
  _entries = [];
  _lastSeq = 0;
  _browserRevision = 0;
  _loading = false;
  _follow = true;
  _copyTimer = null;
  _polling = createPanelPolling([
    {
      everyMs: POLL_MS,
      run: () => this.loadLogs(),
    },
  ]);

  initCallback() {
    hookBrowserConsole();
    this._field('level').value = 'info';
    for (let name of [
      'level',
      'source',
      'filter',
    ]) {
      this._field(name).oninput = () => this.renderRows();
    }
    this.ref.copyBtn.onclick = () => this.copyReport();
    this.ref.clearBtn.onclick = () => this.clearLogs();
    let rows = this.ref.rows;
    rows.onscroll = () => {
      this._follow = rows.scrollHeight - rows.scrollTop - rows.clientHeight < 24;
    };
    this.renderRows();
    this.loadLogs();
  }

  connectedCallback() {
    super.connectedCallback();
    this._polling.connect();
  }

  disconnectedCallback() {
    this._polling.disconnect();
    super.disconnectedCallback();
  }

  destroyCallback() {
    clearTimeout(this._copyTimer);
  }

  suspendLayout() {
    this._polling.suspend();
  }

  resumeLayout() {
    this._polling.resume();
  }

  /**
   * @param {string} name
   * @returns {HTMLInputElement | HTMLSelectElement}
   */
  _field(name) {
    return /** @type {HTMLInputElement | HTMLSelectElement} */ (this.ref[name]);
  }

  async loadLogs() {
    // A slow answer must not be requested twice: the same lines would be appended again.
    if (this._loading) return;
    this._loading = true;
    let added = 0;
    try {
      let response = await fetch(`/api/logs?since=${this._lastSeq}`, { cache: 'no-store' });
      if (response.ok) {
        let data = await response.json();
        // A lower sequence means the backend restarted and sent its whole buffer.
        if (data.seq < this._lastSeq) this._entries = [];
        this._lastSeq = data.seq ?? this._lastSeq;
        added = data.entries?.length ?? 0;
        if (added) this._entries = [...this._entries, ...data.entries].slice(-ROW_LIMIT);
      }
    } catch { /* the Portal is restarting; the next poll tries again */ }
    this._loading = false;
    // Unchanged rows stay in place, so a text selection survives the poll.
    if (added || browserLog().revision !== this._browserRevision) this.renderRows();
  }

  /** @returns {LogEntry[]} */
  _allEntries() {
    return [
      ...this._entries,
      ...browserLog().entries,
    ].sort((a, b) => a.t.localeCompare(b.t));
  }

  /** @param {LogEntry[]} entries */
  _filtered(entries) {
    let minLevel = CONSOLE_LEVELS.indexOf(this._field('level').value);
    let source = this._field('source').value;
    let query = this._field('filter').value.trim().toLowerCase();
    return entries.filter((entry) => {
      if (CONSOLE_LEVELS.indexOf(entry.level) < minLevel) return false;
      if (source && entry.source !== source) return false;
      return !query || `${entry.source} ${entry.text}`.toLowerCase().includes(query);
    }).slice(-ROW_LIMIT);
  }

  /** @param {LogEntry[]} entries */
  _syncSources(entries) {
    let select = /** @type {HTMLSelectElement} */ (this.ref.source);
    let known = new Set([...select.querySelectorAll('option')].map((option) => option.value));
    for (let entry of entries) {
      if (!entry.source || known.has(entry.source)) continue;
      known.add(entry.source);
      let option = document.createElement('option');
      option.value = entry.source;
      option.textContent = entry.source;
      select.append(option);
    }
  }

  renderRows() {
    this._browserRevision = browserLog().revision;
    let all = this._allEntries();
    this._syncSources(all);
    let list = this._filtered(all);
    let issues = all.filter((entry) => entry.level === 'error' || entry.level === 'warn').length;
    this.ref.issues.dataset.state = issues ? 'issues' : 'ok';
    this.ref.issues.textContent = tPortal('console.issues', { count: issues });
    this.ref.count.textContent = `${list.length}/${all.length}`;

    this.ref.rows.replaceChildren(...list.map((entry) => {
      let row = document.createElement('div');
      row.className = 'pc-row';
      row.dataset.level = entry.level;
      row.append(
        span('pc-time', `${entry.t.slice(11, 23)} `),
        span('pc-source', `[${entry.source}] `),
        document.createTextNode(entry.text),
      );
      return row;
    }));
    if (this._follow) this.ref.rows.scrollTop = this.ref.rows.scrollHeight;
  }

  async copyReport() {
    let report = this._filtered(this._allEntries())
      .map((entry) => `${entry.t.slice(11, 23)} [${entry.level.toUpperCase()}] [${entry.source}] ${entry.text}`)
      .join('\n');
    let button = this.ref.copyBtn;
    try {
      await navigator.clipboard.writeText(report);
      button.textContent = tPortal('console.copied');
    } catch {
      button.textContent = tPortal('console.copyFailed');
    }
    clearTimeout(this._copyTimer);
    this._copyTimer = setTimeout(() => {
      button.textContent = tPortal('console.copy');
    }, COPIED_MS);
  }

  async clearLogs() {
    this._entries = [];
    clearBrowserLog();
    this.renderRows();
    try {
      await fetch('/api/logs/clear', { method: 'POST' });
    } catch { /* the lines stay on the backend until the next clear */ }
  }
}

PortalConsole.template = template;
PortalConsole.rootStyles = cssShared + cssLocal;
PortalConsole.reg('portal-console-panel');

export default PortalConsole;
