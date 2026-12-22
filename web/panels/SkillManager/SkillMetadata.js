import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/layout';
import { events } from '../../explorer-context.js';
import { tPortal } from '../../common/localization.js';

const FRONTMATTER_KEYS = [
  'name',
  'description',
  'category',
  'tags',
  'applies_to',
  'token_cost',
  'autoload',
  'resource_group',
];

function parseFrontmatter(content) {
  let match = String(content || '').match(/^---\s*\n([\s\S]*?)\n---\s*\n?/);
  if (!match) return { raw: '', body: content || '' };
  return { raw: match[1], body: content.slice(match[0].length) };
}

function parseYamlScalar(value) {
  let text = String(value ?? '').trim();
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text.startsWith('[') && text.endsWith(']')) {
    return text.slice(1, -1).split(',').map(item => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
  }
  return text.replace(/^['"]|['"]$/g, '');
}

function parseYaml(raw) {
  let meta = {};
  let currentKey = null;
  for (let line of String(raw || '').split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    let listMatch = line.match(/^\s*-\s*(.*)$/);
    if (listMatch && currentKey) {
      if (!Array.isArray(meta[currentKey])) meta[currentKey] = [];
      meta[currentKey].push(parseYamlScalar(listMatch[1]));
      continue;
    }
    let pair = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!pair) continue;
    currentKey = pair[1];
    meta[currentKey] = pair[2] ? parseYamlScalar(pair[2]) : [];
  }
  return meta;
}

function yamlValue(value) {
  if (Array.isArray(value)) return `[${value.map(item => JSON.stringify(String(item))).join(', ')}]`;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value == null) return '';
  let text = String(value);
  return /[:#[\]{},\n]|^\s|\s$/.test(text) ? JSON.stringify(text) : text;
}

function serializeYaml(meta) {
  return Object.entries(meta)
    .filter(([, value]) => Array.isArray(value) ? value.length : value !== undefined && value !== null && String(value) !== '')
    .map(([key, value]) => `${key}: ${yamlValue(value)}`)
    .join('\n');
}

function isMarkdown(path) {
  return /\.(md|markdown)$/i.test(path || '');
}

/** @typedef {HTMLInputElement | HTMLSelectElement} MetaInput */

export class SkillMetadata extends Symbiote {
  init$ = {
    showFields: false,
    emptyMessage: tPortal('skillMeta.selectFile'),
    name: '',
    description: '',
    category: '',
    tags: '',
    applies_to: '',
    token_cost: '',
    resource_group: '',
    autoload: '',
    raw: '',
  };

  _teardown = new AbortController();

  initCallback() {
    this._renderEmpty(tPortal('skillMeta.selectFile'));

    events.addEventListener('agent-portal-file-loaded', /** @param {CustomEvent} event */ (event) => {
      let detail = event.detail;
      // The editor echoes every metadata edit back; the fields already show it, and rebuilding them
      // would drop the focus and the value being typed.
      if (detail?.path === this._current?.path && detail?.content === this._current?.content) return;
      this._current = detail;
      this.renderMetadata();
    }, { signal: this._teardown.signal });
  }

  destroyCallback() {
    this._teardown.abort();
  }

  renderMetadata() {
    let current = this._current;
    if (!current?.path) {
      this._renderEmpty(tPortal('skillMeta.selectFile'));
      return;
    }
    if (!isMarkdown(current.path)) {
      this._renderEmpty(tPortal('skillMeta.markdownOnly'));
      return;
    }
    let fm = parseFrontmatter(current.content);
    let meta = parseYaml(fm.raw);
    this.set$({
      showFields: true,
      emptyMessage: '',
      name: String(meta.name || ''),
      description: String(meta.description || ''),
      category: String(meta.category || ''),
      tags: Array.isArray(meta.tags) ? meta.tags.join(', ') : String(meta.tags || ''),
      applies_to: String(meta.applies_to || ''),
      token_cost: String(meta.token_cost || ''),
      resource_group: String(meta.resource_group || ''),
      autoload: meta.autoload === true ? 'true' : meta.autoload === false ? 'false' : '',
      raw: fm.raw || '',
    });
  }

  onFieldChange() {
    this._applyFields();
  }

  onRawInput() {
    let raw = this._rawInput();
    if (raw) this._applyRaw(raw.value);
  }

  _renderEmpty(message) {
    this.set$({
      showFields: false,
      emptyMessage: message,
    });
  }

  _editor() {
    return /** @type {import('./SkillManager.js').SkillManager | null} */ (document.querySelector('pg-skill-manager'));
  }

  _rawInput() {
    return /** @type {HTMLTextAreaElement | null} */ (this.ref.rawInput || this.querySelector('[data-raw-frontmatter]'));
  }

  _body() {
    return parseFrontmatter(this._current?.content || '').body;
  }

  _applyRaw(raw) {
    let content = raw.trim() ? `---\n${raw.trim()}\n---\n\n${this._body().replace(/^\n+/, '')}` : this._body();
    this._current.content = content;
    this._editor()?.applyContent(content);
  }

  _applyFields() {
    let rawInput = this._rawInput();
    let meta = parseYaml(rawInput?.value || '');
    for (let key of FRONTMATTER_KEYS) {
      let input = /** @type {MetaInput | null} */ (this.querySelector(`[data-meta-key="${key}"]`));
      if (!input) continue;
      if (key === 'tags') meta[key] = input.value.split(',').map(tag => tag.trim()).filter(Boolean);
      else if (key === 'autoload') {
        if (input.value === '') delete meta[key];
        else meta[key] = input.value === 'true';
      } else meta[key] = input.value.trim();
    }
    let raw = serializeYaml(meta);
    this.$.raw = raw;
    if (rawInput) rawInput.value = raw;
    this._applyRaw(raw);
  }
}

// A pane header beside the editor's: the panel chrome says Metadata, the header names what the fields edit.
SkillMetadata.template = html`
  <sn-section-header level="pane" heading="${tPortal('skillMeta.frontmatter')}"></sn-section-header>
  <div class="sm-content" ref="content">
    <sn-empty-state process-inner-html="false" ${{ '@hidden': 'showFields' }}>
      <span ${{ textContent: 'emptyMessage' }}></span>
    </sn-empty-state>
    <div class="sm-fields" ${{ '@hidden': '!showFields' }}>
      <sn-field process-inner-html="false">
        <label>${tPortal('text.name')}</label>
        <input data-meta-key="name" ${{ value: 'name', oninput: 'onFieldChange', onchange: 'onFieldChange' }}>
      </sn-field>
      <sn-field process-inner-html="false">
        <label>${tPortal('skillMeta.description')}</label>
        <input data-meta-key="description" ${{ value: 'description', oninput: 'onFieldChange', onchange: 'onFieldChange' }}>
      </sn-field>
      <sn-field process-inner-html="false">
        <label>${tPortal('skillMeta.category')}</label>
        <input data-meta-key="category" ${{ value: 'category', oninput: 'onFieldChange', onchange: 'onFieldChange' }}>
      </sn-field>
      <sn-field process-inner-html="false">
        <label>${tPortal('skillMeta.tags')}</label>
        <input data-meta-key="tags" ${{ value: 'tags', oninput: 'onFieldChange', onchange: 'onFieldChange' }}>
      </sn-field>
      <sn-field process-inner-html="false">
        <label>${tPortal('skillMeta.appliesTo')}</label>
        <input data-meta-key="applies_to" ${{ value: 'applies_to', oninput: 'onFieldChange', onchange: 'onFieldChange' }}>
      </sn-field>
      <sn-field process-inner-html="false">
        <label>${tPortal('skillMeta.tokenCost')}</label>
        <input data-meta-key="token_cost" ${{ value: 'token_cost', oninput: 'onFieldChange', onchange: 'onFieldChange' }}>
      </sn-field>
      <sn-field process-inner-html="false">
        <label>${tPortal('skillMeta.resourceGroup')}</label>
        <input data-meta-key="resource_group" ${{ value: 'resource_group', oninput: 'onFieldChange', onchange: 'onFieldChange' }}>
      </sn-field>
      <sn-field process-inner-html="false">
        <label>${tPortal('skillMeta.autoload')}</label>
        <select data-meta-key="autoload" ${{ value: 'autoload', oninput: 'onFieldChange', onchange: 'onFieldChange' }}>
          <option value="">${tPortal('skillMeta.unset')}</option>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      </sn-field>
      <sn-field process-inner-html="false">
        <label>${tPortal('skillMeta.raw')}</label>
        <textarea ref="rawInput" data-raw-frontmatter ${{ value: 'raw', oninput: 'onRawInput' }}></textarea>
      </sn-field>
    </div>
  </div>
`;

SkillMetadata.rootStyles = `
pg-skill-metadata {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  background: var(--sn-sys-surface);

  .sm-content {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: var(--sn-step-6);
    box-sizing: border-box;
  }

  .sm-fields[hidden],
  sn-empty-state[hidden] {
    display: none;
  }

  sn-empty-state {
    padding: var(--sn-step-6);
  }

  textarea {
    font-family: var(--sn-font-mono);
  }
}
`;

SkillMetadata.reg('pg-skill-metadata');

export default SkillMetadata;
