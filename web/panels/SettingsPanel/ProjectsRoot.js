import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/control';
import { tPortal } from '../../common/localization.js';

const SETTINGS_ENDPOINT = '/api/settings';
const CHOOSE_FOLDER_ENDPOINT = '/api/projects/choose-folder';

/**
 * Global projects root: the folder that holds the owner's projects. The tab bar folder picker opens there.
 * The folder is chosen with the system dialog when the portal runs on this Mac, or typed as a path.
 */
export class ProjectsRoot extends Symbiote {
  init$ = {
    busy: false,
    statusText: '',
    statusKind: 'muted',
  };

  renderCallback() {
    this.load();
  }

  async load() {
    try {
      let response = await fetch(SETTINGS_ENDPOINT);
      let settings = await response.json();
      this.ref.rootInput.value = settings.projectsRoot || '';
    } catch (error) {
      this.setStatus(tPortal('settingsPanel.settingsUnavailable', { message: error.message }), 'error');
    }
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

  onRootKey(event) {
    if (event.key === 'Enter') this.onSave();
  }

  async onChoose() {
    if (this.$.busy) return;
    this.$.busy = true;
    this.setStatus(tPortal('settingsPanel.waitingForDialog'), 'muted');
    try {
      let response = await fetch(CHOOSE_FOLDER_ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          startDir: this.ref.rootInput.value.trim(),
        }),
      });
      let result = await response.json().catch(() => ({}));
      if (!response.ok) {
        let reason = result.error === 'unsupported' ? tPortal('settingsPanel.dialogUnsupported') : result.error || `HTTP ${response.status}`;
        this.setStatus(reason, 'error');
        return;
      }
      if (!result.path) {
        this.setStatus('', 'muted');
        return;
      }
      this.ref.rootInput.value = result.path;
    } catch (error) {
      this.setStatus(tPortal('settingsPanel.dialogFailed', { message: error.message }), 'error');
      return;
    } finally {
      this.$.busy = false;
    }
    await this.onSave();
  }

  async onSave() {
    if (this.$.busy) return;
    this.$.busy = true;
    try {
      let response = await fetch(SETTINGS_ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          projectsRoot: this.ref.rootInput.value,
        }),
      });
      let result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
      this.setStatus(tPortal(this.ref.rootInput.value.trim() ? 'settingsPanel.saved' : 'settingsPanel.cleared'), 'success');
    } catch (error) {
      this.setStatus(tPortal('settingsPanel.notSaved', { message: error.message }), 'error');
    } finally {
      this.$.busy = false;
    }
  }
}

ProjectsRoot.template = html`
  <div class="pr-form">
    <sn-field process-inner-html="false" variant="compact">
      <span slot="label">${tPortal('settingsPanel.projectsRoot')}</span>
      <input type="text" spellcheck="false" placeholder="/path/to/projects" ${{ ref: 'rootInput', onkeydown: 'onRootKey' }}>
    </sn-field>
    <sn-button ${{ onclick: 'onChoose', '@disabled': 'busy' }}>${tPortal('settingsPanel.choose')}</sn-button>
    <sn-button variant="primary" ${{ onclick: 'onSave', '@disabled': 'busy' }}>Save</sn-button>
  </div>
  <div class="pr-note">${tPortal('settingsPanel.projectsRootNote')}</div>
  <div class="pr-status" ${{ '@data-status': 'statusKind', textContent: 'statusText' }}></div>
`;

ProjectsRoot.rootStyles = `
pm-projects-root {
  display: flex;
  flex-direction: column;
  gap: 8px;

  .pr-form {
    display: flex;
    align-items: flex-end;
    gap: 8px;

    sn-field {
      flex: 1;
    }
  }

  .pr-note {
    font-size: 11px;
    line-height: 1.4;
    color: var(--sn-sys-on-surface-dim);
  }

  [data-status="error"] {
    color: var(--sn-sys-danger);
  }

  [data-status="success"] {
    color: var(--sn-sys-success);
  }
}
`;

ProjectsRoot.reg('pm-projects-root');

export default ProjectsRoot;
