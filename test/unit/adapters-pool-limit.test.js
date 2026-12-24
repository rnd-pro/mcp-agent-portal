import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// Antigravity is disabled by default (packages/agent-pool-mcp/src/runner/provider-policy.js); these
// capacity tests enable it, and a probe adapter type for the routing tests below.
process.env.AGENT_POOL_PROVIDERS = 'claude,antigravity,routing-probe';
process.env.AGENT_POOL_MODEL_ROUTING = JSON.stringify({
  models: {
    'routing-probe': {
      routine: 'probe-small',
      planning: 'probe-medium',
      architecture: 'probe-medium',
    },
  },
});

describe('adapters-pool limit validation', () => {
  it('has no fixed count per type and evicts stuck adapters', async () => {
     let { AdapterPool } = await import('../../src/node/adapters/pool.js');
     
     // Mock out the config and resolveAdapter at a high level
     let pool = new AdapterPool({ antigravity: { enabled: true } });
     
     // We will manually push raw objects into instances array to simulate busy adapters
     pool.instances.set('antigravity', [
       { busy: true, busySince: Date.now() },
       { busy: true, busySince: Date.now() },
       { busy: true, busySince: Date.now() }
     ]);
     
     let res = pool.acquire('antigravity');
     assert.ok(res, 'three busy adapters do not limit a fourth; host admission does');
     assert.equal(pool.instances.get('antigravity').length, 4);
     
     // Eviction logic test
     pool.instances.set('antigravity', [
       { busy: true, busySince: Date.now() - (11 * 60 * 1000), destroy: () => {} }, // 11 mins ago
       { busy: true, busySince: Date.now() }
     ]);
     
     let err = null;
     try {
       pool.acquire('antigravity');
     } catch (e) { err = e; }
     
     let arr = pool.instances.get('antigravity');
     assert.equal(arr.length, 2, 'Should have 2 elements (1 old evicted, 1 new wrapper pushed after eviction)');
     pool.destroy();
  });
});

describe('adapters-pool capacity waiting', () => {
  it('waits for host capacity, waking on release, instead of refusing', async () => {
    let { AdapterPool } = await import('../../src/node/adapters/pool.js');
    let pool = new AdapterPool({ antigravity: { enabled: true } });
    let free = {
      busy: false,
      busySince: 0,
    };
    let busy = [1, 2, 3].map(() => ({
      busy: true,
      busySince: Date.now(),
    }));
    pool.instances.set('antigravity', [...busy, free]);
    let asked = [];
    let host = {
      admitted: false,
      reason: 'host_cpu',
      message: 'Host is constrained (cpu). Task not started.',
    };
    let reasons = [];
    let waiting = pool.acquireWhenAdmitted('antigravity', {
      evaluate: (options) => {
        asked.push(options);
        return host;
      },
      onWait: refusal => reasons.push(refusal.reason),
      recheckMs: 60_000,
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reasons, ['host_cpu'], 'only the host refuses');
    assert.equal(asked[0].runningTaskCount, 3);
    assert.equal(asked[0].launchingTaskCount, 3, 'runs too young for the host signals are named');
    pool.release(busy[0]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(asked.length, 2, 'a release re-checks at once; the host still refuses');

    host = {
      admitted: true,
    };
    pool.release(free);
    let { adapter, refusal, capacityWait } = await waiting;
    assert.equal(adapter, free);
    assert.equal(refusal, null);
    assert.deepEqual([capacityWait.attempts, capacityWait.phases.map(phase => phase.reason)], [2, ['host_cpu']]);
    assert.ok(capacityWait.endedAt >= capacityWait.startedAt);
    let { capacityWait: none } = await pool.acquireWhenAdmitted('antigravity', { evaluate: () => ({ admitted: true }) });
    assert.equal(none, undefined, 'a run that starts at once waited for nothing');
    pool.destroy();
  });

  it('gives waiters released together an adapter each', async () => {
    let { AdapterPool } = await import('../../src/node/adapters/pool.js');
    let pool = new AdapterPool({ antigravity: { enabled: true } });
    let admitted = false;
    let waiting = [1, 2, 3, 4, 5].map(() => pool.acquireWhenAdmitted('antigravity', {
      evaluate: () => admitted ? { admitted } : { admitted, reason: 'host_cpu', message: 'busy' },
      recheckMs: 60_000,
    }));
    await new Promise(resolve => setImmediate(resolve));
    admitted = true;
    pool.release();
    let adapters = (await Promise.all(waiting)).map(({ adapter }) => adapter);
    assert.equal(new Set(adapters).size, 5);
    assert.equal(pool.busyCount(), 5, 'counted before their runs start');
    for (let adapter of adapters) pool.release(adapter);
    assert.equal(pool.busyCount(), 0);
    pool.destroy();
  });

  it('ends the wait with the refusal when the caller goes away', async () => {
    let { AdapterPool } = await import('../../src/node/adapters/pool.js');
    let pool = new AdapterPool({ antigravity: { enabled: true } });
    let gone = false;
    let waiting = pool.acquireWhenAdmitted('antigravity', {
      evaluate: () => ({
        admitted: false,
        reason: 'host_memory',
        message: 'Host is constrained (memory). Task not started.',
      }),
      isCancelled: () => gone,
      recheckMs: 60_000,
    });
    gone = true;
    pool.release();
    let { adapter, refusal } = await waiting;
    assert.equal(adapter, null);
    assert.equal(refusal.reason, 'host_memory');
    assert.equal('admitted' in refusal, false);
    pool.destroy();
  });
});

describe('adapters-pool provider and model policy', () => {
  it('refuses a provider that is not enabled at once, as terminal, without waiting or creating an adapter', async () => {
    let { AdapterPool } = await import('../../src/node/adapters/pool.js');
    let pool = new AdapterPool({});
    let evaluated = 0;
    let { adapter, refusal } = await pool.acquireWhenAdmitted('codex', {
      evaluate: () => {
        evaluated += 1;
        return {
          admitted: true,
        };
      },
      recheckMs: 60_000,
    });
    assert.equal(adapter, null);
    assert.equal(refusal.reason, 'provider_disabled');
    assert.equal(refusal.terminal, true);
    assert.match(refusal.message, /never used as a fallback/);
    assert.equal(evaluated, 0);
    assert.equal(pool.acquire('codex'), null);
    assert.equal(pool.instances.has('codex'), false);
    pool.destroy();
  });

  it('runs an adapter on the routing policy model, records the decision, and refuses Opus before running', async () => {
    let { AdapterPool } = await import('../../src/node/adapters/pool.js');
    let { registerAdapter, unregisterAdapter } = await import('../../src/node/adapters/registry.js');
    let runs = [];
    registerAdapter('routing-probe', () => ({
      busy: false,
      async run(opts) {
        runs.push(opts);
        return {
          exitCode: 0,
          response: 'ok',
        };
      },
    }));
    let pool = new AdapterPool({});
    try {
      let adapter = pool.acquire('routing-probe');
      let result = await adapter.run({
        prompt: 'p',
        model: 'auto',
      });
      assert.equal(runs[0].model, 'probe-medium');
      assert.equal(result.routing.model, 'probe-medium');
      assert.equal(result.routing.stage, 'chat');
      assert.equal(result.routing.source, 'policy');

      await assert.rejects(adapter.run({
        prompt: 'p',
        model: 'probe-opus',
      }), error => error.routing?.refused === true && error.routing.reason === 'tier_guard');
      assert.equal(runs.length, 1, 'a refused route runs nothing');
    } finally {
      pool.destroy();
      unregisterAdapter('routing-probe');
    }
  });
});
