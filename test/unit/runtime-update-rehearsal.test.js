import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { candidateSource, releasesSource } from '../../scripts/diagnostics/runtime-update-rehearsal-parts.js';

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
});
