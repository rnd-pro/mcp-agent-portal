import { pathToFileURL } from 'node:url';

const MAX_LAUNCH_WATCHDOG_MS = 30_000;

function validateLaunchOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Managed Chromium launch options must be an object. Use headless or timeout only.');
  }
  let validators = {
    headless: value => typeof value === 'boolean',
    timeout: value => Number.isFinite(value) && value >= 0,
  };
  let invalidMessages = {
    headless: 'must be a boolean',
    timeout: 'must be a non-negative number',
  };
  let safeOptions = {};
  for (let [key, value] of Object.entries(options)) {
    if (!Object.hasOwn(validators, key)) {
      throw new Error(
        `Managed Chromium launch does not accept "${key}". Use headless or timeout only.`,
      );
    }
    let validate = validators[key];
    if (!validate(value)) {
      throw new Error(
        `Managed Chromium ${key} ${invalidMessages[key]}. Remove the invalid option and retry.`,
      );
    }
    safeOptions[key] = value;
  }
  return safeOptions;
}

/**
 * @param {{
 *   withManagedLock: (operation: () => Promise<any>, options?: {signal: AbortSignal}) => Promise<any>,
 *   getStatus: () => Record<string, unknown>,
 *   leases: {
 *     reserve: (context: object) => Promise<ManagedSessionReservation>,
 *     track: (browser: ManagedBrowser, signal: AbortSignal, idleTimeoutMs: number) => ManagedBrowserSession,
 *   },
 *   launchWatchdogMs?: number,
 * }} dependencies
 * @returns {((
 *   entry: string,
 *   status: Record<string, unknown>,
 *   launchInputs: object,
 *   options?: object,
 *   context?: ManagedSessionContext
 * ) => Promise<ManagedBrowserSession>) & {closeAll: () => Promise<unknown[]>}}
 */
export function createManagedPlaywrightLauncher({
  withManagedLock,
  getStatus,
  leases,
  launchWatchdogMs = MAX_LAUNCH_WATCHDOG_MS,
}) {
  let pending = new Set();
  let launch = async (entry, status, launchInputs, options = {}, context = {}) => {
    let safeOptions = validateLaunchOptions(options);
    let controller = new AbortController();
    let abort = () => controller.abort(context.signal.reason);
    if (context.signal?.aborted) abort();
    else context.signal?.addEventListener('abort', abort, { once: true });
    pending.add(controller);
    try {
      let { reservation } = await withManagedLock(async () => {
        throwIfAborted(controller.signal);
        let current = getStatus();
        if (!current.available || current.version !== status.version) {
          throw new Error('Managed Playwright changed before launch. Refresh health and retry.');
        }
        return { reservation: leases.reserve({ ...context, signal: controller.signal }) };
      }, { signal: controller.signal });
      reservation = await reservation;
      let resolveSession;
      let rejectSession;
      let sessionReady = new Promise((resolve, reject) => {
        resolveSession = resolve;
        rejectSession = reject;
      });
      let lifecycle = reservation.run(async signal => {
        throwIfAborted(signal);
        let playwright = await import(pathToFileURL(entry).href);
        throwIfAborted(signal);
        let timeout = safeOptions.timeout ?? MAX_LAUNCH_WATCHDOG_MS;
        let watchdogMs = safeOptions.timeout > 0
          ? Math.min(safeOptions.timeout, launchWatchdogMs)
          : launchWatchdogMs;
        let launching = playwright.chromium.launch({
          ...safeOptions,
          ...launchInputs,
          headless: safeOptions.headless ?? true,
          timeout,
        });
        let abandoned = false;
        let timer = null;
        let abandon = reason => {
          abandoned = true;
          clearTimeout(timer);
          rejectSession(reason);
        };
        let onAbort = () => abandon(managedLaunchAbort(signal));
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
        if (!abandoned) {
          timer = setTimeout(() => abandon(new Error('Managed browser launch timed out.')), watchdogMs);
        }
        let browser;
        try {
          browser = await launching;
        } finally {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
        }
        let idleTimeoutMs = context.idleTimeoutMs ?? 900_000;
        let session = leases.track(browser, signal, idleTimeoutMs);
        if (signal.aborted || abandoned) {
          if (signal.aborted) rejectSession(managedLaunchAbort(signal));
          try {
            await session.close();
          } catch {
            // The tracked session retains its lease until disconnection.
          }
          await session.closed;
          return;
        }
        resolveSession(sessionFacade(session, completion));
        await session.closed;
      });
      let completion = lifecycle.then(result => {
        context.signal?.removeEventListener('abort', abort);
        if (result?.error) throw result.error;
        if (result?.stop) rejectSession(new Error(`Managed browser session ${result.stop}.`));
      }, error => {
        context.signal?.removeEventListener('abort', abort);
        throw error;
      });
      completion.catch(rejectSession);
      return await sessionReady;
    } catch (error) {
      context.signal?.removeEventListener('abort', abort);
      throw error;
    } finally {
      pending.delete(controller);
    }
  };
  launch.closeAll = async () => {
    for (let controller of pending) {
      controller.abort(new DOMException('Managed browser server is shutting down.', 'AbortError'));
    }
    return leases.closeAll();
  };
  return launch;
}

/**
 * @typedef {object} ManagedSessionContext
 * @property {string} [project]
 * @property {string|null} [taskId]
 * @property {string|null} [runId]
 * @property {AbortSignal} [signal]
 * @property {number} [idleTimeoutMs]
 */
/**
 * @typedef {object} ManagedBrowser
 * @property {(event: string, callback: () => void) => unknown} once
 * @property {() => Promise<void>} close
 */
/**
 * @typedef {object} ManagedSessionReservation
 * @property {(callback: (signal: AbortSignal) => Promise<void>) => Promise<void|object>} run
 */
/**
 * @typedef {object} ManagedBrowserSession
 * @property {ManagedBrowser} browser
 * @property {AbortSignal} signal
 * @property {() => Promise<void>} close
 * @property {() => void} touch
 * @property {Promise<void>} closed
 */

function throwIfAborted(signal) {
  if (signal.aborted) throw managedLaunchAbort(signal);
}

function managedLaunchAbort(signal) {
  return signal.reason || new DOMException('Managed browser launch was cancelled.', 'AbortError');
}

function sessionFacade(session, completion) {
  let facade = {
    ...session,
    closed: completion,
    close: async () => {
      await session.close();
      await completion;
    },
  };
  return new Proxy(facade, {
    get(target, property, receiver) {
      if (Reflect.has(target, property)) return Reflect.get(target, property, receiver);
      let value = session.browser[property];
      return typeof value === 'function' ? value.bind(session.browser) : value;
    },
  });
}
