import { canApply } from '../../common/theme-gallery-apply.js';
import { buildPicture } from './ThemeGalleryPicture.js';
import { isPendingInterface, stateWord, textOf } from './ThemeGalleryFacts.js';

/**
 * The state sign and word. The sign is drawn by CSS from data-state and data-in-use.
 * @param {Record<string, any>} entry
 * @param {boolean} inUse
 * @returns {HTMLSpanElement}
 */
export function buildState(entry, inUse) {
  let state = document.createElement('span');
  state.className = 'tg-state';
  let sign = 'concept';
  if (isPendingInterface(entry)) sign = 'pending';
  else if (canApply(entry)) sign = 'ready';
  state.dataset.state = sign;
  state.dataset.inUse = String(inUse);
  state.textContent = stateWord(entry, inUse);
  return state;
}

/**
 * @param {Record<string, any>} entry
 * @param {{ inUse: boolean, selected: boolean, picked: boolean, sheet?: boolean, text?: boolean, inline?: boolean, task?: string|null, onSelect: (id: string) => void }} context
 * @returns {HTMLButtonElement}
 */
export function buildCard(entry, context) {
  let card = document.createElement('button');
  card.type = 'button';
  card.className = 'tg-card';
  card.dataset.id = entry.id;
  card.dataset.focusKey = `card:${entry.id}`;
  card.dataset.state = canApply(entry) ? 'ready' : 'concept';
  card.dataset.inUse = String(context.inUse);
  card.dataset.picked = String(context.picked);
  card.setAttribute('aria-current', String(context.selected));
  card.addEventListener('click', () => context.onSelect(entry.id));
  let name = document.createElement('span');
  name.className = 'tg-card-name';
  name.textContent = entry.name;
  card.append(buildPicture(entry, { alt: entry.thumbnail?.alt }));
  if (context.inline) {
    let meta = document.createElement('span');
    meta.className = 'tg-card-meta';
    meta.append(name, buildState(entry, context.inUse));
    card.append(meta);
    return card;
  }
  card.append(name);
  if (context.text) {
    let text = document.createElement('span');
    text.className = 'tg-card-text';
    text.textContent = textOf(entry);
    card.append(text);
  }
  if (!context.sheet) {
    let meta = document.createElement('span');
    meta.className = 'tg-card-meta';
    meta.append(buildState(entry, context.inUse));
    if (context.task) {
      let task = document.createElement('span');
      task.className = 'tg-card-task';
      task.textContent = context.task;
      meta.append(task);
    }
    card.append(meta);
  }
  return card;
}
