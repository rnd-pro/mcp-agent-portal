/**
 * Global Console / Logs panel for Agent Portal, modeled after cv's ShowConsolePanel.
 * Opens along the bottom edge from any panel menu and streams backend + browser logs.
 *
 * @module panels/PortalConsole
 */

const LEVELS = ['debug', 'info', 'warn', 'error'];
const ROW_LIMIT = 500;
const POLL_MS = 1500;

const STYLE = /* css */ `
portal-console-panel { display: block; block-size: 100%; min-block-size: 0; }
portal-console-panel .pc-root {
  display: grid; grid-template-rows: auto 1fr; block-size: 100%; min-block-size: 0;
  background: var(--sn-sys-surface-lowest, #0b0b0a);
  color: var(--sn-sys-on-surface, #e8e6e1);
  font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace;
}
portal-console-panel .pc-bar {
  display: flex; flex-wrap: wrap; gap: 6px; align-items: center; padding: 6px 8px;
  border-block-end: 1px solid var(--sn-sys-outline-variant, #2c2b28);
  background: var(--sn-sys-surface-low, #141412);
}
portal-console-panel .pc-bar select,
portal-console-panel .pc-bar input,
portal-console-panel .pc-bar button {
  font: inherit; color: inherit;
  background: var(--sn-sys-surface, #1d1c1a);
  border: 1px solid var(--sn-sys-outline-variant, #3a3935);
  border-radius: 4px; padding: 2px 6px;
}
portal-console-panel .pc-bar input { min-inline-size: 110px; flex: 1 1 110px; }
portal-console-panel .pc-bar button { cursor: pointer; }
portal-console-panel .pc-bar button:hover { border-color: var(--sn-sys-primary, #ff5a2e); }
portal-console-panel .pc-issues { margin-inline-start: auto; color: var(--sn-sys-success, #8fd18f); }
portal-console-panel .pc-issues[data-state="issues"] { color: var(--sn-sys-danger, #ff7b6b); font-weight: 600; }
portal-console-panel .pc-count { color: var(--sn-sys-on-surface-variant, #8d8a82); }
portal-console-panel .pc-rows { overflow: auto; padding: 4px 8px 12px; min-block-size: 0; }
portal-console-panel .pc-row { white-space: pre-wrap; word-break: break-word; padding: 1px 0; }
portal-console-panel .pc-t { color: var(--sn-sys-on-surface-variant, #77746c); }
portal-console-panel .pc-src { color: var(--sn-sys-primary, #8fb7ff); }
portal-console-panel .pc-row[data-level="debug"] { color: #8d8a82; }
portal-console-panel .pc-row[data-level="warn"] { color: #ffcf6b; }
portal-console-panel .pc-row[data-level="error"] { color: #ff7b6b; }
`;

function ensureStyle(doc) {
  if (doc.getElementById('portal-console-style')) return;
  let style = doc.createElement('style');
  style.id = 'portal-console-style';
  style.textContent = STYLE;
  doc.head.append(style);
}

const browserBuffer = [];
let browserSeq = 0;
let browserHooked = false;

function hookBrowserConsole() {
  if (browserHooked || typeof window === 'undefined') return;
  browserHooked = true;
  for (let [method, level] of [['warn', 'warn'], ['error', 'error']]) {
    let orig = console[method];
    if (typeof orig !== 'function') continue;
    console[method] = (...args) => {
      try {
        let text = args.map(a => (typeof a === 'string' ? a : (a?.message || String(a)))).join(' ').trim();
        if (text) {
          browserBuffer.push({ seq: --browserSeq, t: new Date().toISOString(), level, source: 'browser', text });
          if (browserBuffer.length > 200) browserBuffer.splice(0, browserBuffer.length - 200);
        }
      } catch {}
      return orig.apply(console, args);
    };
  }
}

export class PortalConsolePanel extends HTMLElement {
  #entries = [];
  #lastSeq = 0;
  #sources = new Set();
  #follow = true;
  #timer = null;

