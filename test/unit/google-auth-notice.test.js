import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { destroy, noteAuthOutcome, queueAuthState, signedIn } from '../../src/node/plugins/tracker-queue/index.js';
import { GoogleAuthRequiredError } from '../../src/node/google-workspace/google-account.js';
import { installGoogleAuthNotice, googleAuthNoticeState } from '../../web/common/google-auth-notice.js';

function fakeToast() {
  let span = {
    textContent: '',
  };
  let button = {
    disabled: false,
    listeners: [],
    addEventListener(type, listener) {
      button.listeners.push(listener);
    },
  };
  let toast = {
    span,
    button,
    dismissed: false,
    querySelector: selector => (selector === 'span' ? span : button),
    dismiss() {
      toast.dismissed = true;
    },
  };
  return toast;
}

function jsonResponse(body, status = 200) {
  return {
    ok: status < 400,
    status,
    json: async () => body,
  };
}

describe('tracker queue Google sign-in loss', () => {
  afterEach(() => destroy());

  it('raises one alert per loss and clears it on a reaching poll or a new sign-in', () => {
    let alerts = [];
    let onAlert = alert => alerts.push(alert);
    let lost = new GoogleAuthRequiredError('The Google sign-in expired or was revoked; sign in again.');

    noteAuthOutcome(lost, onAlert, () => 5);
    noteAuthOutcome(lost, onAlert, () => 6);
    noteAuthOutcome(new Error('network down'), onAlert);

    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].reason, 'google_auth_required');
    assert.deepEqual(queueAuthState().authRequired, {
      since: 5,
      message: lost.message,
    });

    noteAuthOutcome(null, onAlert);
    assert.equal(queueAuthState().authRequired, null);

    noteAuthOutcome(lost, onAlert);
    assert.equal(alerts.length, 2);
    signedIn();
    assert.equal(queueAuthState().authRequired, null);
  });

  it('maps the status answer to the notice state', () => {
    assert.equal(googleAuthNoticeState(null), 'hidden');
    assert.equal(googleAuthNoticeState({
      queue: {
        authRequired: null,
      },
    }), 'hidden');
    assert.equal(googleAuthNoticeState({
      queue: {
        authRequired: {
          since: 1,
        },
      },
    }), 'required');
    assert.equal(googleAuthNoticeState({
      authorizing: true,
      queue: {
        authRequired: {
          since: 1,
        },
      },
    }), 'authorizing');
    assert.equal(googleAuthNoticeState({
      lostReason: 'expired',
    }), 'required');
    assert.equal(googleAuthNoticeState({
      lastError: {
        reason: 'token_refused',
      },
    }), 'required');
  });

  it('shows a Re-authorize action that starts the sign-in, and hides once the queue reaches its sheet', async () => {
    let status = {
      authorizing: false,
      queue: {
        authRequired: {
          since: 1,
        },
      },
    };
    let requests = [];
    let toasts = [];
    let notice = installGoogleAuthNotice({
      fetchImpl: async (url, init = {}) => {
        requests.push(`${init.method ?? 'GET'} ${url}`);
        if (init.method === 'POST') {
          status.authorizing = true;
          return jsonResponse({
            authorizing: true,
          });
        }
        return jsonResponse(status);
      },
      showToast: options => {
        let toast = fakeToast();
        toast.options = options;
        toasts.push(toast);
        return toast;
      },
      t: key => key,
      intervalMs: 60_000,
    });

    await notice.check();
    assert.equal(toasts.length, 1);
    let [toast] = toasts;
    assert.equal(toast.options.duration, 0);
    assert.match(toast.options.content, /googleAuth\.reauthorize/);
    assert.equal(toast.span.textContent, 'googleAuth.required');

    await toast.button.listeners[0]();
    assert.ok(requests.includes('POST /api/google-workspace/authorize'));
    assert.equal(toast.span.textContent, 'googleAuth.authorizing');
    assert.equal(toast.button.disabled, true);

    status.authorizing = false;
    status.queue.authRequired = null;
    await notice.check();
    assert.equal(toast.dismissed, true);
    assert.equal(toasts.length, 1);
    notice.stop();
  });

  it('shows why a re-authorization did not start', async () => {
    let toasts = [];
    let notice = installGoogleAuthNotice({
      fetchImpl: async (url, init = {}) => (init.method === 'POST'
        ? jsonResponse({
          error: 'No Google OAuth client file.',
        }, 409)
        : jsonResponse({
          queue: {
            authRequired: {
              since: 1,
            },
          },
        })),
      showToast: () => {
        let toast = fakeToast();
        toasts.push(toast);
        return toast;
      },
      t: (key, params) => (params ? `${key}: ${params.error}` : key),
    });

    await notice.check();
    await toasts[0].button.listeners[0]();

    assert.equal(toasts[0].span.textContent, 'googleAuth.failed: No Google OAuth client file.');
    assert.equal(toasts[0].button.disabled, false);
    notice.stop();
  });

  it('stops polling where the sign-in routes refuse the page', async () => {
    let calls = 0;
    let notice = installGoogleAuthNotice({
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({
          error: 'local portal page or loopback client required',
        }, 403);
      },
      showToast: () => assert.fail('no toast for a refused page'),
      t: key => key,
      intervalMs: 5,
    });
    await notice.check();
    await new Promise(resolve => setTimeout(resolve, 30));

    assert.ok(calls <= 2);
  });
});
