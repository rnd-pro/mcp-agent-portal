import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ISOLATION_ENV,
} from '../../packages/agent-pool-mcp/src/isolation/path-guard.js';
import {
  createDesktopUpdateMonitor,
} from '../../src/node/runtime-continuity/desktop-update-monitor.js';
import {
  DevelopmentRateLimitError,
  developmentReleases,
} from '../../src/node/runtime-continuity/development-releases.js';
import { DESKTOP_RELEASE_MESSAGES } from '../../web/panels/RuntimeControl/desktop-release-locales.js';

const DIGEST_A = 'a'.repeat(64);
const COMMIT_A = '1'.repeat(40);
const OFFER_A = {
  version: '1.0.0-alpha.9',
  commit: COMMIT_A,
  digest: DIGEST_A,
  notes: 'Antigravity release',
};

describe('desktop update monitor and ETag discovery', () => {
  let tmpDir;
  let originalFetch;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-update-monitor-'));
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('sends If-None-Match ETag on page 1 and handles 304 Not Modified without consuming rate limit', async () => {
    let seenHeaders = [];
    let call = 0;
    globalThis.fetch = async (_url, init = {}) => {
      call++;
      seenHeaders.push(init.headers);
      if (call === 1) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { etag: 'W/"rel-etag-1"' },
        });
      }
      return new Response(null, {
        status: 304,
        headers: { etag: 'W/"rel-etag-1"' },
      });
    };

    let first = await developmentReleases('1.0.0-alpha.8');
    assert.equal(first.notModified, false);
    assert.equal(first.etag, 'W/"rel-etag-1"');
    assert.equal(seenHeaders[0]['If-None-Match'], undefined);

    let second = await developmentReleases('1.0.0-alpha.8', { etag: first.etag });
    assert.equal(second.notModified, true);
    assert.equal(second.etag, 'W/"rel-etag-1"');
    assert.deepEqual(second.releases, []);
    assert.equal(seenHeaders[1]['If-None-Match'], 'W/"rel-etag-1"');
  });

  it('throws DevelopmentRateLimitError with reset timestamp on GitHub 403/429 rate limits', async () => {
    globalThis.fetch = async () => new Response('rate limit exceeded', {
      status: 403,
      headers: {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': '1900000000',
      },
    });

    await assert.rejects(
      () => developmentReleases('1.0.0-alpha.8'),
      error => error instanceof DevelopmentRateLimitError && error.resetAt === 1900000000 * 1000,
    );
  });

  it('disables background checks in isolation mode and when explicitly disabled', async () => {
    let calls = 0;
    for (let env of [
      { [ISOLATION_ENV.marker]: '1', PORTAL_DESKTOP_MANAGED: '1' },
      { PORTAL_DESKTOP_AUTO_CHECK: '0', PORTAL_DESKTOP_MANAGED: '1' },
    ]) {
      let monitor = createDesktopUpdateMonitor({
        stateDir: tmpDir,
        platform: 'darwin',
        env,
        trustFingerprint: () => 'fp-1',
        identity: () => ({ version: '1.0.0-alpha.8', commit: '0'.repeat(40) }),
        discover: async () => {
          calls++;
          return { candidate: OFFER_A, etag: 'W/"1"', notModified: false };
        },
        initialDelayMs: 5,
        intervalMs: 5,
      });
      assert.equal(monitor.status().autoCheckEnabled, false);
      assert.equal(monitor.status().managed, true);
      monitor.start();
      await monitor.check({ background: true });
      monitor.stop();
    }
    assert.equal(calls, 0);
  });

  it('reuses cached ETag across background checks, invalidates on trust key change, and backs off on rate limit', async () => {
    let nowMs = 1_000_000;
    let fingerprint = 'fp-1';
    let requests = [];
    let mode = 'offer';

    let monitor = createDesktopUpdateMonitor({
      stateDir: tmpDir,
      platform: 'darwin',
      env: { PORTAL_DESKTOP_MANAGED: '0' },
      trustFingerprint: () => fingerprint,
      identity: () => ({ version: '1.0.0-alpha.8', commit: '0'.repeat(40) }),
      now: () => nowMs,
      rateLimitBackoffMs: 60_000,
      discover: async (_stateDir, opts) => {
        requests.push({ ...opts });
        if (mode === 'rate_limit') throw new DevelopmentRateLimitError(nowMs + 120_000);
        if (mode === 'not_modified') return { candidate: opts.previousOffer, etag: opts.etag, notModified: true };
        return { candidate: OFFER_A, etag: 'W/"etag-a"', notModified: false };
      },
    });

    assert.equal(monitor.status().managed, false);
    assert.equal(monitor.status().unmanagedReason, 'not_managed_bundle');

    await monitor.check({ background: true });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].etag, null);
    assert.deepEqual(monitor.status().offer, OFFER_A);
    assert.equal(monitor.status().checkedAt, nowMs);

    mode = 'not_modified';
    nowMs += 10_000;
    await monitor.check({ background: true });
    assert.equal(requests[1].etag, 'W/"etag-a"');
    assert.deepEqual(requests[1].previousOffer, OFFER_A);
    assert.deepEqual(monitor.status().offer, OFFER_A);

    // Trust key rotation invalidates cached ETag and offer.
    fingerprint = 'fp-2';
    mode = 'offer';
    assert.equal(monitor.status().offer, null);
    await monitor.check({ background: true });
    assert.equal(requests[2].etag, null);

    // Rate limit backs off background checks until resetAt while preserving the last verified offer.
    mode = 'rate_limit';
    nowMs += 5_000;
    await monitor.check({ background: true });
    assert.equal(monitor.status().error, 'rate_limited');
    assert.equal(monitor.status().rateLimitedUntil, nowMs + 120_000);
    assert.deepEqual(monitor.status().offer, OFFER_A);

    let countBeforeBackoff = requests.length;
    nowMs += 30_000;
    await monitor.check({ background: true });
    assert.equal(requests.length, countBeforeBackoff, 'background check must skip while rate-limited');
    monitor.stop();
  });

  it('keeps DesktopRelease locale keys identical across en, ru and es', () => {
    let english = Object.keys(DESKTOP_RELEASE_MESSAGES.en).sort();
    for (let locale of ['ru', 'es']) {
      assert.deepEqual(Object.keys(DESKTOP_RELEASE_MESSAGES[locale]).sort(), english, locale);
    }
  });
});
