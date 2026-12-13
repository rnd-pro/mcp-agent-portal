import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

describe('adapters-pool limit validation', () => {
  it('pool capacity limit logic test', async () => {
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
     assert.equal(res, null, 'Should return null when 3 instances are busy');
     
     // Eviction logic test
     pool.instances.set('antigravity', [
       { busy: true, busySince: Date.now() - (11 * 60 * 1000), destroy: () => {} }, // 11 mins ago
       { busy: true, busySince: Date.now() }
     ]);
     
     // Still need a factory to succeed if it's < 3, so we temporarily override this.config so factory lookup fails safely
     // Actually if it passes the eviction, it will try to create a new one. Since we don't have a real factory loaded easily, 
     // we just expect it to not throw an unexpected error.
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
  it('waits for a free adapter and host capacity, waking on release, instead of refusing', async () => {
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
    pool.instances.set('antigravity', busy);
    let host = {
      admitted: false,
      reason: 'host_cpu',
      message: 'Host is constrained (cpu). Task not started.',
    };
    let reasons = [];
    let waiting = pool.acquireWhenAdmitted('antigravity', {
      evaluate: () => host,
      onWait: refusal => reasons.push(refusal.reason),
      recheckMs: 60_000,
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reasons, ['concurrency'], 'all adapters busy');

    pool.instances.set('antigravity', [
      busy[0],
      busy[1],
      free,
    ]);
    pool.release(free);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reasons, ['concurrency', 'host_cpu'], 'a release re-checks at once; the host still refuses');

    host = {
      admitted: true,
    };
    pool.release(free);
    let { adapter, refusal } = await waiting;
    assert.equal(adapter, free);
    assert.equal(refusal, null);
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
