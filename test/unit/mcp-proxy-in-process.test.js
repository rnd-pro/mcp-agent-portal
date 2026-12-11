import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('an in-process server answers hub requests until its owner withdraws it', async () => {
  let tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-in-process-'));
  try {
    let { MCPProxyManager } = await import(`../../src/node/proxy/mcp-proxy.js?in-process=${Date.now()}`);
    let manager = new MCPProxyManager(tmpDir);
    let changes = [];
    manager.onServerChange = (action, name) => changes.push(`${action} ${name}`);

    let withdraw = manager.registerServer('google-sheets', {
      async request(method) {
        if (method === 'tools/list') {
          return {
            tools: [
              {
                name: 'google_sheets_get_values',
              },
            ],
          };
        }
        throw new Error(`Method ${method} is not supported.`);
      },
    });

    let listed = await manager.requestFromChild('google-sheets', 'tools/list', {});
    assert.deepEqual(listed.tools.map(tool => tool.name), [
      'google_sheets_get_values',
    ]);
    let failed = await manager.requestFromChild('google-sheets', 'resources/list', {});
    assert.match(failed.error.message, /not supported/);
    assert.throws(() => manager.registerServer('google-sheets', {}), /already exists/);

    withdraw();
    assert.equal(manager.servers.has('google-sheets'), false);
    assert.deepEqual(changes, [
      'add google-sheets',
      'remove google-sheets',
    ]);
  } finally {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  }
});
