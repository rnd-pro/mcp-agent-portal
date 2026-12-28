import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';

import { MCPProxyManager } from '../../src/node/proxy/mcp-proxy.js';

const LIMIT_MS = 20;

function proxyWithSilentServer() {
  let proxy = new MCPProxyManager(os.tmpdir());
  proxy.servers.set('agent-pool', { process: { stdin: { writable: true, write: () => true } } });
  return proxy;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function answer(proxy, result) {
  let [key, pending] = [...proxy.pendingRequests.entries()][0];
  proxy.pendingRequests.delete(key);
  pending.watchdog.stop();
  pending.resolve(result);
}

describe('a child request waits progress-aware, not for a fixed limit', () => {
  it('keeps a request alive while keepAlive reports progress past the limit', async () => {
    let proxy = proxyWithSilentServer();
    let checks = 0;
    let request = proxy.requestFromChild('agent-pool', 'tools/call', {}, LIMIT_MS, {
      keepAlive: () => {
        checks += 1;
        return true;
      },
    });
    request.catch(() => {});
    for (let wait = 0; wait < 100 && checks < 3; wait++) await sleep(5);
    assert.ok(checks >= 3, 'keepAlive is asked at each limit while the request progresses');
    answer(proxy, { content: [{ type: 'text', text: 'done' }] });

    let result = await request;
    assert.equal(result.content[0].text, 'done');
  });

  it('times out at the first limit with no progress', async () => {
    let proxy = proxyWithSilentServer();
    let checks = 0;
    let request = proxy.requestFromChild('agent-pool', 'tools/call', {}, LIMIT_MS, {
      keepAlive: () => {
        checks += 1;
        return false;
      },
    });

    await assert.rejects(request, { message: 'Timeout', deliveryUnknown: true });
    assert.equal(checks, 1);
    assert.equal(proxy.pendingRequests.size, 0);
  });

  it('times out when keepAlive fails: a failed progress check is no progress', async () => {
    let proxy = proxyWithSilentServer();
    let request = proxy.requestFromChild('agent-pool', 'tools/call', {}, LIMIT_MS, {
      keepAlive: () => Promise.reject(new Error('list_tasks unreachable')),
    });

    await assert.rejects(request, { message: 'Timeout' });
    assert.equal(proxy.pendingRequests.size, 0);
  });

  it('stops asking once a response has arrived', async () => {
    let proxy = proxyWithSilentServer();
    let checks = 0;
    let request = proxy.requestFromChild('agent-pool', 'tools/call', {}, LIMIT_MS, {
      keepAlive: () => {
        checks += 1;
        return true;
      },
    });
    answer(proxy, { content: [] });
    await request;
    await sleep(LIMIT_MS * 3);

    assert.equal(checks, 0);
  });

  it('keeps the fixed limit when no keepAlive is given', async () => {
    let proxy = proxyWithSilentServer();
    await assert.rejects(proxy.requestFromChild('agent-pool', 'tools/call', {}, LIMIT_MS), { message: 'Timeout' });
  });
});
