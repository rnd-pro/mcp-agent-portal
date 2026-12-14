import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const WEB = path.join(ROOT, 'web');
const APP = path.join(WEB, 'app.js');
const IMPORT_PATTERN = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]/g;

/**
 * @param {string} dir
 * @returns {string[]}
 */
function webModules(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    let file = path.join(dir, entry.name);
    if (entry.isDirectory()) return webModules(file);
    return entry.name.endsWith('.js') ? [file] : [];
  });
}

describe('web entry imports', () => {
  // The entry imports every panel; a panel that imports the entry back closes an import cycle (AP-24).
  it('keeps app.js an entry that no web module imports', () => {
    let importers = webModules(WEB).filter((file) => {
      let source = fs.readFileSync(file, 'utf8');
      return [...source.matchAll(IMPORT_PATTERN)].some(([, specifier]) => path.resolve(path.dirname(file), specifier) === APP);
    }).map((file) => path.relative(ROOT, file));

    assert.deepEqual(importers, []);
    assert.doesNotMatch(fs.readFileSync(APP, 'utf8'), /^export\s/m, 'app.js exports nothing for panels to import');
  });
});
