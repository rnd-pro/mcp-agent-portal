import { tPortal } from '../../common/localization.js';

const STATUS_ENDPOINT = '/api/tracker-queue/status';
const PAUSE_ENDPOINT = '/api/tracker-queue/pause';
const RESUME_ENDPOINT = '/api/tracker-queue/resume';
const REFRESH_MS = 30_000;

/**
 * @typedef {{
 *   running?: boolean,
 *   authRequired?: { message: string } | null,
 *   watching?: { sourceId: string, owner: string } | null,
 *   lastPoll?: { at: number, error: string | null } | null,
 *   lastClaim?: { at: number, taskIds: string[] } | null,
 *   ownerPause?: { since: number } | null,
 *   displacedWrites?: Array<{ at: number, taskId: string, rowKey: string, columns: string[] }>
 * } | null} TrackerQueueStatus
 */

/**
 * The board badge for the tracker queue that feeds this backend's board, or null when no queue runs here.
 * @param {TrackerQueueStatus} queue
 * @returns {{ label: string, variant: string, title: string } | null}
 */
export function trackerBadge(queue) {
  if (!queue?.running && !queue?.authRequired) return null;
  let { watching, lastPoll, lastClaim, authRequired, ownerPause, displacedWrites = [] } = queue;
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
    ownerPause ? tPortal('workflow.tracker.pausedSince', {
      time: time(ownerPause.since),
    }) : '',
    authRequired?.message || lastPoll?.error || '',
    ...displacedWrites.map(write => tPortal('workflow.tracker.displacedWrite', {
      task: write.taskId,
      row: write.rowKey,
      columns: write.columns.join(', '),
      time: new Date(write.at).toLocaleString(),
    })),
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
      : ownerPause
        ? {
          label: tPortal('workflow.tracker.paused'),
          variant: 'warning',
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
 * The owner's pause control for the tracker queue: the action it performs now, or null when no queue runs here.
 * @param {TrackerQueueStatus} queue
 * @returns {{ endpoint: string, label: string, icon: string } | null}
 */
export function trackerControlState(queue) {
  if (!queue?.running) return null;
  if (queue.ownerPause) {
    return {
      endpoint: RESUME_ENDPOINT,
      label: tPortal('workflow.tracker.resume'),
      icon: 'play_arrow',
    };
  }
  return {
    endpoint: PAUSE_ENDPOINT,
    label: tPortal('workflow.tracker.pause'),
    icon: 'pause',
  };
}

/**
 * Keeps the board's tracker badge and owner pause control in step with the tracker queue status; both are hidden
 * while no queue runs in this backend. A pause or resume click applies its answer at once and reports a failed
 * request through onError.
 * @param {object} view
 * @param {HTMLElement} view.badge
 * @param {HTMLElement & { loading?: boolean, disabled?: boolean }} view.control
 * @param {(message: string) => void} view.onError
 * @returns {() => void} stops the refresh
 */
export function watchTrackerQueue({ badge, control, onError }) {
  let stopped = false;
  let timer = null;
  let current = null;
  let changes = 0;

  let show = (queue) => {
    current = queue;
    let shown = trackerBadge(queue);
    badge.hidden = !shown;
    if (shown) {
      badge.textContent = shown.label;
      badge.setAttribute('variant', shown.variant);
      badge.title = shown.title;
    }
    let action = trackerControlState(queue);
    control.hidden = !action;
    if (action) {
      control.querySelector('.material-symbols-outlined').textContent = action.icon;
      control.title = action.label;
      control.setAttribute('aria-label', action.label);
    }
  };

  let refresh = async () => {
    let started = changes;
    let queue = null;
    try {
      let response = await fetch(STATUS_ENDPOINT);
      if (response.ok) queue = (await response.json()).queue;
    } catch {
      queue = null;
    }
    if (stopped) return;
    if (started === changes) show(queue);
    timer = setTimeout(refresh, REFRESH_MS);
  };

  let toggle = async () => {
    let action = trackerControlState(current);
    if (!action || control.loading) return;
    changes += 1;
    control.loading = true;
    control.disabled = true;
    try {
      let response = await fetch(action.endpoint, {
        method: 'POST',
      });
      let payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.queue) {
        throw new Error(payload?.error ?? tPortal('workflow.tracker.controlFailed', {
          status: response.status,
        }));
      }
      show(payload.queue);
    } catch (error) {
      onError(error.message);
    } finally {
      control.loading = false;
      control.disabled = false;
    }
  };

  control.onclick = toggle;
  refresh();
  return () => {
    stopped = true;
    clearTimeout(timer);
    control.onclick = null;
  };
}
