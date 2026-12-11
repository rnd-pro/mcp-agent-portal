const STATUS_URL = '/api/tracker-queue/google/status';
const AUTHORIZE_URL = '/api/tracker-queue/google/authorize';
const POLL_INTERVAL_MS = 60_000;

/** @typedef {'hidden' | 'required' | 'authorizing'} TrackerAuthNoticeState */

/**
 * What the notice shows for a Google status answer: nothing while the queue reaches its sheet, the
 * re-authorize action once it lost the sign-in, and a wait message while a browser sign-in is open.
 * @param {{ authorizing?: boolean, queue?: { authRequired?: object | null } } | null} status
 * @returns {TrackerAuthNoticeState}
 */
export function trackerAuthNoticeState(status) {
  if (!status?.queue?.authRequired) return 'hidden';
  return status.authorizing ? 'authorizing' : 'required';
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
}

/**
 * A persistent toast with a "Re-authorize" action, shown while the tracker queue lost its Google sign-in.
 * Polls the backend's Google status; stops quietly when the route is missing or refuses this page (a remote
 * portal client), since only a local page can sign in.
 * @param {object} options
 * @param {(options: object) => HTMLElement} options.showToast shows a symbiote-ui toast (ToastRegion.show)
 * @param {(key: string, params?: object) => string} options.t portal translations (tPortal)
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.intervalMs]
 * @returns {{ check: () => Promise<void>, stop: () => void }}
 */
export function installTrackerAuthNotice(options) {
  let {
    showToast,
    t,
    fetchImpl = globalThis.fetch,
    intervalMs = POLL_INTERVAL_MS,
  } = options;
  let toast = null;
  let timer = null;

  function setMessage(text, busy) {
    toast.querySelector('span').textContent = text;
    toast.querySelector('button').disabled = busy;
  }

  async function reauthorize() {
    setMessage(t('trackerAuth.authorizing'), true);
    try {
      let response = await fetchImpl(AUTHORIZE_URL, {
        method: 'POST',
      });
      let body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
    } catch (error) {
      setMessage(t('trackerAuth.failed', {
        error: error.message,
      }), false);
    }
  }

  function render(state) {
    if (state === 'hidden') {
      toast?.dismiss?.();
      toast = null;
      return;
    }
    if (!toast) {
      toast = showToast({
        variant: 'warning',
        duration: 0,
        content: `<span></span> <button type="button">${escapeHtml(t('trackerAuth.reauthorize'))}</button>`,
      });
      toast.querySelector('button').addEventListener('click', reauthorize);
    }
    if (state === 'authorizing') setMessage(t('trackerAuth.authorizing'), true);
    else setMessage(t('trackerAuth.required'), false);
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  async function check() {
    let response;
    try {
      response = await fetchImpl(STATUS_URL);
    } catch {
      return;
    }
    if (response.status === 403 || response.status === 404) {
      stop();
      return;
    }
    if (!response.ok) return;
    render(trackerAuthNoticeState(await response.json()));
  }

  timer = setInterval(check, intervalMs);
  check();
  return {
    check,
    stop,
  };
}
