import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BUNDLED_RUNTIME_ASSETS, copyBundledRuntimeAssets } from '../../scripts/web-runtime-assets.js';

let ROOT = path.resolve(import.meta.dirname, '..', '..');

test('each listed runtime asset is loaded relative to its module and exists beside it', () => {
  for (let { module, asset } of BUNDLED_RUNTIME_ASSETS) {
    let modulePath = path.join(ROOT, 'node_modules', module);
    let source = fs.readFileSync(modulePath, 'utf8');
    assert.ok(source.includes(`new URL('./${asset}', import.meta.url)`), `${module} loads ${asset} relative to itself`);
    assert.ok(fs.existsSync(path.join(path.dirname(modulePath), asset)), `${asset} exists beside ${module}`);
  }
});

test('the web build copies runtime assets of bundled modules next to the bundle', async () => {
  let tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-portal-runtime-assets-'));
  try {
    let workingDir = path.join(tmp, 'web');
    let bundleDir = path.join(tmp, 'dist');
    let libraryDir = path.join(tmp, 'node_modules', 'symbiote-ui', 'canvas');
    fs.mkdirSync(workingDir);
    fs.mkdirSync(bundleDir);
    fs.mkdirSync(libraryDir, { recursive: true });
    fs.writeFileSync(path.join(libraryDir, 'ForceWorker.js'), 'self.onmessage = () => {};\n');

    let copied = await copyBundledRuntimeAssets({
      metafile: {
        inputs: {
          'app.js': {},
          '../node_modules/symbiote-ui/canvas/ForceLayout.js': {},
        },
      },
      workingDir,
      bundleDir,
    });
    assert.deepEqual(copied, ['ForceWorker.js']);
    assert.equal(fs.readFileSync(path.join(bundleDir, 'ForceWorker.js'), 'utf8'), 'self.onmessage = () => {};\n');

    let none = await copyBundledRuntimeAssets({
      metafile: {
        inputs: {
          'app.js': {},
        },
      },
      workingDir,
      bundleDir: path.join(tmp, 'web'),
    });
    assert.deepEqual(none, [], 'a bundle without the module copies nothing');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the web build script copies the runtime assets before it precompresses the output', () => {
  let script = fs.readFileSync(path.join(ROOT, 'scripts', 'build-web.js'), 'utf8');
  let copyAt = script.indexOf('await copyBundledRuntimeAssets(');
  assert.ok(copyAt > 0);
  assert.ok(copyAt < script.indexOf('await precompressAssets()'));
  assert.ok(copyAt < script.indexOf('await writeBuildManifest('));
});
