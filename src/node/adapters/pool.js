// @ctx adapters-pool.ctx
import { resolveAdapter } from './registry.js';
import { continueCapacityWait, endCapacityWait } from '../../../packages/agent-pool-mcp/src/runner/capacity-wait.js';
import { evaluateHostAdmission, waitForHostAdmission } from '../../../packages/agent-pool-mcp/src/runner/host-admission.js';
import { getSlotLedger, isLaunching } from '../../../packages/agent-pool-mcp/src/runner/slot-ledger.js';
import { resolveProvider } from '../../../packages/agent-pool-mcp/src/runner/provider-policy.js';
import { resolveExecutionRoute } from '../../../packages/agent-pool-mcp/src/runner/execution-route.js';
import { checkAttemptRoute } from '../../../packages/agent-pool-mcp/src/runner/launch-preflight.js';
import { claudeRunGuard } from '../../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';
import { resolveRoute } from '../resource-policy/resolve-route.js';
import { isValidProvider } from '../../../packages/agent-pool-mcp/src/runner/provider-registry.js';

/**
 * The Agent Pool's provider policy for a direct adapter type: a type that is not an enabled provider
 * (agentPortal.providers) is refused, never replaced by another type.
 *
 * @param {string} type
 * @returns {object|null} terminal admission refusal, or null when the type may run
 */
function providerRefusal(type) {
  let decision = resolveProvider(type, { source: `the ${type} adapter` });
  if (decision.ok) return null;
  return {
    admitted: false,
    notStarted: true,
    reason: decision.reason,
    message: decision.message,
    until: null,
    retryAfterMs: null,
    terminal: true,
  };
}

/**
 * Provider and exact model of one direct adapter run: the route from the resource policy (stage `chat`
 * unless the caller names one), checked by Agent Pool's launch check like every other launch. A plugin
 * adapter type the policy names no models for (a model gateway) runs its own configured model. Throws
 * on a refused route: nothing runs.
 *
 * @param {string} type
 * @param {object} opts adapter run options
 * @returns {{ok: true, provider: string, model: string|null, routing: object}}
 */
function routeAdapterRun(type, opts = {}) {
  let resolved = resolveRoute({
    provider: type,
    model: opts.model ?? null,
    stage: opts.stage ?? 'chat',
    complexity: opts.complexity ?? null,
    projectId: opts.projectId ?? null,
  });
  let pluginDefault = resolved.refused
    && resolved.reason === 'no_model_for_tier'
    && !opts.model
    && !isValidProvider(type);
  if (pluginDefault) {
    return {
      ok: true,
      provider: type,
      model: null,
      routing: {
        deterministic: false,
        provider: type,
        model: null,
        tier: null,
        stage: resolved.stage ?? opts.stage ?? 'chat',
        source: 'adapter-config',
        reason: `the ${type} adapter runs its configured model`,
      },
    };
  }
  let route = resolveExecutionRoute({
    route: resolved,
    approvalMode: opts.approvalMode ?? null,
    source: `the ${type} adapter`,
  });
  if (!route.ok) {
    let error = new Error(route.refusal.message);
    Object.assign(error, {
      routing: {
        refused: true,
        ...route.refusal,
      },
    });
    throw error;
  }
  return route;
}

/** Pool of LLM adapters resolved by provider name. */
export class AdapterPool {
  /**
   * @param {object} config - parsed adapters config { antigravity: {enabled: true}, ... }
   */
  constructor(config = {}) {
    this.config = config;
    this.instances = new Map(); // type -> AdapterInstance[]
    this.releaseWaiters = new Set(); // wakes callers waiting for a slot when an adapter is released
    
    // Initialize collections for enabled adapters
    for (const [type, typeCfg] of Object.entries(this.config)) {
      if (typeCfg.enabled !== false) {
        this.instances.set(type, []);
      }
    }
  }

  /**
   * Acquire a free adapter of the given type.
   * Creates new instance if none are available.
   * @param {string} type 
   * @returns {AdapterInstance|null}
   */
  acquire(type) {
    if (providerRefusal(type)) return null;
    if (!this.instances.has(type)) {
      if (this.config[type] && this.config[type].enabled === false) {
        return null; // explicitly disabled
      }
      this.instances.set(type, []);
    }

    const list = this.instances.get(type);
    
    // Evict stuck adapters (> 10 mins)
    const MAX_BUSY_MS = 10 * 60 * 1000;
    const now = Date.now();
    for (let i = list.length - 1; i >= 0; i--) {
      let a = list[i];
      if (a.busy && a.busySince > 0 && now - a.busySince > MAX_BUSY_MS) {
        try {
          if (typeof a.destroy === 'function') a.destroy();
        } catch {}
        list.splice(i, 1);
      }
    }

    // Find first free
    let free = list.find((a) => !a.busy);
    if (free) return free;

    // Create new
    let factory;
    try {
      factory = resolveAdapter(type);
    } catch {
      return null;
    }

    const instance = factory(this.config[type] || {});
    const wrapper = {
      instance,
      busySince: 0,
      // Taken by a caller that has not started its run yet (acquireWhenAdmitted), until it runs or releases.
      handedOut: false,
      get busy() { return this.handedOut || instance.busy; },
      async run(opts = {}) {
        this.handedOut = false;
        let route = routeAdapterRun(type, opts);
        this.busySince = Date.now();
        try {
          let result = await instance.run({
            ...opts,
            model: route.model ?? undefined,
            timeout: opts.timeout ?? route.routing.limits?.softSeconds,
            routing: route.routing,
          });
          // The models the run reported against its route (claude adapter), judged as on every Agent Pool
          // launch path: an unauthorized model stopped the run, a deviation takes the policy's action.
          let checked = {
            ...result,
            stats: {
              observed: result?.observed ?? null,
            },
          };
          checkAttemptRoute(checked, route.routing, claudeRunGuard({ stage: route.routing.stage }));
          return {
            ...result,
            errors: [...new Set(checked.errors ?? result?.errors ?? [])],
            routing: {
              ...route.routing,
              routeCheck: checked.routeCheck,
            },
          };
        } finally {
          this.busySince = 0;
        }
      },
      destroy() {
        if (typeof instance.destroy === 'function') instance.destroy();
      }
    };
    
    list.push(wrapper);
    return wrapper;
  }

