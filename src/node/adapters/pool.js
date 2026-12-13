// @ctx adapters-pool.ctx
import { resolveAdapter } from './registry.js';
import { evaluateHostAdmission, waitForHostAdmission } from '../../../packages/agent-pool-mcp/src/runner/host-admission.js';

/** Direct adapter processes per type. */
const MAX_ADAPTERS_PER_TYPE = 3;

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

    if (list.length >= MAX_ADAPTERS_PER_TYPE) {
      return null;
    }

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
      get busy() { return instance.busy; },
      async run(opts) {
        this.busySince = Date.now();
        try {
          return await instance.run(opts);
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
   * Acquire an adapter when one is free and the host admits another agent process (the shared Agent
   * Pool admission policy: CPU, memory and the load-derived agent limit). Waits without model calls,
   * re-checking on every release and every recheck interval, up to `maxWaitMs`.
   * @param {string} type
   * @param {object} [options]
   * @param {number} [options.maxWaitMs]
   * @param {() => boolean} [options.isCancelled] e.g. the HTTP client went away
   * @param {(refusal: object) => void} [options.onWait] called once per new wait reason
   * @param {typeof evaluateHostAdmission} [options.evaluate]
   * @param {number} [options.recheckMs]
   * @returns {Promise<{ adapter: AdapterInstance|null, refusal: object|null }>} refusal: why it is
   *   still waiting when the wait ended; both null when the type is disabled or unknown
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
    let decide = () => {
      if (this.config[type]?.enabled === false) return { admitted: true };
      let list = this.instances.get(type) ?? [];
      if (!list.some(item => !item.busy) && list.length >= MAX_ADAPTERS_PER_TYPE) {
        refusal = {
          admitted: false,
          reason: 'concurrency',
          message: `All ${MAX_ADAPTERS_PER_TYPE} ${type} adapters are busy. Not started; it starts when one is free.`,
          until: null,
          retryAfterMs: null,
        };
        return refusal;
      }
      let decision = evaluate({ runningTaskCount: this.busyCount() });
      if (!decision.admitted) {
        refusal = decision;
        return decision;
      }
      adapter = this.acquire(type);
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
    if (adapter || !refusal) {
      return {
        adapter,
        refusal: null,
      };
    }
    let waiting = {
      ...refusal,
    };
    delete waiting.admitted;
    return {
      adapter: null,
      refusal: waiting,
    };
  }

  /** Adapter processes running now, across types. */
  busyCount() {
    let count = 0;
    for (let list of this.instances.values()) count += list.filter(adapter => adapter.busy).length;
    return count;
  }

  /**
   * Release adapter: its busy state is tracked by the instance; callers waiting for a slot re-check now.
   * @param {AdapterInstance} adapter 
   */
  release(adapter) {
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
