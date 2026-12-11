import { tPortal } from '../../common/localization.js';

const STATUS_ENDPOINT = '/api/tracker-queue/status';
const REFRESH_MS = 30_000;

/**
 * The board badge for the tracker queue that feeds this backend's board, or null when no queue runs here.
 * @param {{ running?: boolean, authRequired?: { message: string } | null, watching?: { sourceId: string, owner: string } | null, lastPoll?: { at: number, error: string | null } | null, lastClaim?: { at: number, taskIds: string[] } | null } | null} queue
 * @returns {{ label: string, variant: string, title: string } | null}
 */
export function trackerBadge(queue) {
  if (!queue?.running && !queue?.authRequired) return null;
  let { watching, lastPoll, lastClaim, authRequired } = queue;
  let time = (at) => new Date(at).toLocaleTimeString();
  let details = [
    watching ? tPortal('workflow.tracker.source', {
      source: watching.sourceId,
      owner: watching.owner,
    }) : '',
    lastPoll ? tPortal('workflow.tracker.lastPoll', {
      time: time(lastPoll.at),
    }) : tPortal('workflow.tracker.notPolled'),
    lastClaim ? tPortal('workflow.tracker.lastClaim', {
      tasks: lastClaim.taskIds.join(', '),
      time: time(lastClaim.at),
    }) : '',
    authRequired?.message || lastPoll?.error || '',
  ].filter(Boolean);
  let state = authRequired
    ? {
      label: tPortal('workflow.tracker.signIn'),
      variant: 'warning',
    }
    : lastPoll?.error
      ? {
        label: tPortal('workflow.tracker.failed'),
        variant: 'error',
      }
      : {
        label: tPortal('workflow.tracker.watching'),
        variant: 'neutral',
      };
  return {
    ...state,
    title: details.join('\n'),
  };
}

/**
 * Keeps a board badge in step with the tracker queue status; hidden while no queue runs in this backend.
 * @param {HTMLElement} badge
 * @returns {() => void} stops the refresh
 */
export function watchTrackerQueue(badge) {
  let stopped = false;
  let timer = null;
  let refresh = async () => {
    let shown = null;
    try {
      let response = await fetch(STATUS_ENDPOINT);
      if (response.ok) shown = trackerBadge((await response.json()).queue);
    } catch {
      shown = null;
    }
    if (stopped) return;
    badge.hidden = !shown;
    if (shown) {
      badge.textContent = shown.label;
      badge.setAttribute('variant', shown.variant);
      badge.title = shown.title;
    }
    timer = setTimeout(refresh, REFRESH_MS);
  };
  refresh();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
