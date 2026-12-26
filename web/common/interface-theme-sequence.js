// Start and return sequences of an interface theme. Free of DOM and network details: every effect is injected, so the
// decisions can be tested in Node. A failure keeps its reason; the result is always the standard interface, and only
// the own attempt is abandoned.

/**
 * @typedef {{ id: string, status: string, reason?: string|null, packageDigest?: string|null, files?: { entry: string, styles: string[], defaultTrees: Record<string, string> } }} ThemeStatus
 * @typedef {{ selected: { themeId: string }|null, selectedStatus: ThemeStatus|null, attempt: { themeId: string }|null }} ThemeSelection
 * @typedef {{ ok: boolean, reason?: string, attemptId?: string }} StepResult
 * @typedef {{ state: 'standard'|'theme', reason: string|null, themeId?: string, saved?: boolean } & Record<string, unknown>} ThemeOutcome
 * @typedef {{
 *   beginAttempt: (themeId: string, packageDigest: string) => Promise<StepResult>,
 *   confirmAttempt: (attemptId: string) => Promise<StepResult>,
 *   abandonAttempt: (attemptId: string) => Promise<StepResult>,
 *   returnToStandard: () => Promise<StepResult>,
 *   load: (status: ThemeStatus) => Promise<unknown>,
 *   mount: (loaded: unknown, status: ThemeStatus) => void | Promise<void>,
 *   cleanup: () => void,
 *   timeoutMs: number,
 *   schedule: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>,
 *   cancel: (handle: ReturnType<typeof setTimeout>) => void,
 * }} ThemeSequenceDeps
 */

/**
 * @param {string|null} reason
 * @param {Record<string, unknown>} [extra]
 * @returns {ThemeOutcome}
 */
function standard(reason, extra = {}) {
  return { state: 'standard', reason, ...extra };
}

/**
 * Loads and mounts within the time limit. The first outcome decides: the time limit, the owner's return, or a finished
 * load. A load that finishes after the limit or the return is not mounted (run.abandoned is set before any cleanup).
 * @param {ThemeStatus} status
 * @param {ThemeSequenceDeps} deps
 * @param {ThemeRun} run
 * @returns {Promise<{ ok: boolean, reason?: string, detail?: string }>}
 */
async function loadWithTimeout(status, deps, run) {
  let loading = (async () => {
    try {
      let loaded = await deps.load(status);
      if (run.abandoned) return { ok: false, reason: 'late-finish' };
      await deps.mount(loaded, status);
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: 'theme-start-failed', detail: error.message };
    }
  })();
  let timer = null;
  let timeout = new Promise((resolve) => {
    timer = deps.schedule(() => resolve({ ok: false, reason: 'theme-timeout' }), deps.timeoutMs);
  });
  let returned = run.returnedSignal.then(() => ({ ok: false, reason: 'returned' }));
  let outcome = await Promise.race([loading, timeout, returned]);
  deps.cancel(timer);
  if (!outcome.ok) run.abandoned = true;
  return outcome;
}

/**
 * A run record of one start. `returnedSignal` resolves when the owner returns to the standard interface, so a start
 * that is waiting for a theme ends at once instead of at the time limit. Create it with newThemeRun() and mark a
 * return with markReturned() only.
 * @typedef {{ abandoned: boolean, returned: boolean, returnedSignal: Promise<void>, wake: () => void }} ThemeRun
 */

/**
 * @returns {ThemeRun}
 */
export function newThemeRun() {
  let wake = () => {};
  /** @type {Promise<void>} */
  let returnedSignal = new Promise((resolve) => {
    wake = resolve;
  });
  return { abandoned: false, returned: false, returnedSignal, wake };
}

/**
 * Records the owner's return on a run: it is abandoned and returned, and a load still waiting ends at once.
 * @param {ThemeRun} run
 * @returns {void}
 */
export function markReturned(run) {
  run.abandoned = true;
  run.returned = true;
  run.wake();
}

/**
 * Ends a start that failed or was returned: the theme is removed unless the owner already returned, and the own
 * attempt is abandoned.
 * @param {string} attemptId
 * @param {string} reason
 * @param {Record<string, unknown>} extra
 * @param {ThemeSequenceDeps} deps
 * @param {ThemeRun} run
 * @returns {Promise<ThemeOutcome>}
 */
async function failStart(attemptId, reason, extra, deps, run) {
  run.abandoned = true;
  if (!run.returned) deps.cleanup();
  let abandon = await deps.abandonAttempt(attemptId);
  return standard(reason, { ...extra, abandoned: abandon.ok });
}

/**
 * Starts the selected theme or returns the standard interface with the reason. A theme is never joined when another
 * start is open; an open attempt at page start is left for the owner to clear. The caller owns `run`, so a return
 * made while this start is still loading can mark it; a returned run neither mounts nor cleans up after itself.
 * @param {ThemeSelection} selection
 * @param {ThemeSequenceDeps} deps
 * @param {ThemeRun} [run]
 * @returns {Promise<ThemeOutcome>}
 */
export async function startThemeSequence(selection, deps, run = newThemeRun()) {
  if (!selection.selected) return standard(null);
  if (selection.attempt) return standard('start-already-open');
  let status = selection.selectedStatus;
  if (!status || status.status !== 'available') return standard(status?.reason ?? 'theme-unavailable');
  let begin = await deps.beginAttempt(status.id, status.packageDigest ?? '');
  if (!begin.ok || !begin.attemptId) return standard(begin.reason ?? 'attempt-refused');
  let attemptId = begin.attemptId;
  if (run.abandoned) return failStart(attemptId, 'returned', { themeId: status.id }, deps, run);
  let outcome = await loadWithTimeout(status, deps, run);
  if (!outcome.ok) return failStart(attemptId, outcome.reason, { themeId: status.id, detail: outcome.detail }, deps, run);
  let confirm = await deps.confirmAttempt(attemptId);
  if (!confirm.ok) return failStart(attemptId, 'confirm-refused', { themeId: status.id }, deps, run);
  return { state: 'theme', reason: null, themeId: status.id };
}

/**
 * Removes the theme from the page first, so the way back does not depend on whether the server call succeeds.
 * @param {Pick<ThemeSequenceDeps, 'cleanup'|'returnToStandard'>} deps
 * @param {string|null} [reason]
 * @returns {Promise<ThemeOutcome>}
 */
export async function returnToStandardSequence(deps, reason = null) {
  deps.cleanup();
  let saved = await deps.returnToStandard();
  return standard(saved.ok ? reason : 'return-not-saved', { saved: saved.ok });
}
