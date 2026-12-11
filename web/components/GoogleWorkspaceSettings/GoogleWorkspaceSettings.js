import { Symbiote } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui';

import { tPortal } from '../../common/localization.js';
import css from './GoogleWorkspaceSettings.css.js';
import tpl from './GoogleWorkspaceSettings.tpl.js';

const API = '/api/google-workspace';
const AUTHORIZING_POLL_MS = 2_000;

const LABELS = [
  'title',
  'intro',
  'setupLink',
  'importTitle',
  'importFile',
  'clientIdLabel',
  'clientSecretLabel',
  'saveClient',
  'signOut',
  'removeClient',
  'openSignIn',
  'permissionsTitle',
  'permissionsNote',
  'queueLabel',
  'agentsLabel',
  'sheetsLabel',
  'docsLabel',
  'driveLabel',
  'levelNone',
  'levelRead',
  'levelWrite',
];

function t(key, params) {
  return tPortal(`googleWorkspace.${key}`, params);
}

/**
 * What the card says about a status answer of `/api/google-workspace/status`.
 * @param {any} status
 */
export function googleWorkspaceView(status) {
  let hasClient = Boolean(status?.clientConfigured);
  let refused = status?.lastError?.reason === 'token_refused';
  let lost = !status?.signedIn && status?.lostReason;
  let state = !hasClient ? 'noClient'
    : status.authorizing ? 'authorizing'
      : refused ? 'refused'
        : lost ? 'lost'
          : !status.signedIn ? 'signedOut'
            : status.missingScopes?.length ? 'scopesMissing'
              : 'signedIn';
  let sheets = status?.usage?.products?.sheets?.total ?? 0;
  return {
    hasClient,
    signedIn: Boolean(status?.signedIn),
    authorizing: Boolean(status?.authorizing),
    state,
    stateTone: state === 'signedIn' ? 'success' : hasClient ? 'warning' : '',
    hint: !hasClient ? 'hint.setup' : refused ? 'hint.agentFlag' : '',
    usage: status?.signedIn ? {
      used: sheets,
      limit: status.usage.dailyLimit,
    } : null,
  };
}

/**
 * Settings card of the Google Workspace integration: import the user's OAuth client (JSON file or pasted id
 * and secret), sign in, and choose what the task queue and agents may do per Google product.
 */
export class GoogleWorkspaceSettings extends Symbiote {
  init$ = {
    ...Object.fromEntries(LABELS.map(key => [
      key,
      t(key),
    ])),
    stateText: '',
    stateTone: '',
    usageText: '',
    hintText: '',
    setupUrl: '',
    clientText: '',
    signInLabel: t('signIn'),
    hasClient: false,
    signedIn: false,
    authorizing: false,
    authorizeUrl: '',
    message: '',
    messageTone: '',
  };

  pollTimer = null;

  renderCallback() {
    this.refresh();
  }

  destroyCallback() {
    clearTimeout(this.pollTimer);
  }

  async request(method, pathName, body) {
    let response = await fetch(`${API}${pathName}`, {
      method,
      headers: body ? {
        'Content-Type': 'application/json',
      } : {},
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    let data = await response.json().catch(() => ({}));
    if (!response.ok) {
      let known = data.code ? t(`error.${data.code}`) : '';
      throw new Error(known && known !== `portal.googleWorkspace.error.${data.code}` ? known : data.error ?? `HTTP ${response.status}`);
    }
    return data;
  }

  async refresh() {
    try {
      this.showStatus(await this.request('GET', '/status'));
    } catch (error) {
      this.say(error.message, 'error');
    }
  }

  showStatus(status) {
    let view = googleWorkspaceView(status);
    this.set$({
      hasClient: view.hasClient,
      signedIn: view.signedIn,
      authorizing: view.authorizing,
      stateText: t(`state.${view.state}`, {
        account: status.account ?? '',
      }),
      stateTone: view.stateTone,
      hintText: view.hint ? t(view.hint) : '',
      setupUrl: status.setupUrl ?? '',
      usageText: view.usage ? t('usage', view.usage) : '',
      clientText: view.hasClient ? t('client', {
        clientId: status.clientId,
        storage: t(`storage.${status.secretStorage}`),
      }) : '',
      signInLabel: t(view.signedIn || status.lostReason ? 'reauthorize' : 'signIn'),
    });
    if (!view.authorizing) this.$.authorizeUrl = '';
    for (let select of this.querySelectorAll('form select')) {
      let [consumer, product] = select.name.split('.');
      select.value = status.permissions?.[consumer]?.[product] ?? 'none';
    }
    clearTimeout(this.pollTimer);
    if (view.authorizing) this.pollTimer = setTimeout(() => this.refresh(), AUTHORIZING_POLL_MS);
  }

  say(message, tone = '') {
    this.set$({
      message,
      messageTone: tone,
    });
  }

  async run(action, successKey) {
    try {
      let status = await action();
      this.say(successKey ? t(successKey) : '', 'success');
      if (status) this.showStatus(status);
    } catch (error) {
      this.say(error.message, 'error');
    }
  }

  async onClientFile(event) {
    let input = event.target;
    let file = input.files?.[0];
    if (!file) return;
    let json = await file.text();
    input.value = '';
    await this.run(() => this.request('POST', '/client', {
      json,
    }), 'imported');
  }

  async onClientPaste() {
    let clientId = this.ref.clientIdInput.value.trim();
    let clientSecret = this.ref.clientSecretInput.value.trim();
    await this.run(async () => {
      let status = await this.request('POST', '/client', {
        clientId,
        clientSecret,
      });
      this.ref.clientIdInput.value = '';
      this.ref.clientSecretInput.value = '';
      return status;
    }, 'imported');
  }

  async onSignIn() {
    await this.run(async () => {
      let started = await this.request('POST', '/authorize');
      this.$.authorizeUrl = started.url;
      return this.request('GET', '/status');
    }, 'browserOpened');
  }

  async onSignOut() {
    await this.run(() => this.request('POST', '/sign-out'), 'signedOut');
  }

  async onRemoveClient() {
    await this.run(() => this.request('DELETE', '/client'), 'removed');
  }

  async onPermissionsChange(event) {
    let permissions = {};
    for (let select of event.currentTarget.querySelectorAll('select')) {
      let [consumer, product] = select.name.split('.');
      permissions[consumer] ??= {};
      permissions[consumer][product] = select.value;
    }
    await this.run(() => this.request('PUT', '/permissions', {
      permissions,
    }), 'permissionsSaved');
  }
}

GoogleWorkspaceSettings.template = tpl;
GoogleWorkspaceSettings.rootStyles = css;
GoogleWorkspaceSettings.reg('pg-google-workspace-settings');
