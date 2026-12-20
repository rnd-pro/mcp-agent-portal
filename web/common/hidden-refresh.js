/**
 * Background refreshes of a panel in a hidden workspace (a route change elsewhere, window focus, a realtime patch, a
 * heartbeat) wait until the workspace is shown again; the panel then refreshes once. The panel forwards its layout
 * lifecycle: `suspend(context)` from suspendLayout and `resume(context)` from resumeLayout. A layout move suspends and
 * resumes in one task and postpones nothing.
 */

/**
 * @typedef {object} HiddenRefresh
 * @property {() => boolean} postpone true while the panel is hidden: the caller skips its refresh, which runs once on show
 * @property {() => void} done a refresh ran, so nothing is owed
 * @property {(context?: { reason?: string }) => void} suspend
 * @property {(context?: { reason?: string }) => void} resume
 */

/**
 * @param {() => unknown} catchUp the one refresh after a hidden period that skipped at least one
 * @returns {HiddenRefresh}
 */
export function createHiddenRefresh(catchUp) {
  let suspended = false;
  let missed = false;

  return {
    postpone() {
      if (suspended) missed = true;
      return suspended;
    },
    done() {
      missed = false;
    },
    suspend(context = {}) {
      if (context.reason === 'layout-move') return;
      suspended = true;
    },
    resume(context = {}) {
      if (context.reason === 'layout-move' || !suspended) return;
      suspended = false;
      // The route change that shows the workspace can refresh the panel in this same task; then nothing is owed.
      setTimeout(() => {
        if (!missed || suspended) return;
        missed = false;
        catchUp();
      });
    },
  };
}
