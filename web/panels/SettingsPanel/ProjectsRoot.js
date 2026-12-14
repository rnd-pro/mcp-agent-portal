import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/control';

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
      this.setStatus(`Settings unavailable: ${error.message}`, 'error');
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
    this.setStatus('Waiting for the folder dialog...', 'muted');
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
        let reason = result.error === 'unsupported' ? 'The system folder dialog is not available here. Type the path instead.' : result.error || `HTTP ${response.status}`;
        this.setStatus(reason, 'error');
        return;
      }
      if (!result.path) {
        this.setStatus('', 'muted');
        return;
      }
      this.ref.rootInput.value = result.path;
    } catch (error) {
      this.setStatus(`Folder dialog failed: ${error.message}`, 'error');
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
      this.setStatus(this.ref.rootInput.value.trim() ? 'Saved.' : 'Cleared. The folder picker opens at the home folder.', 'success');
    } catch (error) {
      this.setStatus(`Not saved: ${error.message}`, 'error');
    } finally {
      this.$.busy = false;
    }
  }
}

ProjectsRoot.template = html`
  <div class="pr-form">
    <sn-field process-inner-html="false" variant="compact">
      <span slot="label">Projects Root</span>
      <input type="text" spellcheck="false" placeholder="/path/to/projects" ${{ ref: 'rootInput', onkeydown: 'onRootKey' }}>
    </sn-field>
    <sn-button ${{ onclick: 'onChoose', '@disabled': 'busy' }}>Choose...</sn-button>
    <sn-button variant="primary" ${{ onclick: 'onSave', '@disabled': 'busy' }}>Save</sn-button>
  </div>
  <div class="pr-note">The folder that holds your projects. The + button in the tab bar opens the folder picker here, and the chosen folder opens as a project tab. Agents can work in any project under this folder.</div>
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
