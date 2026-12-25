import {
  forgetLook,
  goBack,
  rememberedLook,
  switchLook,
} from '../../common/theme-gallery-apply.js';
import { buildAppliedBar, buildFaultBar } from './ThemeGalleryBars.js';

/**
 * Owns the applied and failure strips. It switches looks through the Portal widget and keeps a failed
 * switch until the user retries or closes it. Every method returns an outcome; the panel decides what to show.
 */
export class ThemeGalleryLookBar {
  #applied;
  #fault;
  #names;
  #entries;
  #current;
  #callbacks;
  #widget = null;
  #failure = null;

  /**
   * @param {{ applied: HTMLElement, fault: HTMLElement }} hosts
   * @param {{
   *   names: (variant: string|null, mode: string|null) => string,
   *   entries: () => Record<string, any>[],
   *   current: () => { variant: string|null, mode: string|null },
   *   callbacks: { onGoBack: () => void, onKeep: () => void, onRetry: () => void, onClose: () => void },
   * }} options
   */
  constructor(hosts, options) {
    this.#applied = hosts.applied;
    this.#fault = hosts.fault;
    this.#names = options.names;
    this.#entries = options.entries;
    this.#current = options.current;
    this.#callbacks = options.callbacks;
  }

  /** @param {any} widget */
  setWidget(widget) {
    this.#widget = widget;
  }

  /**
   * @param {Record<string, any>} entry
   * @param {string|null} mode
   * @returns {'applied' | 'failed'}
   */
  apply(entry, mode) {
    try {
      switchLook(entry, this.#widget, mode);
      this.#failure = null;
      return 'applied';
    } catch {
      this.#failure = { id: entry.id, mode };
      return 'failed';
    }
  }

  /** @returns {'applied' | 'failed' | 'none'} */
  retry() {
    let failure = this.#failure;
    let entry = failure ? this.#entries().find((item) => item.id === failure.id) : null;
    return entry ? this.apply(entry, failure.mode) : 'none';
  }

  closeFault() {
    this.#failure = null;
  }

  keep() {
    forgetLook();
  }

  /** @returns {'restored' | 'none' | 'failed'} */
  back() {
    try {
      let restored = goBack(this.#widget);
      if (restored) this.#failure = null;
      return restored ? 'restored' : 'none';
    } catch {
      return 'failed';
    }
  }

  render() {
    let remembered = rememberedLook();
    let current = this.#current();
    let look = this.#names(current.variant, current.mode);
    let callbacks = this.#callbacks;
    this.#applied.hidden = !remembered;
    this.#applied.replaceChildren(...(remembered ? [buildAppliedBar({
      look,
      previous: this.#names(remembered.variant, remembered.mode),
      onGoBack: callbacks.onGoBack,
      onKeep: callbacks.onKeep,
    })] : []));
    let failed = this.#failure ? this.#entries().find((item) => item.id === this.#failure.id) : null;
    this.#fault.hidden = !failed;
    this.#fault.replaceChildren(...(failed ? [buildFaultBar({
      name: failed.name,
      look,
      onRetry: callbacks.onRetry,
      onClose: callbacks.onClose,
    })] : []));
  }
}
