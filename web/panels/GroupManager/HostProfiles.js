import { Symbiote, html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import { getJson, postJson } from '../../common/http.js';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/surface';

const ENDPOINT = '/api/settings/host-resources';
const NUMBER_FIELDS = ['cpu', 'ramMb', 'gpu', 'diskMb'];
const SANDBOX_FIELDS = {
  network: value => value,
  mcp: value => value,
  secrets: value => value,
  readPaths: value => textList(value),
  writePaths: value => textList(value),
  lifetimeMs: value => (value.trim() === '' ? null : Math.round(Number(value) * 60_000)),
};

function textList(text) {
  return [...new Set(String(text).split(',').map(key => key.trim()).filter(Boolean))];
}

function exclusiveList(text) {
  return textList(text).sort();
}

// The operation profiles of the host admission authority (`agentPortal.hostResources.profiles`): the default
// resource vector and isolation mode (Standard, Isolated, Sandbox) of each kind of operation that
// `agent-pool op run` leases; a test profile runs at least Isolated. A saved profile replaces the
// built-in one of the same name; Reset returns it to the built-in values. Saved separately from the model policy.
// A Sandbox profile also shows its Sandbox policy: network, read paths, write folders, MCP, secrets, lifetime and
// cleanup (Agent Pool src/isolation/sandbox/sandbox-policy.js), and the note says whether this host's backend works.
export class HostProfiles extends Symbiote {
  init$ = {
    title: tPortal('host.profiles.title'),
    note: tPortal('host.profiles.note'),
    reloadText: tPortal('host.profiles.reload'),
    saveText: tPortal('host.profiles.save'),
    headName: tPortal('host.field.profile'),
    headCpu: tPortal('host.profiles.cpu'),
    headRam: tPortal('host.profiles.ramMb'),
    headGpu: tPortal('host.profiles.gpu'),
    headDisk: tPortal('host.profiles.diskMb'),
    headExclusive: tPortal('host.profiles.exclusive'),
    headLight: tPortal('host.profiles.light'),
    headIsolation: tPortal('host.profiles.isolation'),
    headTest: tPortal('host.profiles.test'),
    headSource: tPortal('host.profiles.source'),
    isolationNote: tPortal('host.profiles.isolationNote'),
    standardText: tPortal('host.isolation.standard'),
    isolatedText: tPortal('host.isolation.isolated'),
    sandboxText: tPortal('host.isolation.sandbox'),
    sandboxStatus: '',
    sandboxTitle: tPortal('host.profiles.sandboxTitle'),
    networkLabel: tPortal('host.profiles.network'),
    readPathsLabel: tPortal('host.profiles.readPaths'),
    readPathsHint: tPortal('host.profiles.readPathsHint'),
    writePathsLabel: tPortal('host.profiles.writePaths'),
    writePathsHint: tPortal('host.profiles.writePathsHint'),
    mcpLabel: tPortal('host.profiles.mcp'),
    secretsLabel: tPortal('host.profiles.secrets'),
    lifetimeLabel: tPortal('host.profiles.lifetime'),
    cleanupLabel: tPortal('host.profiles.cleanup'),
    networkOfflineText: tPortal('host.profiles.networkOffline'),
    networkLocalText: tPortal('host.profiles.networkLocal'),
    mcpNoneText: tPortal('host.profiles.mcpNone'),
    mcpRunLocalText: tPortal('host.profiles.mcpRunLocal'),
    secretsNoneText: tPortal('host.profiles.secretsNone'),
    secretsExplicitText: tPortal('host.profiles.secretsExplicit'),
    cleanupText: tPortal('host.profiles.cleanupLastConsumer'),
    statusText: '',
    statusKind: 'muted',
    dirty: false,
    saving: false,
    profileRows: [],
    onProfileField: event => this.editField(event.target),
    onProfileReset: event => this.resetProfile(event.currentTarget.dataset.name),
  };

  _revision = null;
  _builtIn = {};
  _effective = {};
  _draft = {};

  renderCallback() {
    this.load();
  }

  async load() {
    try {
      let data = await getJson(ENDPOINT);
      this._revision = data.revision;
      this._builtIn = data.builtIn;
      this._effective = data.effective;
      this._draft = structuredClone(data.saved);
      this.$.sandboxStatus = this.sandboxStatusText(data.sandbox);
      this.$.dirty = false;
      this.renderRows();
      this.setStatus('', 'muted');
    } catch (error) {
      this.setStatus(tPortal('host.profiles.loadFailed', { error: error.message }), 'error');
    }
  }

  sandboxStatusText(probe) {
    if (!probe) return '';
    let status = probe.ok
      ? `${probe.backend}, ${tPortal('host.sandboxAvailable')}`
      : `${tPortal('host.sandboxUnavailable')} (${probe.reason})`;
    return tPortal('host.profiles.sandboxStatus', { status });
  }

  profileOf(name) {
    return {
      ...this._builtIn[name],
      sandbox: this._effective[name]?.sandbox,
      ...this._draft[name],
    };
  }

  renderRows() {
    let names = [...new Set([...Object.keys(this._builtIn), ...Object.keys(this._draft)])];
    this.$.profileRows = names.map((name) => {
      let profile = this.profileOf(name);
      let saved = Boolean(this._draft[name]);
      let source = tPortal(saved ? 'host.profiles.saved' : 'host.profiles.builtIn');
      let raisedByTest = profile.test === true && (profile.isolation ?? 'standard') === 'standard';
      return {
        name,
        cpu: String(profile.cpu ?? ''),
        ramMb: String(profile.ramMb ?? ''),
        gpu: String(profile.gpu ?? ''),
        diskMb: String(profile.diskMb ?? ''),
        exclusive: (profile.exclusive ?? []).join(', '),
        light: profile.light === true,
        isolation: profile.isolation ?? 'standard',
        test: profile.test === true,
        sandboxHidden: profile.isolation !== 'sandbox',
        network: profile.sandbox?.network ?? 'offline',
        readPaths: (profile.sandbox?.readPaths ?? []).join(', '),
        writePaths: (profile.sandbox?.writePaths ?? []).join(', '),
        mcp: profile.sandbox?.mcp ?? 'none',
        secrets: profile.sandbox?.secrets ?? 'none',
        lifetime: profile.sandbox?.lifetimeMs ? String(profile.sandbox.lifetimeMs / 60_000) : '',
        source: raisedByTest ? `${source}, ${tPortal('host.profiles.testMinimum')}` : source,
        notSaved: !saved,
        resetText: tPortal('host.profiles.reset'),
      };
    });
  }

  editField(input) {
    let { name, field } = input.dataset;
    let profile = this.profileOf(name);
    if (NUMBER_FIELDS.includes(field)) profile[field] = input.value.trim() === '' ? this._builtIn[name]?.[field] ?? 0 : Number(input.value);
    else if (field === 'exclusive') profile.exclusive = exclusiveList(input.value);
    else if (field === 'light') profile.light = input.checked;
    else if (field === 'isolation') profile.isolation = input.value;
    else if (field === 'test') profile.test = input.checked;
    else if (field in SANDBOX_FIELDS) {
      profile.sandbox = {
        ...profile.sandbox,
        [field]: SANDBOX_FIELDS[field](input.value),
      };
    }
    this._draft[name] = profile;
    this.markDirty();
  }

  resetProfile(name) {
    delete this._draft[name];
    this.markDirty();
  }

  markDirty() {
    this.$.dirty = true;
    this.renderRows();
    this.setStatus(tPortal('host.profiles.unsaved'), 'muted');
  }

  async onSave() {
    if (!this.$.dirty || this.$.saving) return;
    this.$.saving = true;
    try {
      let saved = await postJson(ENDPOINT, {
        profiles: this._draft,
        baseRevision: this._revision,
      });
      this._revision = saved.revision;
      this.$.dirty = false;
      this.setStatus(tPortal('host.profiles.savedStatus'), 'success');
    } catch (error) {
      this.setStatus(tPortal(error.status === 409 ? 'host.profiles.conflict' : 'host.profiles.saveFailed', { error: error.message }), 'error');
    } finally {
      this.$.saving = false;
    }
  }

  onReload() {
    this.load();
  }

  setStatus(text, kind) {
    this.set$({
      statusText: text,
      statusKind: kind,
    });
  }
}

HostProfiles.template = html`
  <sn-card process-inner-html="false">
    <span slot="title" ${{ textContent: 'title' }}></span>
    <div class="hp-toolbar">
      <span class="rp-status" role="status" ${{ '@data-status': 'statusKind', textContent: 'statusText' }}></span>
      <sn-button process-inner-html="false" ${{ onclick: 'onReload' }}><span class="material-symbols-outlined">refresh</span><span ${{ textContent: 'reloadText' }}></span></sn-button>
      <sn-button variant="primary" process-inner-html="false" ${{ onclick: 'onSave', '@disabled': '!dirty', '@loading': 'saving' }}><span class="material-symbols-outlined">save</span><span ${{ textContent: 'saveText' }}></span></sn-button>
    </div>
    <div class="rp-head hp-row">
      <span ${{ textContent: 'headName' }}></span>
      <span ${{ textContent: 'headCpu' }}></span>
      <span ${{ textContent: 'headRam' }}></span>
      <span ${{ textContent: 'headGpu' }}></span>
      <span ${{ textContent: 'headDisk' }}></span>
      <span ${{ textContent: 'headExclusive' }}></span>
      <span ${{ textContent: 'headLight' }}></span>
      <span ${{ textContent: 'headIsolation' }}></span>
      <span ${{ textContent: 'headTest' }}></span>
      <span ${{ textContent: 'headSource' }}></span>
    </div>
    <div class="rp-rows" ${{ itemize: 'profileRows' }}>
      <template>
        <div class="hp-item">
          <div class="hp-row">
            <span class="pr-label">{{name}}</span>
            <input type="number" min="0" step="1" data-field="cpu" ${{ value: 'cpu', '@data-name': 'name', onchange: '^onProfileField' }}>
            <input type="number" min="0" step="256" data-field="ramMb" ${{ value: 'ramMb', '@data-name': 'name', onchange: '^onProfileField' }}>
            <input type="number" min="0" max="1" step="1" data-field="gpu" ${{ value: 'gpu', '@data-name': 'name', onchange: '^onProfileField' }}>
            <input type="number" min="0" step="256" data-field="diskMb" ${{ value: 'diskMb', '@data-name': 'name', onchange: '^onProfileField' }}>
            <input type="text" spellcheck="false" data-field="exclusive" ${{ value: 'exclusive', '@data-name': 'name', onchange: '^onProfileField' }}>
            <input type="checkbox" data-field="light" ${{ checked: 'light', '@data-name': 'name', onchange: '^onProfileField' }}>
            <select data-field="isolation" ${{ value: 'isolation', '@data-name': 'name', onchange: '^onProfileField' }}>
              <option value="standard" ${{ textContent: '^standardText' }}></option>
              <option value="isolated" ${{ textContent: '^isolatedText' }}></option>
              <option value="sandbox" ${{ textContent: '^sandboxText' }}></option>
            </select>
            <input type="checkbox" data-field="test" ${{ checked: 'test', '@data-name': 'name', onchange: '^onProfileField' }}>
            <span class="hp-source">
              <span ${{ textContent: 'source' }}></span>
              <sn-button variant="text" process-inner-html="false" ${{ '@data-name': 'name', '@disabled': 'notSaved', onclick: '^onProfileReset' }}><span ${{ textContent: 'resetText' }}></span></sn-button>
            </span>
          </div>
          <div class="hp-sandbox" ${{ '@hidden': 'sandboxHidden' }}>
            <span class="hp-sandbox-title" ${{ textContent: '^sandboxTitle' }}></span>
            <label><span ${{ textContent: '^networkLabel' }}></span>
              <select data-field="network" ${{ value: 'network', '@data-name': 'name', onchange: '^onProfileField' }}>
                <option value="offline" ${{ textContent: '^networkOfflineText' }}></option>
                <option value="local" ${{ textContent: '^networkLocalText' }}></option>
              </select>
            </label>
            <label><span ${{ textContent: '^readPathsLabel' }}></span>
              <input type="text" spellcheck="false" data-field="readPaths" ${{ value: 'readPaths', '@placeholder': '^readPathsHint', '@data-name': 'name', onchange: '^onProfileField' }}>
            </label>
            <label><span ${{ textContent: '^writePathsLabel' }}></span>
              <input type="text" spellcheck="false" data-field="writePaths" ${{ value: 'writePaths', '@placeholder': '^writePathsHint', '@data-name': 'name', onchange: '^onProfileField' }}>
            </label>
            <label><span ${{ textContent: '^mcpLabel' }}></span>
              <select data-field="mcp" ${{ value: 'mcp', '@data-name': 'name', onchange: '^onProfileField' }}>
                <option value="none" ${{ textContent: '^mcpNoneText' }}></option>
                <option value="run-local" ${{ textContent: '^mcpRunLocalText' }}></option>
              </select>
            </label>
            <label><span ${{ textContent: '^secretsLabel' }}></span>
              <select data-field="secrets" ${{ value: 'secrets', '@data-name': 'name', onchange: '^onProfileField' }}>
                <option value="none" ${{ textContent: '^secretsNoneText' }}></option>
                <option value="explicit" ${{ textContent: '^secretsExplicitText' }}></option>
              </select>
            </label>
            <label><span ${{ textContent: '^lifetimeLabel' }}></span>
              <input type="number" min="1" step="1" data-field="lifetimeMs" ${{ value: 'lifetime', '@data-name': 'name', onchange: '^onProfileField' }}>
            </label>
            <label><span ${{ textContent: '^cleanupLabel' }}></span>
              <span ${{ textContent: '^cleanupText' }}></span>
            </label>
          </div>
        </div>
      </template>
    </div>
    <div class="rp-note" ${{ textContent: 'note' }}></div>
    <div class="rp-note" ${{ textContent: 'isolationNote' }}></div>
    <div class="rp-note" ${{ textContent: 'sandboxStatus' }}></div>
  </sn-card>
`;

HostProfiles.rootStyles = `
pg-host-profiles {
  &[hidden] {
    display: none;
  }

  .hp-toolbar {
    display: flex;
    justify-content: flex-end;
    align-items: center;
    gap: var(--sn-space-sm);
    margin-bottom: var(--sn-space-sm);
  }

  .hp-row {
    display: grid;
    grid-template-columns: 120px repeat(4, minmax(64px, 0.6fr)) minmax(120px, 1.4fr) 56px minmax(104px, 0.8fr) 48px minmax(140px, 1fr);
    align-items: center;
    gap: var(--sn-space-xs);
  }

  .hp-sandbox {
    display: grid;
    grid-template-columns: 120px repeat(3, minmax(140px, 1fr)) repeat(3, minmax(104px, 0.7fr)) minmax(140px, 1fr);
    align-items: end;
    gap: var(--sn-space-xs);
    padding-bottom: var(--sn-space-xs);
    font-size: 12px;
    color: var(--sn-sys-on-surface-dim);

    &[hidden] {
      display: none;
    }

    label {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
  }

  .hp-source {
    display: flex;
    align-items: center;
    gap: var(--sn-space-xs);
    font-size: 12px;
    color: var(--sn-sys-on-surface-dim);
  }
}
`;

HostProfiles.reg('pg-host-profiles');

export default HostProfiles;
