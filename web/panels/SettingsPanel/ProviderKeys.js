import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';

const ENDPOINT = '/api/model-pool/credentials';
const SAVED_EVENT = 'provider-key-saved';

/**
 * Display fields of one credential of the model pool provider registry. Values never reach the page: the
 * API reports only whether the referenced Keychain item exists and whether the gateway loaded it.
 * @param {any} credential
 * @param {boolean} keychainSupported
 */
function credentialRow(credential, keychainSupported) {
  let stored = credential.stored;
  return {
    keychain: credential.keychain ?? '',
    referenceText: credential.keychain ? `Keychain: ${credential.keychain}` : `Environment only: ${credential.env.join(', ')}`,
    providersText: credential.providers.map((provider) => provider.id).join(', ') || '-',
    poolsText: credential.pools.map((pool) => pool.label).join(', ') || '-',
    envText: credential.env.join(', ') || '-',
    storedText: stored === true ? 'Stored in Keychain' : stored === false ? 'Not in Keychain' : 'Keychain not checked',
    storedVariant: stored === true ? 'success' : stored === false ? 'warning' : 'neutral',
    loadedText: credential.loaded ? 'Loaded by gateway' : 'Not loaded',
    loadedVariant: credential.loaded ? 'success' : 'neutral',
    envNote: credential.envOverride ? `${credential.env.join(', ')} is set in the portal environment and takes precedence over the Keychain item.` : '',
    canStore: Boolean(credential.keychain) && keychainSupported,
  };
}

export class ProviderKey extends Symbiote {
  init$ = {
    keychain: '',
    referenceText: '',
    providersText: '',
    poolsText: '',
    envText: '',
    storedText: '',
    storedVariant: 'neutral',
    loadedText: '',
    loadedVariant: 'neutral',
    envNote: '',
    canStore: false,
    saving: false,
    statusText: '',
    statusKind: 'muted',
  };

  onKeyInput(event) {
    if (event.key === 'Enter') this.onSave();
  }

  async onSave() {
    let input = this.ref.keyInput;
    let key = input.value.trim();
    if (!key || this.$.saving) return;
    this.set$({
      saving: true,
      statusText: 'Saving to Keychain...',
      statusKind: 'muted',
    });
    try {
      let response = await fetch(ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          keychain: this.$.keychain,
          key,
        }),
      });
      let result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
      input.value = '';
      this.set$({
        statusText: result.restarted ? 'Saved. The gateway restarted with the new key.' : 'Saved. Restart the gateway to use the new key.',
        statusKind: 'success',
      });
      this.dispatchEvent(new CustomEvent(SAVED_EVENT, {
        bubbles: true,
      }));
    } catch (error) {
      this.set$({
        statusText: `Not saved: ${error.message}`,
        statusKind: 'error',
      });
    } finally {
      this.$.saving = false;
    }
  }
}

ProviderKey.template = html`
  <div class="pk-head">
    <span class="pk-reference" ${{ textContent: 'referenceText' }}></span>
    <sn-badge ${{ '@variant': 'storedVariant', textContent: 'storedText' }}></sn-badge>
    <sn-badge ${{ '@variant': 'loadedVariant', textContent: 'loadedText' }}></sn-badge>
  </div>
  <sn-description-list process-inner-html="false">
    <sn-description-item process-inner-html="false" label="Providers"><span ${{ textContent: 'providersText' }}></span></sn-description-item>
    <sn-description-item process-inner-html="false" label="Pools"><span ${{ textContent: 'poolsText' }}></span></sn-description-item>
    <sn-description-item process-inner-html="false" label="Env variable"><span ${{ textContent: 'envText' }}></span></sn-description-item>
  </sn-description-list>
  <div class="pk-note" ${{ '@hidden': '!envNote', textContent: 'envNote' }}></div>
  <div class="pk-form" ${{ '@hidden': '!canStore' }}>
    <sn-field process-inner-html="false" variant="compact">
      <span slot="label">New key</span>
      <input type="password" autocomplete="off" spellcheck="false" placeholder="Paste the provider API key" ${{ ref: 'keyInput', onkeydown: 'onKeyInput' }}>
    </sn-field>
    <sn-button variant="primary" ${{ onclick: 'onSave', '@disabled': 'saving' }}>Save to Keychain</sn-button>
  </div>
  <div class="pk-status" ${{ '@data-status': 'statusKind', textContent: 'statusText' }}></div>
`;

ProviderKey.reg('pm-provider-key');

export class ProviderKeys extends Symbiote {
  init$ = {
    credentials: [],
    summary: 'Loading provider credentials...',
    summaryKind: 'muted',
  };

  renderCallback() {
    this.addEventListener(SAVED_EVENT, () => this.load());
    this.load();
  }

  async load() {
    try {
      let response = await fetch(ENDPOINT);
      let data = await response.json();
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      if (!data.enabled) {
        this.set$({
          credentials: [],
          summary: 'The model pool plugin is not enabled in this portal.',
          summaryKind: 'muted',
        });
        return;
      }
      let rows = (data.credentials ?? []).map((credential) => credentialRow(credential, data.keychainSupported));
      let summary = data.error
        ? `Gateway unavailable: ${data.error}`
        : `${rows.length} credential${rows.length === 1 ? '' : 's'} in the provider registry, gateway ${data.gateway}.`;
      if (!data.keychainSupported) summary += ' The system Keychain is not available on this platform.';
      this.set$({
        credentials: rows,
        summary,
        summaryKind: data.error ? 'error' : 'muted',
      });
    } catch (error) {
      this.set$({
        credentials: [],
        summary: `Provider credentials unavailable: ${error.message}`,
        summaryKind: 'error',
      });
    }
  }
}

ProviderKeys.template = html`
  <div class="pk-intro">Provider API keys are stored in the system Keychain under the item the provider registry references. One key serves every pool of its providers. Stored keys are never shown.</div>
  <div class="pk-summary" ${{ '@data-status': 'summaryKind', textContent: 'summary' }}></div>
  <div class="pk-list" ${{ itemize: 'credentials', 'item-tag': 'pm-provider-key' }}></div>
`;

ProviderKeys.rootStyles = `
pm-provider-keys {
  display: flex;
  flex-direction: column;
  gap: 12px;

  .pk-intro,
  .pk-note {
    color: var(--sn-sys-on-surface-dim);
  }

  .pk-list {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  [data-status="error"] {
    color: var(--sn-sys-danger);
  }

  [data-status="success"] {
    color: var(--sn-sys-success);
  }
}

pm-provider-key {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-block-end: 12px;
  border-block-end: 1px solid var(--sn-sys-outline-subtle);

  .pk-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .pk-reference {
    font-family: var(--sn-font-mono);
  }

  .pk-form {
    display: flex;
    align-items: flex-end;
    gap: 8px;

    sn-field {
      flex: 1;
    }
  }
}
`;

ProviderKeys.reg('pm-provider-keys');

export default ProviderKeys;
