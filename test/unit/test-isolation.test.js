import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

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
      assert.ok(!resolved.startsWith(realPortalHome), resolved);
    }
  });

  it('refuses a path inside the real home while the test runner is active', () => {
    assert.throws(() => portalStateDir({
      ...process.env,
      PORTAL_STATE_DIR: realPortalHome,
    }), /Test isolation/);
    assert.throws(() => portalConfigPath({
      ...process.env,
      PORTAL_CONFIG_PATH: path.join(realPortalHome, 'agent-portal.json'),
    }), /Test isolation/);
    assert.equal(refuseRealHomeUnderTest(path.join(realPortalHome, 'projects'), {}), path.join(realPortalHome, 'projects'));
  });
});
