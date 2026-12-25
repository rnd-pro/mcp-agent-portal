import { buildPicture } from './ThemeGalleryPicture.js';
import { hasPicture, label } from './ThemeGalleryFacts.js';

/**
 * @param {string} bold
 * @param {string} rest
 * @returns {HTMLParagraphElement}
 */
function sentence(bold, rest) {
  let text = document.createElement('p');
  text.className = 'tg-bar-text';
  let strong = document.createElement('strong');
  strong.textContent = bold;
  text.append(strong, ` ${rest}`);
  return text;
}

/**
 * @param {string} text
 * @param {string} key
 * @param {() => void} onClick
 * @param {string} [className]
 * @returns {HTMLButtonElement}
 */
export function barButton(text, key, onClick, className = 'tg-button') {
  let button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.dataset.focusKey = key;
  button.textContent = text;
  button.addEventListener('click', onClick);
  return button;
}

/**
 * Announces a switch once. The remembered look is the one "Go back" restores.
 * @param {{ look: string, previous: string, onGoBack: () => void, onKeep: () => void }} data
 * @returns {HTMLElement}
 */
export function buildAppliedBar(data) {
  let bar = document.createElement('section');
  bar.className = 'tg-bar tg-bar-applied';
  bar.setAttribute('role', 'status');
  let actions = document.createElement('div');
  actions.className = 'tg-bar-actions';
  actions.append(
    barButton(label('goBackTo', { look: data.previous }), 'back', data.onGoBack, 'tg-button tg-bar-button'),
    barButton(label('keep'), 'keep', data.onKeep, 'tg-button tg-bar-button'),
  );
  bar.append(sentence(label('appliedLead', { look: data.look }), label('appliedRest')), actions);
  return bar;
}

/**
 * A failed switch: the old look stays and the failure is named.
 * @param {{ name: string, look: string, onRetry: () => void, onClose: () => void }} data
 * @returns {HTMLElement}
 */
export function buildFaultBar(data) {
  let bar = document.createElement('section');
  bar.className = 'tg-bar tg-bar-fault';
  bar.setAttribute('role', 'alert');
  let actions = document.createElement('div');
  actions.className = 'tg-bar-actions';
  actions.append(
    barButton(label('faultRetry'), 'fault-retry', data.onRetry),
    barButton(label('faultClose'), 'fault-close', data.onClose),
  );
  bar.append(sentence(label('faultLead', { name: data.name }), label('faultRest', { look: data.look })), actions);
  return bar;
}

/**
 * @param {Record<string, any>} entry
 * @returns {HTMLElement}
 */
function trayPick(entry) {
  let pick = document.createElement('span');
  pick.className = 'tg-tray-pick';
  if (hasPicture(entry)) pick.append(buildPicture(entry, { alt: entry.thumbnail?.alt }));
  else pick.textContent = entry.name;
  return pick;
}

/**
 * The comparison strip at the bottom of the panel. It holds the picks and the two comparison controls.
 * @param {{ entries: Record<string, any>[], onOpen: () => void, onClear: () => void }} data
 * @returns {HTMLElement[]}
 */
export function buildTray(data) {
  let { entries, onOpen, onClear } = data;
  let title = document.createElement('span');
  title.className = 'tg-tray-title';
  title.textContent = label('trayTitle');
  let picks = document.createElement('span');
  picks.className = 'tg-tray-picks';
  picks.append(...entries.map(trayPick));
  let open = barButton(label('compareSide'), 'compare-open', onOpen, 'tg-button tg-button-primary');
  open.disabled = entries.length < 2;
  let nodes = [title, picks];
  if (entries.length === 1) {
    let hint = document.createElement('span');
    hint.className = 'tg-tray-hint';
    hint.textContent = label('trayOne');
    nodes.push(hint);
  }
  nodes.push(open, barButton(label('clearCompare'), 'compare-clear', onClear));
  return nodes;
}
