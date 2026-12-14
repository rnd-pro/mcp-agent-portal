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

/**
 * Settings history: the saved versions of agent-portal.json. Restoring one is two steps: a preview of the
 * changed settings (secret values hidden), then an explicit confirmation bound to that preview.
 */
export class ConfigHistory extends Symbiote {
  init$ = {
    backups: [],
    changes: [],
    busy: false,
    previewOpen: false,
    previewTitle: '',
    canConfirm: false,
    statusText: '',
    statusKind: 'muted',
  };

  preview = null;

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
      let { backups } = await request(HISTORY_ENDPOINT);
      this.$.backups = backups.map(backup => ({
        id: backup.id,
        label: new Date(backup.createdAt).toLocaleString(),
        onPreview: () => this.onPreview(backup.id),
      }));
      if (!backups.length) this.setStatus('No saved versions yet. A version is kept before each settings change.', 'muted');
    } catch (error) {
      this.setStatus(`History unavailable: ${error.message}`, 'error');
    }
  }

  /**
   * @param {string} backupId
   */
  async onPreview(backupId) {
    if (this.$.busy) return;
    this.$.busy = true;
    try {
      let preview = await request(PREVIEW_ENDPOINT, {
        backupId,
      });
      this.preview = preview;
      this.set$({
        previewOpen: true,
        previewTitle: preview.valid ? `${preview.changes.length} setting(s) change` : `This version is not valid: ${preview.errors.join('; ')}`,
        canConfirm: preview.valid && preview.changes.length > 0,
        changes: preview.changes.map(change => ({
          path: change.path,
          detail: `${change.current} -> ${change.restored}`,
        })),
      });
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
      changes: [],
    });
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
      let text = error.code === 'conflict' ? 'The settings changed since the preview. Preview again.' : `Not restored: ${error.message}`;
      this.setStatus(text, 'error');
    } finally {
      this.$.busy = false;
    }
  }
}

ConfigHistory.template = html`
  <div class="ch-list" itemize="backups">
    <template>
      <div class="ch-version">
        <span>{{label}}</span>
        <sn-button ${{ onclick: 'onPreview' }}>Preview</sn-button>
      </div>
    </template>
  </div>
  <div class="ch-preview" ${{ '@hidden': '!previewOpen' }}>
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

  .ch-change {
    font-size: 11px;
    color: var(--sn-sys-on-surface-dim);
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