  /**
   * Acquire an adapter when the host admits another agent process (the shared Agent Pool admission
   * policy: measured CPU and memory over the agents of every launcher). Waits without model calls,
   * re-checking on every release and every recheck interval, up to `maxWaitMs`.
   * @param {string} type
   * @param {object} [options]
   * @param {number} [options.maxWaitMs]
   * @param {() => boolean} [options.isCancelled] e.g. the HTTP client went away
   * @param {(refusal: object) => void} [options.onWait] called once per new wait reason
   * @param {typeof evaluateHostAdmission} [options.evaluate]
   * @param {number} [options.recheckMs]
   * @returns {Promise<{ adapter: AdapterInstance|null, refusal: object|null, capacityWait?: object }>} refusal: why it is
   *   still waiting when the wait ended, or a `terminal` one when the provider is not enabled; both
   *   null when the adapter type is disabled in the adapters config or unknown; capacityWait: the record of a wait
   */
  async acquireWhenAdmitted(type, {
    maxWaitMs = 10 * 60_000,
    isCancelled = () => false,
    onWait,
    evaluate = evaluateHostAdmission,
    recheckMs,
  } = {}) {
    let startedAt = Date.now();
    let adapter = null;
    let refusal = null;
    let capacityWait = null;
    let decide = () => {
      let disabled = providerRefusal(type);
      if (disabled) {
        refusal = disabled;
        return disabled;
      }
      if (this.config[type]?.enabled === false) return { admitted: true };
      let ledger = getSlotLedger();
      let decision = evaluate({
        runningTaskCount: this.busyCount() + ledger.liveCountSync(),
        launchingTaskCount: this.busyCount(item => isLaunching(item.busySince)) + ledger.launchingCountSync(),
        provider: isValidProvider(type) ? type : null,
      });
      if (!decision.admitted) {
        refusal = decision;
        if (!decision.terminal) capacityWait = continueCapacityWait(capacityWait, decision, Date.now(), { kind: 'agent' });
        return decision;
      }
      adapter = this.acquire(type);
      if (adapter) {
        adapter.handedOut = true;
        adapter.busySince = Date.now();
      }
      refusal = null;
      return { admitted: true };
    };
    await waitForHostAdmission(decide, {
      isCancelled: () => isCancelled() || Date.now() - startedAt >= maxWaitMs,
      onWait,
      recheckMs,
      sleep: ms => new Promise(resolve => {
        let wake = () => {
          clearTimeout(timer);
          this.releaseWaiters.delete(wake);
          resolve();
        };
        let timer = setTimeout(wake, Math.min(ms, Math.max(0, maxWaitMs - (Date.now() - startedAt))));
        this.releaseWaiters.add(wake);
      }),
    });
    let waited = capacityWait ? {
      capacityWait: endCapacityWait(capacityWait, Date.now()),
    } : {};
    if (adapter || !refusal) {
      return {
        adapter,
        refusal: null,
        ...waited,
      };
    }
    let waiting = {
      ...refusal,
    };
    delete waiting.admitted;
    return {
      adapter: null,
      refusal: waiting,
      ...waited,
    };
  }

  /**
   * Adapter processes running now, across types.
   * @param {(adapter: AdapterInstance) => boolean} [include]
   */
  busyCount(include = () => true) {
    let count = 0;
    for (let list of this.instances.values()) count += list.filter(adapter => adapter.busy && include(adapter)).length;
    return count;
  }

  /**
   * Release adapter: its busy state is tracked by the instance; callers waiting for a slot re-check now.
   * @param {AdapterInstance} adapter 
   */
  release(adapter) {
    if (adapter) adapter.handedOut = false;
    for (let wake of [...this.releaseWaiters]) wake();
  }

  /**
   * Get pool status for dashboard.
   * @returns {{adapters: Record<string, {total: number, busy: number}>}}
   */
  getStatus() {
    return {
      adapters: Object.fromEntries(
        [...this.instances.entries()].map(([type, list]) => [
          type,
          { total: list.length, busy: list.filter(a => a.busy).length }
        ])
      )
    };
  }

  /**
   * Cleanup all instances
   */
  destroy() {
    for (const list of this.instances.values()) {
      for (const adapter of list) {
        try {
          if (typeof adapter.destroy === 'function') adapter.destroy();
        } catch {}
      }
    }
    this.instances.clear();
  }
}
