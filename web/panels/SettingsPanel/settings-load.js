import { tPortal } from '../../common/localization.js';
import '../../common/async-feedback-locales.js';

// A fast first load shows no loading notice.
const LOADING_NOTICE_DELAY_MS = 250;

/**
 * @typedef {HTMLElement & { disabled?: boolean }} SettingsControl
 */

/**
 * The first load of the stored settings. Until it succeeded the form controls stay disabled, so a Save cannot
 * overwrite the stored settings with blank fields. Their cards are busy while the load runs; a failure shows the
 * server's text with Retry and keeps the controls disabled.
 * @param {object} view
 * @param {() => SettingsControl[]} view.controls
 * @param {() => HTMLElement[]} view.cards
 * @param {HTMLElement} view.notice `sn-banner` for the loading and failure text
 * @param {HTMLElement} view.noticeText
 * @param {HTMLElement} view.retry
 */
export function createSettingsLoadState({ controls, cards, notice, noticeText, retry }) {
  let timer = null;
  let setLocked = (locked) => {
    for (let control of controls()) control.disabled = locked;
  };
  let setBusy = (busy) => {
    for (let card of cards()) card.setAttribute('aria-busy', String(busy));
  };
  let show = (variant, message, canRetry) => {
    notice.setAttribute('variant', variant);
    noticeText.textContent = message;
    retry.hidden = !canRetry;
    notice.hidden = false;
  };
  return {
    begin() {
      clearTimeout(timer);
      setLocked(true);
      setBusy(true);
      timer = setTimeout(() => show('running', tPortal('settings.loading'), false), LOADING_NOTICE_DELAY_MS);
    },
    succeed() {
      clearTimeout(timer);
      setBusy(false);
      setLocked(false);
      notice.hidden = true;
    },
    /** @param {unknown} error */
    fail(error) {
      clearTimeout(timer);
      setBusy(false);
      let detail = /** @type {any} */ (error)?.message || String(error);
      show('error', `${tPortal('settings.loadFailed')} ${detail}`, true);
    },
    dispose() {
      clearTimeout(timer);
    },
  };
}

/**
 * A save started by one control: the control is disabled until the server answered, and a failed save puts the
 * stored value back, so the control never shows a value the server did not confirm.
 * @template T
 * @param {SettingsControl} control
 * @param {() => Promise<T>} save
 * @param {() => void} restore
 * @returns {Promise<T>}
 */
export async function saveFromControl(control, save, restore) {
  control.disabled = true;
  try {
    return await save();
  } catch (error) {
    restore();
    throw error;
  } finally {
    control.disabled = false;
  }
}
