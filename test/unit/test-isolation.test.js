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
});
