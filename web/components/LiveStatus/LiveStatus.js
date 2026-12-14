import Symbiote, { html } from '@symbiotejs/symbiote';
import { configureLocalization } from 'symbiote-ui/locale';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/control';
import { stateSync } from '../../state-sync.js';
import { instanceList } from '../../common/instance-list.js';
import { isTimeoutError } from '../../common/http.js';
import { tPortal } from '../../common/localization.js';
import { SHELL_STATUS_LOCALE_MESSAGES } from '../../common/shell-status-locales.js';
import css from './LiveStatus.css.js';

// Adds the shell status keys to the configured catalogs without changing the locale.
configureLocalization({ messages: SHELL_STATUS_LOCALE_MESSAGES });

// A reconnect inside this time shows nothing.
const GRACE_MS = 1000;

/**
 * Shell status: live updates disconnected (the shown data may be out of date) until /ws/state reconnects, and a
 * failed instance list with Retry.
 */
export class LiveStatus extends Symbiote {
  init$ = {
    statusText: '',
    instancesFailed: false,
    instancesText: '',
    retrying: false,
    retryText: '',
    onRetry: () => instanceList.retry(),
  };

  #timer = null;
  #unsubscribe = [];

  initCallback() {
    this.$.retryText = tPortal('text.retry');
    this.#unsubscribe = [
      stateSync.onStatus((status) => this.#onStatus(status)),
      instanceList.onStatus((status) => this.#onInstances(status)),
    ];
  }

  destroyCallback() {
    clearTimeout(this.#timer);
    this.#unsubscribe.forEach((unsubscribe) => unsubscribe());
  }

  #onStatus(status) {
    if (status === 'open' || status === 'idle') {
      clearTimeout(this.#timer);
      this.#timer = null;
      this.#show(false);
      return;
    }
    if (this.hasAttribute('disconnected') || this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#show(true);
    }, GRACE_MS);
  }

  #show(disconnected) {
    this.toggleAttribute('disconnected', disconnected);
    this.$.statusText = disconnected ? tPortal('live.disconnected') : '';
  }

  /**
   * A failed list stays shown, with Retry busy, while Retry loads it again.
   * @param {import('../../common/instance-list.js').InstanceListStatus} status
   */
  #onInstances({ state, error }) {
    if (state === 'loading') {
      this.$.retrying = this.$.instancesFailed;
      return;
    }
    this.$.retrying = false;
    this.$.instancesFailed = state === 'failed';
    this.$.instancesText = state === 'failed' ? describeFailure(error) : '';
  }
}

/** @param {unknown} error */
function describeFailure(error) {
  if (isTimeoutError(error)) return tPortal('shell.instances.timeout');
  return tPortal('shell.instances.failed', { error: /** @type {any} */ (error)?.message || String(error) });
}

LiveStatus.template = html`
  <sn-banner variant="warning" process-inner-html="false">
    <span ${{ textContent: 'statusText' }}></span>
  </sn-banner>
  <sn-banner variant="error" process-inner-html="false" ${{ '@hidden': '!instancesFailed' }}>
    <span ${{ textContent: 'instancesText' }}></span>
    <sn-button size="sm" process-inner-html="false" ${{ '@loading': 'retrying', onclick: 'onRetry' }}>
      <span ${{ textContent: 'retryText' }}></span>
    </sn-button>
  </sn-banner>
`;
LiveStatus.rootStyles = css;
LiveStatus.reg('pg-live-status');

export default LiveStatus;
