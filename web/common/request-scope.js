import { isAbortError } from './http.js';

/**
 * Where a request belongs. All four parts are required, so an answer for one project, tab, panel or
 * operation never lands in another. Views without a project pass an explicit value such as 'global'.
 * @typedef {object} RequestScope
 * @property {string} project Project id
 * @property {string} tab Workspace tab
 * @property {string} panel Panel instance
 * @property {string} operation Operation and resource, for example 'list' or 'diff:README.md'
 */

const SCOPE_PARTS = [
  'project',
  'tab',
  'panel',
  'operation',
];

/**
 * @param {RequestScope} scope
 * @returns {string}
 */
export function scopeKey(scope) {
  let parts = SCOPE_PARTS.map((part) => scope?.[part]);
  let missing = SCOPE_PARTS.filter((part, index) => typeof parts[index] !== 'string' || !parts[index]);
  if (missing.length) {
    throw new TypeError(`Request scope needs ${missing.join(', ')}`);
  }
  return JSON.stringify(parts);
}

/**
 * A latest-wins request guard owned by one component; dispose it in destroyCallback.
 *
 * `begin(scope)` aborts the guard's previous request and returns a ticket. Every `begin` starts a new
 * generation, so after A, B, A the first A ticket stays stale even though the scope matches again.
 * `run(scope, fn)` is single-flight: while a call for the same scope is pending it returns that promise.
 * @returns {{
 *   begin: (scope: RequestScope) => { key: string, signal: AbortSignal, isCurrent: () => boolean },
 *   run: <T>(scope: RequestScope, fn: (context: { signal: AbortSignal }) => Promise<T>) => Promise<T>,
 *   dispose: () => void,
 *   readonly disposed: boolean,
 * }}
 */
export function createLatest() {
  let generation = 0;
  let controller = null;
  let disposed = false;
  let lifetime = new AbortController();
  let inflight = new Map();

  return {
    begin(scope) {
      let key = scopeKey(scope);
      controller?.abort();
      controller = new AbortController();
      if (disposed) controller.abort();
      let ticket = ++generation;
      return {
        key,
        signal: controller.signal,
        isCurrent: () => !disposed && ticket === generation,
      };
    },

    run(scope, fn) {
      let key = scopeKey(scope);
      if (inflight.has(key)) return inflight.get(key);
      let pending = Promise.resolve()
        .then(() => fn({ signal: lifetime.signal }))
        .finally(() => inflight.delete(key));
      inflight.set(key, pending);
      return pending;
    },

    dispose() {
      disposed = true;
      controller?.abort();
      lifetime.abort();
    },

    get disposed() {
      return disposed;
    },
  };
}

/** @type {WeakMap<object, string>} */
const loadedScopes = new WeakMap();

const REGION_ATTRIBUTES = {
  state: 'state',
  errorText: 'error-text',
  statusText: 'status-text',
};

/**
 * Writes a region patch to an `sn-async-state` element (attributes) or to a host callback.
 * @param {HTMLElement | ((patch: object) => void)} region
 * @param {{ state?: string, errorText?: string, statusText?: string }} patch
 */
function writeRegion(region, patch) {
  if (typeof region === 'function') {
    region(patch);
    return;
  }
  for (let [key, value] of Object.entries(patch)) {
    let name = REGION_ATTRIBUTES[key];
    if (key === 'state' || value) {
      region.setAttribute(name, value);
    } else {
      region.removeAttribute(name);
    }
  }
}

/**
 * Loads data for a region and writes the `sn-async-state` states:
 * - no data of this scope yet: `loading` (the host clears what it shows first);
 * - same-scope data shown: `refreshing`, content kept;
 * - success: `ready`, `empty` or `partial` from the host's predicates;
 * - failure without same-scope data: `failed`; with it: `ready` plus the error text (refresh-failed notice);
 * - abort or a stale answer: nothing changes.
 * Every failure, a timeout included, is announced through `statusText`; a success only when the host
 * passes `announce`.
 * @template T
 * @param {HTMLElement | ((patch: object) => void)} region
 * @param {ReturnType<typeof createLatest>} guard
 * @param {RequestScope} scope
 * @param {(context: { signal: AbortSignal }) => Promise<T>} fetcher
 * @param {object} [options]
 * @param {() => void} [options.clear] Removes the data shown for another scope before `loading`
 * @param {(data: T) => void} [options.apply] Shows the data
 * @param {(data: T) => boolean} [options.isEmpty]
 * @param {(data: T) => boolean} [options.isPartial]
 * @param {(error: unknown) => string} [options.describeError] Host text for a failure, for example a timeout
 * @param {(data: T) => string} [options.announce] Status text after a success the user asked for
 * @returns {Promise<{ status: 'ready' | 'empty' | 'partial' | 'failed' | 'stale', data?: T, error?: unknown }>}
 */
export async function loadInto(region, guard, scope, fetcher, options = {}) {
  let {
    clear,
    apply,
    isEmpty = () => false,
    isPartial = () => false,
    describeError = (error) => /** @type {any} */ (error)?.message || String(error),
    announce,
  } = options;
  let ticket = guard.begin(scope);
  let sameScope = loadedScopes.get(region) === ticket.key;
  if (!sameScope) {
    loadedScopes.delete(region);
    clear?.();
    writeRegion(region, {
      state: 'loading',
      errorText: '',
      statusText: '',
    });
  } else {
    writeRegion(region, {
      state: 'refreshing',
    });
  }

  try {
    let data = await fetcher({ signal: ticket.signal });
    if (!ticket.isCurrent()) return { status: 'stale' };
    apply?.(data);
    loadedScopes.set(region, ticket.key);
    let state = isEmpty(data) ? 'empty' : isPartial(data) ? 'partial' : 'ready';
    writeRegion(region, {
      state,
      errorText: '',
      statusText: announce?.(data) || '',
    });
    return { status: state, data };
  } catch (error) {
    if (isAbortError(error) || !ticket.isCurrent()) return { status: 'stale' };
    let errorText = describeError(error);
    writeRegion(region, {
      state: sameScope ? 'ready' : 'failed',
      errorText,
      statusText: errorText,
    });
    return { status: 'failed', error };
  }
}
