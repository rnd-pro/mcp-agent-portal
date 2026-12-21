// Background Development release monitor: checks signed GitHub pre-releases gently (ETag + long interval),
// stays strictly disabled in test isolation mode, and exposes sanitized status for the shell and Runtime Control.
import { isIsolationMode } from '../../../packages/agent-pool-mcp/src/isolation/path-guard.js';
import { currentBuildIdentity } from './build-identity.js';
import { desktopTrustFingerprint, discoverDevelopmentWithMeta } from './desktop-candidate.js';
import { DevelopmentRateLimitError } from './development-releases.js';
import { readGeneration } from './generation.js';

export const DEFAULT_INITIAL_CHECK_DELAY_MS = 15_000;
export const DEFAULT_POLL_INTERVAL_MS = 60 * 60_000;
export const DEFAULT_RATE_LIMIT_BACKOFF_MS = 30 * 60_000;

/**
 * @typedef {import('./desktop-candidate.js').DevelopmentOffer} DevelopmentOffer
 * @typedef {{
 *   channel: 'development',
 *   managed: boolean,
 *   unmanagedReason: 'unsupported_platform'|'not_managed_bundle'|null,
 *   trusted: boolean,
 *   autoCheckEnabled: boolean,
 *   checking: boolean,
 *   checkedAt: number|null,
 *   offer: DevelopmentOffer|null,
 *   error: 'rate_limited'|'check_failed'|null,
 *   rateLimitedUntil: number|null,
 * }} DesktopUpdateStatus
 */

/** @param {DevelopmentOffer|null} offer @returns {DevelopmentOffer|null} */
function publicOffer(offer) {
  if (!offer) return null;
  return {
    digest: offer.digest,
    commit: offer.commit,
    version: offer.version,
    notes: offer.notes,
  };
}

/**
 * @param {object} options
 * @param {string} options.stateDir
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {NodeJS.Platform} [options.platform]
 * @param {typeof discoverDevelopmentWithMeta} [options.discover]
 * @param {(stateDir: string) => string|null} [options.trustFingerprint]
 * @param {() => {version: string, commit: string|null}} [options.identity]
 * @param {() => number} [options.now]
 * @param {number} [options.initialDelayMs]
 * @param {number} [options.intervalMs]
 * @param {number} [options.rateLimitBackoffMs]
 */
export function createDesktopUpdateMonitor({
  stateDir,
  env = process.env,
  platform = process.platform,
  discover = discoverDevelopmentWithMeta,
  trustFingerprint = desktopTrustFingerprint,
  identity,
  now = Date.now,
  initialDelayMs = DEFAULT_INITIAL_CHECK_DELAY_MS,
  intervalMs = DEFAULT_POLL_INTERVAL_MS,
  rateLimitBackoffMs = DEFAULT_RATE_LIMIT_BACKOFF_MS,
}) {
  let etag = null;
  let cacheKey = '';
  /** @type {DevelopmentOffer|null} */
  let offer = null;
  let checkedAt = null;
  let checking = false;
  /** @type {'rate_limited'|'check_failed'|null} */
  let lastError = null;
  let rateLimitedUntil = null;
  let initialTimer = null;
  let pollTimer = null;
  let stopped = false;
  /** @type {Promise<DevelopmentOffer|null>|null} */
  let inFlight = null;

  function currentIdentity() {
    if (identity) return identity();
    let generation = readGeneration(stateDir);
    let build = currentBuildIdentity();
    return {
      version: generation?.version ?? build.version,
      commit: generation?.commit ?? build.commit,
    };
  }

  function managedState() {
    if (platform !== 'darwin') return { managed: false, unmanagedReason: /** @type {'unsupported_platform'} */ ('unsupported_platform') };
    if (env.PORTAL_DESKTOP_MANAGED === '1') return { managed: true, unmanagedReason: null };
    return { managed: false, unmanagedReason: /** @type {'not_managed_bundle'} */ ('not_managed_bundle') };
  }

  function autoCheckEnabled() {
    if (platform !== 'darwin') return false;
    if (env.PORTAL_DESKTOP_AUTO_CHECK === '0') return false;
    let proc = env === process.env ? process : { execArgv: [], argv: [] };
    return !isIsolationMode(env, proc);
  }

  function readCacheContext() {
    let fingerprint = trustFingerprint(stateDir);
    let { version, commit } = currentIdentity();
    let key = fingerprint ? `${fingerprint}:${version}:${commit ?? ''}` : '';
    if (key !== cacheKey) {
      cacheKey = key;
      etag = null;
      offer = null;
    }
    return { fingerprint, key };
  }

  /**
   * @param {{force?: boolean, background?: boolean}} [options]
   * @returns {Promise<DevelopmentOffer|null>}
   */
  async function check({ force = false, background = false } = {}) {
    if (inFlight) {
      if (!force) return inFlight;
      try {
        await inFlight;
      } catch {
        // Proceed with the explicit forced check after the previous request settles.
      }
    }
    let { fingerprint } = readCacheContext();
    if (background) {
      if (stopped || !autoCheckEnabled() || !fingerprint) return offer;
      if (rateLimitedUntil && now() < rateLimitedUntil) return offer;
    }
    checking = true;
    let run = (async () => {
      try {
        let result = await discover(stateDir, {
          etag: force ? null : etag,
          previousOffer: force ? null : offer,
        });
        offer = publicOffer(result.candidate);
        etag = result.etag ?? null;
        checkedAt = now();
        lastError = null;
        rateLimitedUntil = null;
        return offer;
      } catch (error) {
        checkedAt = now();
        if (error instanceof DevelopmentRateLimitError) {
          lastError = 'rate_limited';
          rateLimitedUntil = Math.max(error.resetAt ?? 0, now() + rateLimitBackoffMs);
        } else {
          lastError = 'check_failed';
        }
        if (background) {
          console.warn('[runtime-continuity] background desktop update check skipped:', lastError);
          return offer;
        }
        throw error;
      } finally {
        checking = false;
        inFlight = null;
      }
    })();
    inFlight = run;
    return run;
  }

  function start() {
    if (stopped || initialTimer || pollTimer || !autoCheckEnabled()) return;
    let trigger = () => {
      if (stopped) return;
      check({ background: true }).catch(() => {});
    };
    initialTimer = setTimeout(() => {
      initialTimer = null;
      if (stopped) return;
      trigger();
      pollTimer = setInterval(trigger, intervalMs);
      pollTimer.unref?.();
    }, initialDelayMs);
    initialTimer.unref?.();
  }

  function stop() {
    stopped = true;
    if (initialTimer) clearTimeout(initialTimer);
    if (pollTimer) clearInterval(pollTimer);
    initialTimer = null;
    pollTimer = null;
  }

  /** @returns {DesktopUpdateStatus} */
  function status() {
    let { fingerprint } = readCacheContext();
    let { managed, unmanagedReason } = managedState();
    let activeRateLimit = rateLimitedUntil && now() < rateLimitedUntil ? rateLimitedUntil : null;
    return {
      channel: 'development',
      managed,
      unmanagedReason,
      trusted: Boolean(fingerprint),
      autoCheckEnabled: autoCheckEnabled(),
      checking,
      checkedAt,
      offer: publicOffer(offer),
      error: lastError,
      rateLimitedUntil: activeRateLimit,
    };
  }

  return {
    start,
    stop,
    check,
    status,
  };
}