  connectedCallback() {
    if (this._ready) return;
    this._ready = true;
    hookBrowserConsole();
    ensureStyle(this.ownerDocument);
    this.innerHTML = /* html */ `
      <div class="pc-root">
        <div class="pc-bar">
          <select data-pc="level" aria-label="Level">
            ${LEVELS.map(level => `<option value="${level}">${level}</option>`).join('')}
          </select>
          <select data-pc="source" aria-label="Source"><option value="">all sources</option></select>
          <input data-pc="text" type="search" placeholder="filter: text, source" aria-label="Filter">
          <button type="button" data-pc="copy">Copy report</button>
          <button type="button" data-pc="clear">Clear</button>
          <span class="pc-issues" data-pc="issues"></span>
          <span class="pc-count" data-pc="count"></span>
        </div>
        <div class="pc-rows" data-pc="rows" role="log" aria-live="off"></div>
      </div>`;
    let q = name => this.querySelector(`[data-pc="${name}"]`);
    this.$level = q('level');
    this.$source = q('source');
    this.$text = q('text');
    this.$rows = q('rows');
    this.$count = q('count');
    this.$issues = q('issues');
    this.$level.value = 'info';

    for (let control of [this.$level, this.$source, this.$text]) {
      control.addEventListener('input', () => this.#render());
    }
    q('clear').addEventListener('click', async () => {
      this.#entries = [];
      browserBuffer.length = 0;
      this.#render();
      try { await fetch('/api/logs/clear', { method: 'POST' }); } catch {}
    });
    q('copy').addEventListener('click', async (event) => {
      let button = event.currentTarget;
      let text = this.#filtered().slice(-ROW_LIMIT)
        .map(e => `${e.t.slice(11, 23)} [${e.level.toUpperCase()}] [${e.source}] ${e.text}`)
        .join('\n');
      try {
        await navigator.clipboard.writeText(text);
        button.textContent = 'Copied';
      } catch {
        button.textContent = 'Copy failed';
      }
      setTimeout(() => { button.textContent = 'Copy report'; }, 1400);
    });
    this.$rows.addEventListener('scroll', () => {
      let rows = this.$rows;
      this.#follow = rows.scrollHeight - rows.scrollTop - rows.clientHeight < 24;
    });

    this.#poll();
    this.#timer = setInterval(() => this.#poll(), POLL_MS);
  }

  disconnectedCallback() {
    clearInterval(this.#timer);
    this.#timer = null;
    this._ready = false;
  }

  async #poll() {
    try {
      let resp = await fetch(`/api/logs?since=${this.#lastSeq}`, { cache: 'no-store' });
      if (resp.ok) {
        let data = await resp.json();
        if (typeof data.seq === 'number') this.#lastSeq = data.seq;
        if (Array.isArray(data.entries) && data.entries.length) {
          this.#entries.push(...data.entries);
          if (this.#entries.length > ROW_LIMIT) {
            this.#entries.splice(0, this.#entries.length - ROW_LIMIT);
          }
        }
      }
    } catch {}
    this.#render();
  }

  #allEntries() {
    return [...this.#entries, ...browserBuffer].sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  }

  #filtered() {
    let minLevel = LEVELS.indexOf(this.$level.value);
    let src = this.$source.value;
    let query = this.$text.value.trim().toLowerCase();
    return this.#allEntries().filter((e) => {
      if (LEVELS.indexOf(e.level) < minLevel) return false;
      if (src && e.source !== src) return false;
      if (query && !(`${e.source} ${e.text}`).toLowerCase().includes(query)) return false;
      return true;
    });
  }

  #render() {
    let all = this.#allEntries();
    let changedSources = false;
    for (let e of all) {
      if (e.source && !this.#sources.has(e.source)) {
        this.#sources.add(e.source);
        changedSources = true;
      }
    }
    if (changedSources) {
      let current = this.$source.value;
      let sorted = [...this.#sources].sort();
      this.$source.innerHTML = `<option value="">all sources</option>${sorted.map(s => `<option value="${s}">${s}</option>`).join('')}`;
      this.$source.value = current;
    }

    let list = this.#filtered().slice(-ROW_LIMIT);
    let issues = all.filter(e => e.level === 'error' || e.level === 'warn').length;
    this.$issues.dataset.state = issues ? 'issues' : 'ok';
    this.$issues.textContent = issues ? `${issues} warn/err` : '0 issues';
    this.$count.textContent = `${list.length}/${all.length}`;

    let frag = document.createDocumentFragment();
    for (let e of list) {
      let row = document.createElement('div');
      row.className = 'pc-row';
      row.dataset.level = e.level;
      let t = document.createElement('span');
      t.className = 'pc-t';
      t.textContent = `${e.t.slice(11, 23)} `;
      let s = document.createElement('span');
      s.className = 'pc-src';
      s.textContent = `[${e.source}] `;
      row.append(t, s, document.createTextNode(e.text));
      frag.append(row);
    }
    this.$rows.replaceChildren(frag);
    if (this.#follow) this.$rows.scrollTop = this.$rows.scrollHeight;
  }
}

if (!customElements.get('portal-console-panel')) {
  customElements.define('portal-console-panel', PortalConsolePanel);
}

export default PortalConsolePanel;
