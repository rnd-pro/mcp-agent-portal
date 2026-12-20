import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/control';

const HISTORY_ENDPOINT = '/api/settings/config-history';
const PREVIEW_ENDPOINT = '/api/settings/config-history/preview';
const ROLLBACK_ENDPOINT = '/api/settings/config-history/rollback';

/**
 * @param {string} url
 * @param {object} [body]
 * @returns {Promise<any>}
 */
async function request(url, body) {
  let response = await fetch(url, body ? {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  } : undefined);
  let result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(result.error || `HTTP ${response.status}`), {
      code: result.code,
    });
  }
  return result;
}

const SOURCE_TEXT = {
  restore: 'Restore from the settings history',
  'operation-profiles': 'Operation profiles editor',
  capabilities: 'Workflow capabilities card',
  'resource-policy': 'Resource policy editor',
  plugins: 'Plugin settings',
  'mcp-servers': 'MCP server registration',
  projects: 'Project list',
  settings: 'Several settings areas',
  other: 'Other settings',
};

const CONSEQUENCE_TEXT = {
  'removes-mcp-server': subject => `Removes the MCP server ${subject}: agents lose its tools.`,
  'adds-mcp-server': subject => `Adds the MCP server ${subject} back.`,
  'changes-mcp-server': subject => `Changes the MCP server ${subject} (command, arguments or environment).`,
  'replaces-secret': subject => `Replaces the secret value at ${subject} with the value of this version (not shown).`,
  'changes-operation-profiles': () => 'Changes the operation profiles.',
  'changes-capabilities': () => 'Changes the workflow capabilities policy.',
  'changes-resource-policy': () => 'Changes the resource policy.',
  'changes-plugins': subject => `Changes plugin settings (${subject}).`,
  'changes-projects': () => 'Changes the project list.',
  'changes-other': subject => `Changes ${subject}.`,
};

/**
 * @param {number|null} ms
 * @returns {string}
 */
function preciseTime(ms) {
  if (!Number.isFinite(ms)) return 'unknown time';
  let date = new Date(ms);
  return `${date.toLocaleDateString()} ${date.toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
  })}`;
}

/**
 * @param {{kind: string, inferred: boolean} | null} source
 * @returns {string}
 */
function sourceText(source) {
  if (!source) return 'source not recorded';
  let text = SOURCE_TEXT[source.kind] ?? SOURCE_TEXT.other;
  return source.inferred ? `${text} (inferred from the changed settings)` : text;
}

/**
 * A redacted preview value in words.
 * @param {string} value
 * @param {string[]|null} keys
 * @returns {string}
 */
function valueText(value, keys) {
  if (value === '(none)') return 'not set';
  if (value === '(redacted)') return 'hidden value';
  if (value === '(object)') return keys?.length ? `object: ${keys.slice(0, 6).join(', ')}${keys.length > 6 ? ', ...' : ''}` : 'empty object';
  return value;
}

/**
 * @param {{path: string, change: string, secret?: boolean, current: string, restored: string, currentKeys?: string[]|null, restoredKeys?: string[]|null}} change
 * @returns {string}
 */
function changeText(change) {
  let now = valueText(change.current, change.currentKeys ?? null);
  let after = valueText(change.restored, change.restoredKeys ?? null);
  if (change.secret && change.change === 'changed') after = 'a different hidden value';
  return `now ${now}; after restore ${after}`;
}

/**
 * Settings history: the saved versions of agent-portal.json, numbered and timed to the millisecond, with
 * where each came from. Restoring one is two steps: a preview of its consequences and of the changed
 * settings (secret values hidden), then an explicit confirmation bound to that preview; a confirmation after
 * the settings changed again is refused.
 */
export class ConfigHistory extends Symbiote {
  init$ = {
    currentText: '',
    versions: [],
    consequences: [],
    changes: [],
    busy: false,
    previewOpen: false,
    previewTitle: '',
    selectedText: '',
    canConfirm: false,
    statusText: '',
    statusKind: 'muted',
  };

  preview = null;
  listing = null;

  renderCallback() {
    this.load();
  }

  /**
   * @param {string} text
   * @param {string} kind
   */
  setStatus(text, kind) {
    this.set$({
      statusText: text,
      statusKind: kind,
    });
  }

  async load() {
    try {
      this.listing = await request(HISTORY_ENDPOINT);
      let current = this.listing.current;
      this.$.currentText = `Current settings: revision ${String(current?.revision ?? '-').slice(0, 8)}, saved ${preciseTime(current?.savedAt ?? null)} by ${sourceText(current?.source ?? null)}`;
      this.renderVersions(this.preview?.backupId ?? null);
    } catch (error) {
      this.setStatus(`History unavailable: ${error.message}`, 'error');
    }
  }

