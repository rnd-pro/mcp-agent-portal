// Only a removal ends with this text. Records from before `removalRequestedAt` hold no other sign of one.
const REMOVAL_NOT_CONFIRMED = 'the removed link still answers HTTP';

/**
 * @param {any} preview the record of a card, of this or an earlier version
 * @returns {boolean} whether its removal was requested and no publication was confirmed since
 */
export function removalRequested({ removalRequestedAt, state, reason }) {
  return Boolean(removalRequestedAt) || state === 'removing' || (state === 'not_confirmed' && String(reason ?? '').includes(REMOVAL_NOT_CONFIRMED));
}

/**
 * The published design preview of a card, for every place that shows its link. It counts once its link was seen to
 * open, and until its removal is requested, whatever becomes of that.
 * @param {{ metadata?: any }} card
 * @returns {any|null}
 */
export function openPreview(card) {
  let preview = card.metadata?.publication?.preview;
  let isOpen = preview?.link && preview.publishedAt > (preview.removedAt ?? 0)
    && preview.state !== 'removed' && !removalRequested(preview);
  return isOpen ? preview : null;
}
