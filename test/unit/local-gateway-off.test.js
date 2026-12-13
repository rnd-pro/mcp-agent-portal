import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ensureGatewayAlive, localGatewayDisabled, registerService } from '../../src/node/server/local-gateway.js';
import { resolveServerLaunch } from '../../src/node/proxy/bundled-servers.js';

// The test preload (test/setup/isolated-home.js) turns the built-in local gateway off, so no suite binds the
// gateway port or announces portal.local on the owner's network.
describe('local gateway in tests', () => {
  it('is turned off by the test preload', () => {
    assert.equal(process.env.PORTAL_LOCAL_GATEWAY, 'off');
    assert.equal(localGatewayDisabled(), true);
    assert.equal(process.env.PORTAL_LOCAL_GATEWAY_DIR, undefined);
  });

  it('neither hosts the gateway nor registers a route while it is off', () => {
    let gatewayDir = path.join(os.homedir(), '.local-gateway');
    ensureGatewayAlive();
    let registered = registerService('portal', 54321, {
      projectName: 'gateway-off-check',
      projectPath: path.join(os.homedir(), 'gateway-off-check'),
    });
    assert.equal(registered.url, null);
    assert.equal(fs.existsSync(path.join(gatewayDir, 'gateway.pid')), false);
    assert.equal(fs.existsSync(path.join(gatewayDir, 'services.json')), false);
  });

  it('starts the core MCP servers from the submodules instead of the npm release', () => {
    let servers = {
      'project-graph': 'project-graph-mcp',
      'agent-pool': 'agent-pool-mcp',
    };
    for (let [name, packageName] of Object.entries(servers)) {
      let launch = resolveServerLaunch(name, {
        command: 'npx',
        args: [
          '-y',
          packageName,
        ],
      });
      assert.equal(launch.bundled, true, name);
      assert.equal(launch.command, process.execPath);
    }
  });
});
