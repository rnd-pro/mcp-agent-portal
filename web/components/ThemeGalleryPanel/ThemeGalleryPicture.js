import { canApply } from '../../common/theme-gallery-apply.js';
import { label, modePictureUrls, pictureUrl as urlOf } from './ThemeGalleryFacts.js';

const MISSING_CLASS = 'tg-picture-missing';

/**
 * @param {HTMLSpanElement} frame
 */
function showFailed(frame) {
  frame.replaceChildren();
  frame.classList.add(MISSING_CLASS);
  frame.textContent = label('pictureFailed');
}

/**
 * @param {string} url
 * @param {string} alt
 * @param {HTMLSpanElement} frame
 * @returns {HTMLImageElement}
 */
function buildImage(url, alt, frame) {
  let image = document.createElement('img');
  image.alt = alt;
  image.loading = 'lazy';
  image.decoding = 'async';
  image.addEventListener('error', () => showFailed(frame), { once: true });
  image.src = url;
  return image;
}

/**
 * A concept is shown inset in crop marks; a usable look fills the frame.
 * @param {Record<string, any>} entry
 * @param {{ index?: number, alt?: string, mode?: string|null }} context
 * @returns {HTMLSpanElement}
 */
export function buildPicture(entry, context) {
  let frame = document.createElement('span');
  frame.className = `tg-picture ${canApply(entry) ? 'tg-picture-usable' : 'tg-picture-concept'}`;
  let alt = context.alt ?? entry.name;
  let modes = modePictureUrls(entry, context.mode ?? null);
  if (modes.length) {
    let paired = modes.length > 1;
    frame.classList.toggle('tg-picture-pair', paired);
    let lookAlt = label('modePictureAlt', { look: entry.name });
    frame.append(...modes.map(({ url }, index) => buildImage(url, !paired || index === 0 ? lookAlt : '', frame)));
    return frame;
  }
  let url = urlOf(entry, context.index ?? 0);
  if (!url) {
    frame.classList.add(MISSING_CLASS);
    let hint = document.createElement('small');
    hint.textContent = label('noPictureHint');
    frame.append(label('noPicture'), hint);
  } else {
    frame.append(buildImage(url, alt, frame));
  }
  return frame;
}
