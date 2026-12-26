// Portal-owned notice and way-back control. They live beside the theme root, never inside it, so a theme cannot hide
// or replace them.
import { tPortal } from './localization.js';
import { INTERFACE_THEME_LOCALE_MESSAGES } from './interface-theme-locales.js';

const NOTICE_ID = 'interface-theme-notice';
const WAY_BACK_ID = 'interface-theme-way-back';

const KNOWN_REASONS = new Set(Object.keys(INTERFACE_THEME_LOCALE_MESSAGES.en)
  .filter((key) => key.startsWith('portal.interface.reason.'))
  .map((key) => key.slice('portal.interface.reason.'.length)));

/**
 * An unknown reason code shows the generic message; the code itself stays in the state for the Portal's logs.
 * @param {string} reason
 * @returns {string}
 */
export function noticeText(reason) {
  return tPortal(`interface.reason.${KNOWN_REASONS.has(reason) ? reason : 'theme-unavailable'}`);
}

/**
 * @param {string | null} reason
 * @param {{ message?: string, actionLabel?: string, onAction?: () => void, secondaryLabel?: string, onSecondary?: () => void, focusSecondary?: boolean }} [options]
 * `message` is an already translated text for an outcome that has no reason code (for example a revoke result).
 * `focusSecondary` moves the focus to the second button; only a question the user must answer before anything is lost asks for it.
 * @returns {void}
 */
export function showInterfaceNotice(reason, {
  message = null,
  actionLabel = null,
  onAction = null,
  secondaryLabel = null,
  onSecondary = null,
  focusSecondary = false,
} = {}) {
  let notice = document.getElementById(NOTICE_ID) || createNotice();
  notice.querySelector('[data-notice-text]').textContent = message ?? noticeText(reason ?? 'theme-unavailable');
  let action = /** @type {HTMLButtonElement} */ (notice.querySelector('[data-notice-action]'));
  action.textContent = actionLabel ?? tPortal('interface.dismiss');
  action.onclick = () => {
    if (onAction) onAction();
    else hideInterfaceNotice();
  };
  let secondary = /** @type {HTMLButtonElement} */ (notice.querySelector('[data-notice-secondary]'));
  secondary.hidden = secondaryLabel === null;
  secondary.textContent = secondaryLabel ?? '';
  secondary.onclick = () => onSecondary?.();
  notice.hidden = false;
  if (focusSecondary && secondaryLabel !== null) secondary.focus();
}

export function hideInterfaceNotice() {
  let notice = document.getElementById(NOTICE_ID);
  if (notice) notice.hidden = true;
}

/**
 * @param {boolean} visible
 * @param {() => void} onReturn
 * @returns {void}
 */
export function setWayBackVisible(visible, onReturn) {
  let button = document.getElementById(WAY_BACK_ID) || createWayBack();
  button.onclick = onReturn;
  button.hidden = !visible;
}

function createNotice() {
  let notice = document.createElement('div');
  notice.id = NOTICE_ID;
  notice.setAttribute('role', 'status');
  notice.setAttribute('aria-live', 'polite');
  let text = document.createElement('span');
  text.setAttribute('data-notice-text', '');
  let action = document.createElement('button');
  action.type = 'button';
  action.setAttribute('data-notice-action', '');
  let secondary = document.createElement('button');
  secondary.type = 'button';
  secondary.setAttribute('data-notice-secondary', '');
  secondary.hidden = true;
  notice.append(text, action, secondary);
  notice.hidden = true;
  document.body.append(notice);
  return notice;
}

function createWayBack() {
  let button = document.createElement('button');
  button.id = WAY_BACK_ID;
  button.type = 'button';
  button.textContent = tPortal('interface.wayBack');
  button.title = tPortal('interface.wayBackHint');
  button.setAttribute('aria-label', tPortal('interface.wayBackHint'));
  button.hidden = true;
  document.body.append(button);
  return button;
}
