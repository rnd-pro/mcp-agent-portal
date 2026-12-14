import { Symbiote } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/surface';
import 'symbiote-ui/ui/layout';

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
  'approvalsTitle',
  'approvalsNote',
];

function t(key, params) {
  return tPortal(`googleWorkspace.${key}`, params);
}

const PERMISSION_CONSUMERS = ['queue', 'agents'];
const PERMISSION_PRODUCTS = ['sheets', 'docs', 'drive'];

function permissionNames() {
  return Object.fromEntries(PERMISSION_CONSUMERS.flatMap(consumer => PERMISSION_PRODUCTS.map(product => [
    `${consumer}${product}Name`,
    `${t(`${consumer}Label`)}: ${t(`${product}Label`)}`,
  ])));
}

/**
 * What the card says about a status answer of `/api/google-workspace/status`.
 * @param {any} status
 */
export function googleWorkspaceView(status) {
  let serviceAccount = status?.method === 'service-account';
  let hasClient = Boolean(status?.clientConfigured);
  let refused = status?.lastError?.reason === 'token_refused';
  let lost = !status?.signedIn && status?.lostReason;
  let oauthState = !hasClient ? 'noClient'
    : status.authorizing ? 'authorizing'
      : refused ? 'refused'
        : lost ? 'lost'
          : !status.signedIn ? 'signedOut'
            : status.missingScopes?.length ? 'scopesMissing'
              : 'signedIn';
  let serviceAccountState = status?.authorizing ? 'serviceAccountConnecting'
    : lost ? 'serviceAccountLost'
      : status?.signedIn ? 'serviceAccount'
        : 'serviceAccountConnecting';
  let state = serviceAccount ? serviceAccountState : oauthState;
  let oauthHint = !hasClient ? 'hint.setup' : refused ? 'hint.agentFlag' : '';
  let sheets = status?.usage?.products?.sheets?.total ?? 0;
  let answered = status?.approvals?.answered ?? [];
  let approvals = Object.entries(status?.approvals?.settings ?? {}).flatMap(([product, tools]) => Object.entries(tools).map(([tool, choice]) => ({
    product,
    tool,
    choice,
    files: answered.filter(item => item.product === product && item.tool === tool && item.resource).length,
  })));
  return {
    serviceAccount,
    hasClient,
    signedIn: Boolean(status?.signedIn),
    authorizing: Boolean(status?.authorizing),
    state,
    stateTone: state === 'signedIn' || state === 'serviceAccount' ? 'success' : hasClient ? 'warning' : '',
    hint: serviceAccount ? (lost ? `hint.${status.lostReason}` : '') : oauthHint,
    usage: status?.signedIn ? {
      used: sheets,
      limit: status.usage.dailyLimit,
    } : null,
    approvals,
  };
}

/**
 * Settings card of the Google Workspace integration: import the user's OAuth client (JSON file or pasted id
 * and secret) and sign in, or see and reconnect the service account read from vault; choose what the task queue
 * and agents may do per Google product.
 */
export class GoogleWorkspaceSettings extends Symbiote {
  init$ = {
    ...Object.fromEntries(LABELS.map(key => [
      key,
      t(key),
    ])),
    ...permissionNames(),
    stateText: '',
    stateTone: '',
    usageText: '',
    approvalsText: '',
    hintText: '',
    setupUrl: '',
    clientText: '',
    signInLabel: t('signIn'),
    hasClient: false,
    serviceAccount: false,
    canSignOut: false,
    authorizing: false,
    authorizeUrl: '',
    message: '',
    messageTone: '',
    busy: false,
    '+busyState': () => String(this.$.busy),
    '+signInBlocked': () => this.$.busy || this.$.authorizing,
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

  /**
   * @param {{ keepMessage?: boolean }} [options] keepMessage: a failed read leaves the shown message as it is
   */
  async refresh({ keepMessage = false } = {}) {
    try {
      this.showStatus(await this.request('GET', '/status'));
    } catch (error) {
      if (!keepMessage) this.say(error.message, 'error');
    }
  }

  showStatus(status) {
    let view = googleWorkspaceView(status);
    this.set$({
      hasClient: view.hasClient,
      serviceAccount: view.serviceAccount,
      canSignOut: view.signedIn && !view.serviceAccount,
      authorizing: view.authorizing,
      stateText: t(`state.${view.state}`, {
        account: status.account ?? '',
      }),
      stateTone: view.stateTone,
      hintText: view.hint ? t(view.hint) : '',
      intro: t(view.serviceAccount ? 'introServiceAccount' : 'intro'),
      setupUrl: view.serviceAccount ? '' : status.setupUrl ?? '',
      usageText: view.usage ? t('usage', view.usage) : '',
      approvalsText: view.approvals.map(item => t(`approval.${item.choice}`, {
        ...item,
        product: t(`${item.product}Label`),
      })).join('; '),
      clientText: view.serviceAccount ? t('serviceAccountKey', status.vault)
        : view.hasClient ? t('client', {
          clientId: status.clientId,
          storage: t(`storage.${status.secretStorage}`),
        }) : '',
      signInLabel: t(view.serviceAccount ? 'reconnect' : view.signedIn || status.lostReason ? 'reauthorize' : 'signIn'),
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

  /**
   * One action at a time: the controls are disabled, the card is busy and the pressed button shows its progress
   * until the server answered. A failure shows the server's text and reads the status again, so the permission
   * selects show the stored values. Focus goes back to the control that had it.
   * @param {() => Promise<any>} action
   * @param {string} successKey
   * @param {EventTarget | null} [control] The pressed sn-button
   */
  async run(action, successKey, control = null) {
    if (this.$.busy) return;
    let focused = this.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement) : null;
    let button = /** @type {any} */ (control);
    this.say('', '');
    this.$.busy = true;
    if (button && 'loading' in button) button.loading = true;
    try {
      let status = await action();
      this.say(successKey ? t(successKey) : '', 'success');
      if (status) this.showStatus(status);
    } catch (error) {
      this.say(error.message, 'error');
      await this.refresh({ keepMessage: true });
    } finally {
      if (button && 'loading' in button) button.loading = false;
      this.$.busy = false;
      if (focused?.isConnected && document.activeElement !== focused) focused.focus();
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

  async onClientPaste(event) {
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
    }, 'imported', event?.currentTarget);
  }

  async onSignIn(event) {
    let serviceAccount = this.$.serviceAccount;
    await this.run(async () => {
      let started = await this.request('POST', '/authorize');
      this.$.authorizeUrl = started.url ?? '';
      return this.request('GET', '/status');
    }, serviceAccount ? 'reconnecting' : 'browserOpened', event?.currentTarget);
  }

  async onSignOut(event) {
    await this.run(() => this.request('POST', '/sign-out'), 'signedOut', event?.currentTarget);
  }

  async onRemoveClient(event) {
    await this.run(() => this.request('DELETE', '/client'), 'removed', event?.currentTarget);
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
