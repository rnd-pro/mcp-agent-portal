// Partial operation profiles in the resource editor: a field the saved profile does not set shows the value
// Agent Pool inherits for it (placeholder and source note), apart from an explicit 0, and an edit stores only
// the edited field, so clearing GPU or disk returns it to the inherited value instead of writing 0.
// Runs under the isolated-home preload: the settings file is in the test's temporary home.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { portalConfigPath } from '../../src/node/ops/portal-paths.js';
import { readHostProfiles } from '../../src/node/resource-policy/host-profiles.js';
import { profileRow, profileWithField } from '../../web/panels/GroupManager/host-profile-rows.js';

let t = (key, params) => (params ? `${key} ${Object.values(params).join(' ')}` : key);
let exclusiveList = text => text.split(',').map(key => key.trim()).filter(Boolean);

describe('partial operation profiles', () => {
  it('gives the editor the values each unset field inherits, as Agent Pool resolves them', () => {
    fs.mkdirSync(portalConfigPath().replace(/\/[^/]+$/, ''), { recursive: true });
    fs.writeFileSync(portalConfigPath(), JSON.stringify({
      mcpServers: {},
      agentPortal: {
        hostResources: {
          profiles: {
            'nightly-e2e': {
              cpu: 2,
              ramMb: 2048,
              isolation: 'sandbox',
            },
            render: {
              gpu: 0,
            },
          },
        },
      },
    }));
    let data = readHostProfiles();
    assert.ok(data.inherited, 'the editor receives inherited values');
    for (let field of ['gpu', 'diskMb', 'light', 'test']) {
      assert.deepEqual(data.inherited['nightly-e2e'][field], data.effective['nightly-e2e'][field], field);
    }
    assert.equal(data.inherited.render.gpu, data.builtIn.render.gpu);
  });

  it('shows an inherited value apart from an explicit 0', () => {
    let inherited = {
      cpu: 1,
      ramMb: 512,
      gpu: 0,
      diskMb: 0,
      exclusive: [],
      light: true,
      isolation: 'isolated',
      test: true,
    };
    let partial = profileRow('nightly-e2e', {
      cpu: 2,
      ramMb: 2048,
    }, inherited, t);
    assert.equal(partial.gpu, '', 'not set: empty, not 0');
    assert.equal(partial.gpuInherited, '0');
    assert.equal(partial.diskMb, '');
    assert.match(partial.source, /host\.profiles\.inherits host\.profiles\.gpu: 0; host\.profiles\.diskMb: 0/);

    let explicit = profileRow('nightly-e2e', {
      cpu: 2,
      gpu: 0,
    }, inherited, t);
    assert.equal(explicit.gpu, '0', 'an explicit 0 shows as 0');
    assert.doesNotMatch(explicit.source, /host\.profiles\.gpu/);
    assert.equal(profileRow('light-test', undefined, inherited, t).cpu, '1', 'an unsaved built-in shows its values');
  });

  it('stores only the edited field and returns a cleared number to its inherited value', () => {
    let saved = profileWithField({
      cpu: 2,
      gpu: 1,
    }, 'gpu', '', exclusiveList);
    assert.deepEqual(saved, {
      cpu: 2,
    });
    assert.deepEqual(profileWithField(undefined, 'diskMb', '0', exclusiveList), {
      diskMb: 0,
    });
    assert.deepEqual(profileWithField({
      cpu: 2,
    }, 'isolation', 'sandbox', exclusiveList), {
      cpu: 2,
      isolation: 'sandbox',
    });
  });
});
