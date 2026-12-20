import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import { tPortal } from '../../common/localization.js';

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
    referenceText: credential.keychain ? tPortal('settingsPanel.keychainItem', { item: credential.keychain }) : tPortal('settingsPanel.environmentOnly', { env: credential.env.join(', ') }),
    providersText: credential.providers.map((provider) => provider.id).join(', ') || '-',
    poolsText: credential.pools.map((pool) => pool.label).join(', ') || '-',
    envText: credential.env.join(', ') || '-',
    storedText: tPortal(stored === true ? 'settingsPanel.keyStored' : stored === false ? 'settingsPanel.keyMissing' : 'settingsPanel.keyUnchecked'),
    storedVariant: stored === true ? 'success' : stored === false ? 'warning' : 'neutral',
    loadedText: tPortal(credential.loaded ? 'settingsPanel.keyLoaded' : 'settingsPanel.keyNotLoaded'),
    loadedVariant: credential.loaded ? 'success' : 'neutral',
    envNote: credential.envOverride ? tPortal('settingsPanel.envOverride', { env: credential.env.join(', ') }) : '',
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
      statusText: tPortal('settingsPanel.savingKey'),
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
        statusText: tPortal(result.restarted ? 'settingsPanel.keySavedRestarted' : 'settingsPanel.keySavedRestart'),
        statusKind: 'success',
      });
      this.dispatchEvent(new CustomEvent(SAVED_EVENT, {
        bubbles: true,
      }));
    } catch (error) {
      this.set$({
        statusText: tPortal('settingsPanel.notSaved', { message: error.message }),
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
    <sn-description-item process-inner-html="false" label="${tPortal('settingsPanel.providers')}"><span ${{ textContent: 'providersText' }}></span></sn-description-item>
    <sn-description-item process-inner-html="false" label="${tPortal('settingsPanel.pools')}"><span ${{ textContent: 'poolsText' }}></span></sn-description-item>
    <sn-description-item process-inner-html="false" label="${tPortal('settingsPanel.envVariable')}"><span ${{ textContent: 'envText' }}></span></sn-description-item>
  </sn-description-list>
  <div class="pk-note" ${{ '@hidden': '!envNote', textContent: 'envNote' }}></div>
  <div class="pk-form" ${{ '@hidden': '!canStore' }}>
    <sn-field process-inner-html="false" variant="compact">
      <span slot="label">${tPortal('settingsPanel.newKey')}</span>
      <input type="password" autocomplete="off" spellcheck="false" placeholder="${tPortal('settingsPanel.keyPlaceholder')}" ${{ ref: 'keyInput', onkeydown: 'onKeyInput' }}>
    </sn-field>
    <sn-button variant="primary" ${{ onclick: 'onSave', '@disabled': 'saving' }}>${tPortal('settingsPanel.saveKey')}</sn-button>
  </div>
  <div class="pk-status" ${{ '@data-status': 'statusKind', textContent: 'statusText' }}></div>
`;

ProviderKey.reg('pm-provider-key');

export class ProviderKeys extends Symbiote {
  init$ = {
    credentials: [],
    summary: tPortal('settingsPanel.keysLoading'),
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
          summary: tPortal('settingsPanel.poolDisabled'),
          summaryKind: 'muted',
        });
        return;
      }
      let rows = (data.credentials ?? []).map((credential) => credentialRow(credential, data.keychainSupported));
      let summary = data.error
        ? tPortal('settingsPanel.gatewayUnavailable', { message: data.error })
        : tPortal(`settingsPanel.credentials.${rows.length === 1 ? 'one' : 'other'}`, { count: rows.length, gateway: data.gateway });
      if (!data.keychainSupported) summary += ` ${tPortal('settingsPanel.keychainUnsupported')}`;
      this.set$({
        credentials: rows,
        summary,
        summaryKind: data.error ? 'error' : 'muted',
      });
    } catch (error) {
      this.set$({
        credentials: [],
        summary: tPortal('settingsPanel.keysUnavailable', { message: error.message }),
        summaryKind: 'error',
      });
    }
  }
}

ProviderKeys.template = html`
  <div class="pk-intro">${tPortal('settingsPanel.providerKeysIntro')}</div>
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
