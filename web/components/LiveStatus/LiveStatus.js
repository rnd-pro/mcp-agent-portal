import Symbiote, { html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/display';
import { stateSync } from '../../state-sync.js';
import { tPortal } from '../../common/localization.js';
import css from './LiveStatus.css.js';

// A reconnect inside this time shows nothing.
const GRACE_MS = 1000;

/** Shows that live updates are disconnected and the shown data may be out of date, until /ws/state reconnects. */
export class LiveStatus extends Symbiote {
  init$ = {
    statusText: '',
  };

  #timer = null;
  #unsubscribe = null;

  initCallback() {
    this.#unsubscribe = stateSync.onStatus((status) => this.#onStatus(status));
  }

  destroyCallback() {
    clearTimeout(this.#timer);
    this.#unsubscribe?.();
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
}

LiveStatus.template = html`
  <sn-banner variant="warning" process-inner-html="false">
    <span ${{ textContent: 'statusText' }}></span>
  </sn-banner>
`;
LiveStatus.rootStyles = css;
LiveStatus.reg('pg-live-status');

export default LiveStatus;