  /**
   * @param {string|null} selectedId
   */
  renderVersions(selectedId) {
    this.$.versions = (this.listing?.versions ?? []).map(version => ({
      title: `Version ${version.number} · ${preciseTime(version.createdAt)} · revision ${String(version.revision ?? '-').slice(0, 8)}`,
      meta: `Saved by ${sourceText(version.source)}${version.changedCount === null ? '' : `, ${version.changedCount} setting(s) changed`}. Replaced ${preciseTime(version.replacedAt)} by ${sourceText(version.replacedBySource)}.`,
      selected: version.id === selectedId,
      onPreview: () => this.onPreview(version.id),
    }));
  }

  async onPreview(backupId) {
    if (this.$.busy) return;
    this.$.busy = true;
    try {
      let preview = await request(PREVIEW_ENDPOINT, {
        backupId,
      });
      this.preview = preview;
      let selected = preview.selected;
      this.set$({
        previewOpen: true,
        previewTitle: preview.valid ? `Restoring changes ${preview.changes.length} setting(s):` : `This version is not valid: ${preview.errors.join('; ')}`,
        selectedText: selected ? `Selected: version ${selected.number}, revision ${String(selected.revision ?? '-').slice(0, 8)}, saved ${preciseTime(selected.createdAt)}. The current settings are kept as a new version first.` : '',
        canConfirm: preview.valid && preview.changes.length > 0,
        consequences: (preview.consequences ?? []).map(item => ({
          text: (CONSEQUENCE_TEXT[item.kind] ?? CONSEQUENCE_TEXT['changes-other'])(item.subject),
        })),
        changes: preview.changes.map(change => ({
          path: change.path,
          detail: changeText(change),
        })),
      });
      this.renderVersions(backupId);
      this.setStatus('', 'muted');
    } catch (error) {
      this.setStatus(`Preview failed: ${error.message}`, 'error');
    } finally {
      this.$.busy = false;
    }
  }

  onCancel() {
    this.preview = null;
    this.set$({
      previewOpen: false,
      consequences: [],
      changes: [],
    });
    this.renderVersions(null);
  }

  async onConfirm() {
    if (this.$.busy || !this.preview) return;
    this.$.busy = true;
    try {
      await request(ROLLBACK_ENDPOINT, {
        backupId: this.preview.backupId,
        confirmToken: this.preview.confirmToken,
      });
      this.onCancel();
      this.setStatus('Restored. The replaced settings were saved as a new version.', 'success');
      await this.load();
    } catch (error) {
      let text = error.code === 'conflict' ? 'Not restored: the settings changed since the preview. Preview again to see the current consequences.' : `Not restored: ${error.message}`;
      this.setStatus(text, 'error');
    } finally {
      this.$.busy = false;
    }
  }
}

ConfigHistory.template = html`
  <div class="ch-current" ${{ textContent: 'currentText' }}></div>
  <div class="ch-list" itemize="versions">
    <template>
      <div class="ch-version" ${{ '@data-selected': 'selected' }}>
        <div class="ch-version-text">
          <span>{{title}}</span>
          <span class="ch-meta">{{meta}}</span>
        </div>
        <sn-button ${{ onclick: 'onPreview' }}>Preview</sn-button>
      </div>
    </template>
  </div>
  <div class="ch-preview" ${{ '@hidden': '!previewOpen' }}>
    <div class="ch-meta" ${{ textContent: 'selectedText' }}></div>
    <ul class="ch-consequences" itemize="consequences">
      <template>
        <li>{{text}}</li>
      </template>
    </ul>
    <div class="ch-title" ${{ textContent: 'previewTitle' }}></div>
    <div class="ch-changes" itemize="changes">
      <template>
        <div class="ch-change"><code>{{path}}</code> <span>{{detail}}</span></div>
      </template>
    </div>
    <div class="ch-actions">
      <sn-button ${{ onclick: 'onCancel' }}>Cancel</sn-button>
      <sn-button variant="danger" ${{ onclick: 'onConfirm', '@disabled': '!canConfirm' }}>Restore this version</sn-button>
    </div>
  </div>
  <div class="ch-status" ${{ '@data-status': 'statusKind', textContent: 'statusText' }}></div>
`;

ConfigHistory.rootStyles = `
pm-config-history {
  display: flex;
  flex-direction: column;
  gap: 8px;

  .ch-list,
  .ch-changes {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .ch-version,
  .ch-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .ch-version {
    padding: 4px 6px;
    border-radius: 6px;
  }

  .ch-version[data-selected] {
    outline: 1px solid var(--sn-sys-accent);
  }

  .ch-version-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .ch-meta,
  .ch-change {
    font-size: 11px;
    color: var(--sn-sys-on-surface-dim);
  }

  .ch-consequences {
    margin: 0;
    padding-left: 18px;
  }

  .ch-preview[hidden] {
    display: none;
  }

  [data-status="error"] {
    color: var(--sn-sys-danger);
  }

  [data-status="success"] {
    color: var(--sn-sys-success);
  }
}
`;

ConfigHistory.reg('pm-config-history');

export default ConfigHistory;
