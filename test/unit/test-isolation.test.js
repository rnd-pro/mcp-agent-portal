import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { portalConfigPath, portalStateDir, refuseRealHomeUnderTest, sharedPortalDir } from '../../src/node/ops/portal-paths.js';

const realPortalHome = path.join(os.userInfo().homedir, '.agent-portal');

describe('test isolation from the real ~/.agent-portal', () => {
  it('resolves settings and state under the temporary home of the test process', () => {
    assert.notEqual(os.homedir(), os.userInfo().homedir);
    for (let resolved of [
      sharedPortalDir(),
      portalConfigPath(),
      portalStateDir(),
    ]) {
      assert.ok(!resolved.startsWith(realPortalHome + path.sep) && resolved !== realPortalHome, resolved);
    }
  });

  it('refuses a path inside the real home in a test process, with or without the runner variables', () => {
    assert.throws(() => portalStateDir({
      ...process.env,
      PORTAL_STATE_DIR: realPortalHome,
    }), { code: 'real-profile' });
    assert.throws(() => portalConfigPath({
      ...process.env,
      PORTAL_CONFIG_PATH: path.join(realPortalHome, 'agent-portal.json'),
    }), { code: 'real-profile' });
    // A test file is in isolation mode by its entry point too, so an environment without the runner's
    // variables does not lift the refusal.
    assert.throws(() => refuseRealHomeUnderTest(path.join(realPortalHome, 'projects'), {}), { code: 'real-profile' });
  });

  it('leaves nothing behind when a test process used the state of the Portal', () => {
    let preload = fileURLToPath(new URL('../setup/isolated-home.js', import.meta.url));
    let source = new URL('../../src/node/state-graph.js', import.meta.url).href;
    let script = `
      let { getStateGraph } = await import(${JSON.stringify(source)});
      getStateGraph().set('settings/example', true, 'test');
      console.log(process.env.HOME);
    `;
    let home = execFileSync(process.execPath, [
      '--import',
      preload,
      '--input-type=module',
      '--eval',
      script,
    ], {
      encoding: 'utf8',
    }).trim();
    assert.notEqual(home, os.homedir());
    assert.equal(fs.existsSync(path.dirname(home)), false);
  });

  it('drops the variables a running Portal passes to an agent', () => {
    let inherited = {
      AGENT_POOL_DEPTH: '1',
      AGENT_PORTAL_TASK_SECRET: 'dummy',
      PORTAL_CONFIG_REQUIRED: '1',
      PORTAL_DESKTOP_BUNDLE: '/nonexistent/Fixture.app',
      PORTAL_DESKTOP_MANAGED: '1',
      PORTAL_DESKTOP_PID: '1',
      PORTAL_DESKTOP_TRIAL: 'dummy',
      PORTAL_MCP_URL: 'http://127.0.0.1:9/mcp',
      PORTAL_MODE: 'standalone',
      PORTAL_RUNTIME_ACTIVATION: 'dummy',
      PORTAL_RUNTIME_GENERATION: '7',
    };
    let preload = fileURLToPath(new URL('../setup/isolated-home.js', import.meta.url));
    let script = `console.log(JSON.stringify(${JSON.stringify(Object.keys(inherited))}.filter(name => name in process.env)))`;
    let kept = execFileSync(process.execPath, [
      '--import',
      preload,
      '--input-type=module',
      '--eval',
      script,
    ], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ...inherited,
      },
    });
    assert.deepEqual(JSON.parse(kept), []);
  });
});
