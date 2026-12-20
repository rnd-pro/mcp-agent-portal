import { Symbiote } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/layout';
import { events } from '../../explorer-context.js';
import { tPortal } from '../../common/localization.js';

const FRONTMATTER_KEYS = ['name', 'description', 'category', 'tags', 'applies_to', 'token_cost', 'autoload', 'resource_group'];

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

function makeEmptyState(message) {
  let node = document.createElement('sn-empty-state');
  node.textContent = message;
  return node;
}

function makeField(key, label, value) {
  let field = document.createElement('sn-field');
  let labelEl = document.createElement('label');
  labelEl.textContent = label;
  let input = document.createElement('input');
  input.dataset.metaKey = key;
  input.value = value == null ? '' : String(value);
  field.replaceChildren(labelEl, input);
  return field;
}

function makeAutoloadField(value) {
  let field = document.createElement('sn-field');
  let label = document.createElement('label');
  label.textContent = tPortal('skillMeta.autoload');

  let select = document.createElement('select');
  select.dataset.metaKey = 'autoload';
  // true and false are the YAML values written to the frontmatter.
  for (let [optionValue, text] of [['', tPortal('skillMeta.unset')], ['true', 'true'], ['false', 'false']]) {
    let option = document.createElement('option');
    option.value = optionValue;
    option.textContent = text;
    select.append(option);
  }
  select.value = value === true ? 'true' : value === false ? 'false' : '';

  field.replaceChildren(label, select);
  return field;
}

function makeRawField(rawValue) {
  let field = document.createElement('sn-field');
  let label = document.createElement('label');
  label.textContent = tPortal('skillMeta.raw');
  let textarea = document.createElement('textarea');
  textarea.dataset.rawFrontmatter = '';
  textarea.value = rawValue || '';
  field.replaceChildren(label, textarea);
  return field;
}

/** @typedef {HTMLInputElement | HTMLSelectElement} MetaInput */

export class SkillMetadata extends Symbiote {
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
    let fields = document.createElement('div');
    fields.className = 'sm-fields';
    fields.replaceChildren(
      makeField('name', tPortal('text.name'), meta.name || ''),
      makeField('description', tPortal('skillMeta.description'), meta.description || ''),
      makeField('category', tPortal('skillMeta.category'), meta.category || ''),
      makeField('tags', tPortal('skillMeta.tags'), Array.isArray(meta.tags) ? meta.tags.join(', ') : (meta.tags || '')),
      makeField('applies_to', tPortal('skillMeta.appliesTo'), meta.applies_to || ''),
      makeField('token_cost', tPortal('skillMeta.tokenCost'), meta.token_cost || ''),
      makeField('resource_group', tPortal('skillMeta.resourceGroup'), meta.resource_group || ''),
      makeAutoloadField(meta.autoload),
      makeRawField(fm.raw),
    );
    this.ref.content.replaceChildren(fields);
    requestAnimationFrame(() => this._bindInputs());
  }

  _renderEmpty(message) {
    this.ref.content.replaceChildren(makeEmptyState(message));
  }

  _bindInputs() {
    let inputs = /** @type {NodeListOf<MetaInput>} */ (this.querySelectorAll('[data-meta-key]'));
    inputs.forEach(input => {
      input.oninput = () => this._applyFields();
      input.onchange = () => this._applyFields();
    });
    let raw = this._rawInput();
    if (raw) raw.oninput = () => this._applyRaw(raw.value);
  }

  _editor() {
    return /** @type {import('./SkillManager.js').SkillManager | null} */ (document.querySelector('pg-skill-manager'));
  }

  _rawInput() {
    return /** @type {HTMLTextAreaElement | null} */ (this.querySelector('[data-raw-frontmatter]'));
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
    if (rawInput) rawInput.value = raw;
    this._applyRaw(raw);
  }
}

// A pane header beside the editor's: the panel chrome says Metadata, the header names what the fields edit.
SkillMetadata.template = `
  <sn-section-header level="pane" heading="${tPortal('skillMeta.frontmatter')}"></sn-section-header>
  <div class="sm-content" ref="content"></div>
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
