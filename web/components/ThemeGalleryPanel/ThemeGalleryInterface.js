import { canApply } from '../../common/theme-gallery-apply.js';
import { barButton } from './ThemeGalleryBars.js';
import { interfaceReasonText, label } from './ThemeGalleryFacts.js';

/**
 * @typedef {{
 *   active: boolean,
 *   busy: boolean,
 *   onUse: (entry: Record<string, any>) => void,
 *   onReturn: () => void,
 *   onApprove: (entry: Record<string, any>) => void,
 *   onRevoke: (entry: Record<string, any>) => void,
 * }} InterfaceContext
 */

const APPROVABLE = ['needs-approval', 'changed'];

/**
 * The trust text is shown with the approve button and names the digest the owner approves.
 * @param {Record<string, any>} entry
 * @param {InterfaceContext} context
 * @returns {HTMLDivElement}
 */
function buildApproval(entry, context) {
  let box = document.createElement('div');
  box.className = 'tg-concept tg-interface-approval';
  let text = document.createElement('p');
  text.textContent = label('interface.trust');
  let digest = document.createElement('code');
  digest.className = 'tg-interface-digest';
  digest.textContent = entry.packageDigest;
  let button = barButton(label('interface.approve'), `approve:${entry.id}`, () => context.onApprove(entry), 'tg-button tg-button-primary');
  button.disabled = context.busy;
  box.append(text, digest, button);
  return box;
}

/**
 * Actions of an interface entry. Only an available pack can be switched on; the pack's state and reason are always
 * shown by the facts, so a refused pack never offers a switch.
 * @param {Record<string, any>} entry
 * @param {InterfaceContext} context
 * @returns {HTMLDivElement}
 */
export function buildInterfaceActions(entry, context) {
  let actions = document.createElement('div');
  actions.className = 'tg-actions tg-interface-actions';
  let reason = interfaceReasonText(entry);
  if (reason) {
    let note = document.createElement('p');
    note.className = 'tg-interface-reason';
    note.textContent = reason;
    actions.append(note);
  }
  let usable = canApply(entry);
  if (context.active) {
    let back = barButton(label('interface.return'), `return:${entry.id}`, () => context.onReturn(), 'tg-button tg-button-primary');
    back.disabled = context.busy;
    actions.append(back);
  } else if (usable) {
    let use = barButton(label('interface.use', { name: entry.name }), `use:${entry.id}`, () => context.onUse(entry), 'tg-button tg-button-primary');
    use.disabled = context.busy;
    actions.append(use);
  }
  if (APPROVABLE.includes(entry.state) && entry.packageDigest) {
    actions.append(buildApproval(entry, context));
  }
  if (entry.state === 'available') {
    let revoke = barButton(label('interface.revoke'), `revoke:${entry.id}`, () => context.onRevoke(entry));
    revoke.disabled = context.busy;
    actions.append(revoke);
  }
  return actions;
}
