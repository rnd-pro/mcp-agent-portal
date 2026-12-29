import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { buildRelease } from '../../scripts/diagnostics/runtime-continuity-rehearsal-parts.js';
import { candidateSource, releasesSource } from '../../scripts/diagnostics/runtime-update-rehearsal-parts.js';
import { readBuildIdentity } from '../../src/node/runtime-continuity/build-identity.js';

const SOURCE = path.join(import.meta.dirname, '..', '..', 'src', 'node');
const IMPORTS = /import\s*\{([^}]*)\}\s*from\s*'[^']*\/([^/']+)'/g;

function importedNames() {
  let names = new Map();
  for (let entry of fs.readdirSync(SOURCE, { recursive: true })) {
    if (!entry.endsWith('.js')) continue;
    for (let [, list, module] of fs.readFileSync(path.join(SOURCE, entry), 'utf8').matchAll(IMPORTS)) {
      let known = names.get(module) ?? new Set();
      for (let item of list.split(',')) {
        let name = item.trim().split(/\s+as\s+/)[0];
        if (name) known.add(name);
      }
      names.set(module, known);
    }
  }
  return names;
}

describe('update rehearsal', () => {
  let candidate = {
    commit: 'a'.repeat(40),
    digest: 'b'.repeat(64),
  };
  let standIns = {
    'desktop-candidate.js': candidateSource(candidate),
    'development-releases.js': releasesSource(candidate),
  };

  for (let [module, source] of Object.entries(standIns)) {
    it(`has a stand-in for every import from ${module}`, async () => {
      let provided = Object.keys(await import(`data:text/javascript,${encodeURIComponent(source)}`));
      let imported = [...importedNames().get(module) ?? []];
      assert.ok(imported.length > 0);
      assert.deepEqual(imported.filter(name => !provided.includes(name)), []);
    });
  }

  it('builds a release that the product can identify', t => {
    let root = fs.mkdtempSync(path.join(os.tmpdir(), 'rehearsal-release-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    let from = path.join(root, 'from');
    let to = path.join(root, 'to');
    fs.mkdirSync(from);
    fs.writeFileSync(path.join(from, 'package.json'), JSON.stringify({
      name: 'portal',
      version: '1.0.0-alpha.1',
    }));
    buildRelease(from, to, {
      commit: candidate.commit,
      version: '1.0.0-alpha.1.1',
      stateSchema: 1,
    });
    let identity = readBuildIdentity(to);
    assert.equal(identity.commit, candidate.commit);
    assert.equal(identity.version, '1.0.0-alpha.1.1');
  });
});
