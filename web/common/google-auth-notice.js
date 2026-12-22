const STATUS_URL = '/api/google-workspace/status';
const AUTHORIZE_URL = '/api/google-workspace/authorize';
const POLL_INTERVAL_MS = 60_000;

/** @typedef {'hidden' | 'required' | 'authorizing'} GoogleAuthNoticeState */

/**
 * @typedef {object} GoogleAuthNoticeStatus
 * @property {'oauth' | 'service-account'} [method] a service account reconnects without a browser
 * @property {boolean} [authorizing] a browser sign-in is open, or a service account is reconnecting
 * @property {string | null} [lostReason] the sign-in stopped working (expired, revoked)
 * @property {{ reason?: string | null } | null} [lastError] Google refused the token or a scope
 * @property {{ authRequired?: object | null }} [queue] the task queue lost its access
 */

/**
 * What the notice shows for a Google Workspace status answer: nothing while the sign-in works (or was never
 * set up: the first sign-in happens in Settings), the re-authorize action once it was lost, and a wait message
 * while a browser sign-in is open.
 * @param {GoogleAuthNoticeStatus | null} status
 * @returns {GoogleAuthNoticeState}
 */
export function googleAuthNoticeState(status) {
  let lost = status?.lostReason || status?.lastError || status?.queue?.authRequired;
  if (!lost) return 'hidden';
  return status.authorizing ? 'authorizing' : 'required';
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
}

/**
 * A persistent toast with a "Re-authorize" action, shown while the Google Workspace sign-in is lost (the task
 * queue and agents then cannot reach Google). Polls the backend's Google Workspace status; stops quietly when the route is missing or refuses this page (a remote
 * portal client), since only a local page can sign in.
 * @param {object} options
 * @param {(options: object) => HTMLElement} options.showToast shows a symbiote-ui toast (ToastRegion.show)
 * @param {(key: string, params?: object) => string} options.t portal translations (tPortal)
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.intervalMs]
 * @returns {{ check: () => Promise<void>, stop: () => void }}
 */
export function installGoogleAuthNotice(options) {
  let {
    showToast,
    t,
    fetchImpl = globalThis.fetch,
    intervalMs = POLL_INTERVAL_MS,
  } = options;
  let toast = null;
  let timer = null;
  let serviceAccount = false;

  function setMessage(text, busy) {
    toast.querySelector('span').textContent = text;
    toast.querySelector('sn-button').disabled = busy;
  }

  async function reauthorize() {
    setMessage(t(serviceAccount ? 'googleAuth.reconnecting' : 'googleAuth.authorizing'), true);
    try {
      let response = await fetchImpl(AUTHORIZE_URL, {
        method: 'POST',
      });
      let body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
    } catch (error) {
      setMessage(t('googleAuth.failed', {
        error: error.message,
      }), false);
      return;
    }
    // A service account reconnects within the request; show the outcome now instead of at the next poll.
    if (serviceAccount) await check();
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
        content: `<span></span> <sn-button size="sm">${escapeHtml(t(serviceAccount ? 'googleAuth.reconnect' : 'googleAuth.reauthorize'))}</sn-button>`,
      });
      toast.querySelector('sn-button').addEventListener('click', reauthorize);
    }
    if (state === 'authorizing') setMessage(t(serviceAccount ? 'googleAuth.reconnecting' : 'googleAuth.authorizing'), true);
    else setMessage(t(serviceAccount ? 'googleAuth.serviceAccountRequired' : 'googleAuth.required'), false);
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
    let status = await response.json();
    serviceAccount = status?.method === 'service-account';
    render(googleAuthNoticeState(status));
  }

  timer = setInterval(check, intervalMs);
  check();
  return {
    check,
    stop,
  };
}
