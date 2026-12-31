import { tPortal } from '../common/localization.js';
import '../panels/RuntimeControl/desktop-release-locales.js';
import {
  deferDesktopHandover,
  DevelopmentRequestError,
  discoverDevelopment,
  displayVersion,
  fetchDesktopUpdateStatus,
  formatHandoverContext,
  planDesktopHandover,
  readDesktopCommand,
  displayCommit,
  errorKey,
  outcomeKey,
  stageDevelopment,
  startDesktopHandover,
  startedOutcome,
} from '../services/runtime-continuity.js';
import { notifyDesktopUpdateChanged, onDesktopUpdateChanged } from '../services/desktop-update-events.js';
import { stateSync } from '../state-sync.js';

const POLL_INTERVAL_MS = 5 * 60_000;
const STARTED_POLL_MS = 3000;

/**
 * Bind the topbar version menu, manual update check, and confirmation popover.
 * @param {HTMLDetailsElement|null|undefined} panel
 * @returns {() => void}
 */
export function bindDesktopUpdateControl(panel) {
  if (!panel || !globalThis.location?.protocol?.startsWith('http')) return () => {};

  let iconEl = /** @type {HTMLElement} */ (panel.querySelector('[data-update-icon]'));
  let badgeEl = /** @type {HTMLElement} */ (panel.querySelector('[data-update-badge]'));
  let titleEl = /** @type {HTMLElement} */ (panel.querySelector('[data-update-title]'));
  let metaEl = /** @type {HTMLElement} */ (panel.querySelector('[data-update-meta]'));
  let checkedEl = /** @type {HTMLElement} */ (panel.querySelector('[data-update-checked]'));
  let warningEl = /** @type {HTMLElement} */ (panel.querySelector('[data-update-warning]'));
  let notesEl = /** @type {HTMLElement} */ (panel.querySelector('[data-update-notes]'));
  let statusEl = /** @type {HTMLElement} */ (panel.querySelector('[data-update-status]'));
  let errorEl = /** @type {HTMLElement} */ (panel.querySelector('[data-update-error]'));
  let checkBtn = /** @type {HTMLElement & { disabled: boolean }} */ (panel.querySelector('[data-action="check"]'));
  let prepareBtn = /** @type {HTMLElement & { disabled: boolean }} */ (panel.querySelector('[data-action="prepare"]'));
  let installBtn = /** @type {HTMLElement & { disabled: boolean }} */ (panel.querySelector('[data-action="install"]'));
  let deferBtn = /** @type {HTMLElement & { disabled: boolean }} */ (panel.querySelector('[data-action="defer"]'));
  let retryBtn = /** @type {HTMLElement & { disabled: boolean }} */ (panel.querySelector('[data-action="retry"]'));
  let runtimeLink = /** @type {HTMLAnchorElement} */ (panel.querySelector('[data-action="open-runtime"]'));

  checkBtn.querySelector('[data-label]').textContent = tPortal('desktopRelease.checkNow');
  prepareBtn.querySelector('[data-label]').textContent = tPortal('desktopRelease.prepare');
  installBtn.querySelector('[data-label]').textContent = tPortal('desktopRelease.install');
  deferBtn.querySelector('[data-label]').textContent = tPortal('desktopRelease.defer');
  runtimeLink.textContent = tPortal('desktopRelease.openRuntime');

  /** @type {import('../services/runtime-continuity.js').DesktopUpdateStatus|null} */
  let state = null;
  /** @type {import('../services/runtime-continuity.js').DesktopCandidate|null} */
  let candidate = null;
  /** @type {import('../services/runtime-continuity.js').DesktopPreview|null} */
  let preview = null;
  let commandId = '';
  let deferredDigest = '';
  let busy = false;
  let pending = false;
  /** Handover id of the command this menu started; empty when none is open. */
  let startedId = '';
  let statusText = '';
  let errorText = '';
  /** Error text of the last failed status read, empty after a successful one. */
  let statusErrorText = '';
  /** @type {(() => Promise<void>)|null} */
  let statusRetry = null;
  /** @type {(() => Promise<void>)|null} */
  let retryAction = null;
  let statusSeq = 0;
  /** @type {ReturnType<typeof setInterval>|null} */
  let watch = null;
  let disposed = false;

  function clearPreview() {
    preview = null;
    commandId = '';
  }

  function startWatch() {
    stopWatch();
    watch = setInterval(refresh, STARTED_POLL_MS);
  }

  function stopWatch() {
    if (watch) clearInterval(watch);
    watch = null;
  }

  function render() {
    if (disposed) return;
    let unknown = tPortal('desktopRelease.unknownValue');
    let version = displayVersion(state?.identity?.version, '');
    let displayVer = displayVersion(version, unknown);
    let offer = state?.offer ?? null;
    let highlightOffer = Boolean((offer && offer.digest !== deferredDigest) || preview || pending || startedId);
    let visible = Boolean(state?.identity || highlightOffer || statusErrorText);
    panel.hidden = !visible;
    if (!visible) {
      panel.open = false;
      return;
    }

    let active = candidate ?? offer;
    panel.dataset.state = highlightOffer ? 'available' : 'current';
    iconEl.textContent = highlightOffer ? 'system_update' : 'info';

    let badgeText = highlightOffer && active
      ? tPortal('desktopRelease.badge', { version: displayVersion(active.version, unknown) })
      : (version
        ? tPortal('desktopRelease.versionBadge', { version })
        : tPortal('desktopRelease.versionBadgeUnknown'));
    badgeEl.textContent = badgeText;
    panel.querySelector('summary')?.setAttribute('aria-label', badgeText);

    titleEl.textContent = active
      ? tPortal('desktopRelease.availableTitle', { version: displayVersion(active.version, unknown) })
      : (version
        ? tPortal('desktopRelease.versionTitle', { version })
        : tPortal('desktopRelease.versionTitleUnknown'));

    let metaParts = [];
    if (state?.identity) {
      metaParts.push(tPortal('desktopRelease.currentBuild', {
        version: displayVer,
        commit: displayCommit(state.identity.commit, unknown),
      }));
      let agentPool = state.identity.agentPool;
      metaParts.push(agentPool?.source === 'configured'
        ? tPortal('desktopRelease.currentAgentPoolConfigured')
        : tPortal('desktopRelease.currentAgentPool', {
          version: displayVersion(agentPool?.version, unknown),
          commit: displayCommit(agentPool?.commit, unknown),
        }));
    }
    if (active) {
      metaParts.push(tPortal('desktopRelease.candidateBuild', {
        version: displayVersion(active.version, unknown),
        commit: displayCommit(active.commit, unknown),
      }));
    } else if (state) {
      metaParts.push(tPortal(state.managed ? 'desktopRelease.managedMode' : 'desktopRelease.unmanagedMode'));
    }
    let handoverNote = formatHandoverContext(state?.handover, state?.identity, tPortal);
    if (handoverNote) metaParts.push(handoverNote);
    metaEl.textContent = metaParts.join(' · ');

    let checkedParts = [];
    if (state?.checkedAt) {
      checkedParts.push(tPortal('desktopRelease.lastChecked', {
        time: new Date(state.checkedAt).toLocaleTimeString(),
      }));
    } else {
      checkedParts.push(tPortal('desktopRelease.neverChecked'));
    }
    if (active && state) {
      checkedParts.push(tPortal(state.managed ? 'desktopRelease.managedMode' : 'desktopRelease.unmanagedMode'));
    }
    checkedEl.textContent = checkedParts.join(' · ');

    notesEl.textContent = active?.notes || '';
    notesEl.hidden = !active?.notes;

    let warnings = [];
    if (state && !state.managed) {
      warnings.push(tPortal(state.unmanagedReason === 'unsupported_platform'
        ? 'desktopRelease.unsupportedPlatform'
        : 'desktopRelease.unmanagedHint'));
    }
    if (state && !state.trusted) warnings.push(tPortal('desktopRelease.trustMissing'));
    if (state?.error === 'rate_limited') warnings.push(tPortal('desktopRelease.rateLimited'));
    else if (state?.error === 'check_failed' && !errorText) warnings.push(tPortal('desktopRelease.checkError'));
    let warning = warnings.join(' ');
    warningEl.textContent = warning;
    warningEl.hidden = !warning;

    statusEl.textContent = statusText;
    errorEl.textContent = errorText;
    errorEl.hidden = !errorText;

    let idle = !busy && !pending && !startedId;
    let hasPreview = Boolean(preview);
    let statusUnknown = Boolean(statusErrorText);
    checkBtn.hidden = hasPreview || pending || Boolean(startedId);
    checkBtn.disabled = !idle;
    prepareBtn.hidden = !offer || hasPreview || pending || Boolean(startedId);
    prepareBtn.disabled = !idle || statusUnknown || !state?.managed || !offer;
    installBtn.hidden = !hasPreview || Boolean(startedId);
    installBtn.disabled = !idle || statusUnknown || !hasPreview;
    deferBtn.hidden = !hasPreview || Boolean(startedId);
    deferBtn.disabled = !idle || !hasPreview;
    retryBtn.hidden = !retryAction || busy;
    retryBtn.disabled = busy;
    retryBtn.querySelector('[data-label]').textContent = tPortal(pending ? 'desktopRelease.check' : 'desktopRelease.retry');
  }

  /**
   * @param {() => Promise<void>} operation
   * @param {() => Promise<void>} [onRetry]
   */
  async function perform(operation, onRetry = operation) {
    if (busy || disposed) return;
    busy = true;
    errorText = '';
    retryAction = null;
    render();
    try {
      await operation();
    } catch (error) {
      statusText = '';
      let coded = errorKey(/** @type {any} */ (error)?.code);
      errorText = coded
        ? tPortal(coded)
        : error instanceof DevelopmentRequestError
          ? tPortal(error.message === 'discover' ? 'desktopRelease.checkFailed' : 'desktopRelease.downloadFailed')
          : (error instanceof Error ? error.message : String(error));
      if (coded) {
        pending = false;
        clearPreview();
      } else {
        retryAction = onRetry;
      }
    } finally {
      busy = false;
      render();
    }
  }

  function confirmStarted(result) {
    if (!result.ok || !result.id) throw new Error(tPortal('desktopRelease.unconfirmed'));
    pending = false;
    startedId = result.id;
    clearPreview();
    statusText = tPortal('desktopRelease.started', { id: result.id });
    startWatch();
    notifyDesktopUpdateChanged();
  }

  async function checkCommand() {
    if (!preview) return;
    let result = await readDesktopCommand({
      previewId: preview.previewId,
      commandId,
    });
    if (result.state) {
      pending = false;
      clearPreview();
      let messages = {
        not_started: 'desktopRelease.notStarted',
        failed: 'desktopRelease.failed',
        unknown: 'desktopRelease.unknown',
      };
      statusText = tPortal(messages[result.state] || 'desktopRelease.unknown');
      let coded = errorKey(result.code);
      if (coded) errorText = tPortal(coded);
      else if (result.reason) errorText = result.reason;
      return;
    }
    confirmStarted(result);
  }

  checkBtn.onclick = () => {
    perform(async () => {
      clearPreview();
      candidate = null;
      deferredDigest = '';
      statusText = tPortal('desktopRelease.checking');
      render();
      let { candidate: found } = await discoverDevelopment();
      let next = await fetchDesktopUpdateStatus().catch(error => {
        readFailed(error);
        return null;
      });
      if (next) {
        clearStatusError();
        state = next;
      } else if (state) {
        state = { ...state, offer: found, checkedAt: Date.now(), error: null };
      }
      statusText = found
        ? tPortal('desktopRelease.available', {
          version: displayVersion(found.version, tPortal('desktopRelease.unknownValue')),
          commit: displayCommit(found.commit, tPortal('desktopRelease.unknownValue')),
        })
        : tPortal('desktopRelease.upToDate');
      notifyDesktopUpdateChanged();
    });
  };

  prepareBtn.onclick = () => {
    let offer = state?.offer;
    if (!offer || !state?.managed) return;
    perform(async () => {
      clearPreview();
      candidate = null;
      statusText = tPortal('desktopRelease.preparing');
      render();
      let staged = await stageDevelopment(offer);
      candidate = staged.candidate;
      let planned = await planDesktopHandover({ digest: candidate.digest });
      candidate = planned.candidate;
      preview = planned;
      commandId = globalThis.crypto.randomUUID();
      statusText = tPortal(planned.plan.snapshotId ? 'desktopRelease.readySnapshot' : 'desktopRelease.ready', {
        generation: planned.plan.generation,
        snapshot: planned.plan.snapshotId || '-',
      });
    });
  };

  installBtn.onclick = () => {
    if (!preview || !candidate) return;
    let activeCandidate = candidate;
    let activePreview = preview;
    perform(async () => {
      pending = true;
      let result = await startDesktopHandover({
        digest: activeCandidate.digest,
        commit: activeCandidate.commit,
        version: activeCandidate.version,
        previewId: activePreview.previewId,
        snapshotId: activePreview.plan.snapshotId,
        commandId,
      });
      confirmStarted(result);
    }, () => checkCommand());
  };

  deferBtn.onclick = () => {
    if (!preview) return;
    let activePreview = preview;
    let activeDigest = candidate?.digest ?? state?.offer?.digest ?? '';
    perform(async () => {
      await deferDesktopHandover({ previewId: activePreview.previewId });
      clearPreview();
      candidate = null;
      deferredDigest = activeDigest;
      statusText = tPortal('desktopRelease.deferred');
      panel.open = false;
      notifyDesktopUpdateChanged();
    });
  };

  retryBtn.onclick = () => {
    if (retryAction) perform(retryAction);
  };

  runtimeLink.onclick = () => {
    panel.open = false;
  };

  panel.onkeydown = event => {
    if (event.key === 'Escape') {
      panel.open = false;
      /** @type {HTMLElement|null} */ (panel.querySelector('summary'))?.focus();
    }
  };

  let close = event => {
    if (panel.open && !panel.contains(/** @type {Node} */ (event.target))) panel.open = false;
  };
  document.addEventListener('pointerdown', close);

  function clearStatusError() {
    if (!statusErrorText) return;
    if (errorText === statusErrorText) errorText = '';
    statusErrorText = '';
    if (retryAction && retryAction === statusRetry) retryAction = null;
    statusRetry = null;
  }

  /** @param {unknown} error */
  function readFailed(error) {
    if (startedId) return;
    statusErrorText = tPortal('desktopRelease.statusFailed', {
      message: error instanceof Error ? error.message : String(error),
    });
    errorText = statusErrorText;
    statusRetry = refresh;
    if (!retryAction) retryAction = statusRetry;
  }

  /** @param {import('../services/runtime-continuity.js').DesktopUpdateStatus} next */
  function applyStatus(next) {
    let outcome = startedOutcome(next.handover, startedId);
    let prevDigest = state?.offer?.digest ?? '';
    let nextDigest = next?.offer?.digest ?? '';
    clearStatusError();
    if (nextDigest && nextDigest !== prevDigest && !busy && !pending && !startedId) {
      clearPreview();
      candidate = null;
      statusText = '';
      errorText = '';
      retryAction = null;
    }
    state = next;
    if (outcome) {
      stopWatch();
      startedId = '';
      candidate = null;
      clearPreview();
      statusText = tPortal(outcomeKey(outcome), {
        version: displayVersion(next.identity?.version, tPortal('desktopRelease.unknownValue')),
      });
    }
  }

  async function refresh() {
    if (disposed) return;
    let seq = ++statusSeq;
    try {
      let next = await fetchDesktopUpdateStatus();
      if (disposed || seq !== statusSeq) return;
      applyStatus(next);
    } catch (error) {
      if (disposed || seq !== statusSeq) return;
      readFailed(error);
    }
    render();
  }

  let timer = setInterval(refresh, POLL_INTERVAL_MS);
  let offChanged = onDesktopUpdateChanged(() => refresh());
  let initial = true;
  let offStatus = stateSync.onStatus(status => {
    if (status === 'open' && !initial) refresh();
  });
  initial = false;
  refresh();

  return () => {
    disposed = true;
    stopWatch();
    clearInterval(timer);
    offChanged();
    offStatus();
    document.removeEventListener('pointerdown', close);
    checkBtn.onclick = null;
    prepareBtn.onclick = null;
    installBtn.onclick = null;
    deferBtn.onclick = null;
    retryBtn.onclick = null;
    runtimeLink.onclick = null;
    panel.onkeydown = null;
  };
}
