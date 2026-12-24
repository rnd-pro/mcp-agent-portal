import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveManagedLayout } from '../../src/node/workspace-lifecycle/layout.js';
import {
  purgeQuarantined,
  quarantinePath,
  restoreQuarantined,
} from '../../src/node/workspace-lifecycle/quarantine.js';

const FIXTURE_BASE = fileURLToPath(new URL('../../tmp/workspace-lifecycle-tests', import.meta.url));
const DAY_MS = 24 * 60 * 60 * 1000;

describe('workspace lifecycle quarantine', () => {
  let projectsRoot;
  let layout;

  beforeEach(() => {
    fs.mkdirSync(FIXTURE_BASE, { recursive: true });
    projectsRoot = fs.mkdtempSync(path.join(FIXTURE_BASE, 'projects-'));
    layout = resolveManagedLayout(projectsRoot);
    fs.mkdirSync(layout.previews, { recursive: true });
    fs.mkdirSync(layout.trash, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(projectsRoot, { recursive: true, force: true });
  });

  function makePreview(name) {
    let dir = path.join(layout.previews, name);
    fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), '<h1>preview</h1>');
    fs.writeFileSync(path.join(dir, 'nested', 'app.js'), 'export {};');
    return dir;
  }

  it('moves a preview into trash with a manifest and removes the source', async () => {
    let source = makePreview('card-1');

    let result = await quarantinePath({ source, layout, entryId: 'q-1', now: 1000, retentionMs: DAY_MS });

    assert.equal(result.ok, true);
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.existsSync(path.join(result.entry.trashPath, 'payload', 'index.html')), true);
    assert.equal(result.entry.fileCount, 2);
    assert.equal(result.entry.retainUntil, 1000 + DAY_MS);
    assert.equal(result.entry.source, source);
  });

  it('restores a quarantined preview to its original path after verifying its digest', async () => {
    let source = makePreview('card-2');
    let { entry } = await quarantinePath({ source, layout, entryId: 'q-2', now: 0, retentionMs: DAY_MS });

    let restored = await restoreQuarantined({ entry });

    assert.equal(restored.ok, true);
    assert.equal(fs.readFileSync(path.join(source, 'nested', 'app.js'), 'utf-8'), 'export {};');
    assert.equal(fs.existsSync(entry.trashPath), false);
  });

  it('refuses to restore when the quarantined content changed', async () => {
    let source = makePreview('card-3');
    let { entry } = await quarantinePath({ source, layout, entryId: 'q-3', now: 0, retentionMs: DAY_MS });
    fs.writeFileSync(path.join(entry.trashPath, 'payload', 'index.html'), 'tampered');

    let restored = await restoreQuarantined({ entry });

    assert.equal(restored.ok, false);
    assert.match(restored.error, /digest mismatch/);
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.existsSync(path.join(entry.trashPath, 'payload')), true);
  });

  it('refuses to restore over an existing path', async () => {
    let source = makePreview('card-4');
    let { entry } = await quarantinePath({ source, layout, entryId: 'q-4', now: 0, retentionMs: DAY_MS });
    fs.mkdirSync(source);

    let restored = await restoreQuarantined({ entry });

    assert.equal(restored.ok, false);
    assert.match(restored.error, /already exists/);
    assert.equal(fs.existsSync(path.join(entry.trashPath, 'payload')), true);
  });

  it('refuses to purge before the retention window ends', async () => {
    let source = makePreview('card-5');
    let { entry } = await quarantinePath({ source, layout, entryId: 'q-5', now: 0, retentionMs: DAY_MS });

    let purged = await purgeQuarantined({ entry, now: DAY_MS - 1 });

    assert.equal(purged.ok, false);
    assert.match(purged.error, /retention/);
    assert.equal(fs.existsSync(path.join(entry.trashPath, 'payload')), true);
  });

  it('purges after retention only when the quarantined copy still matches its manifest', async () => {
    let source = makePreview('card-6');
    let { entry } = await quarantinePath({ source, layout, entryId: 'q-6', now: 0, retentionMs: DAY_MS });

    let purged = await purgeQuarantined({ entry, now: DAY_MS });

    assert.equal(purged.ok, true);
    assert.equal(fs.existsSync(entry.trashPath), false);
  });

  it('never takes anything from the artifacts folder', async () => {
    let kept = path.join(layout.artifacts, 'shop/card-1');
    fs.mkdirSync(kept, { recursive: true });
    fs.writeFileSync(path.join(kept, 'report.md'), 'audited');
    let results = path.join(layout.artifacts, 'shop/card-1+results/tools');
    fs.mkdirSync(results, { recursive: true });
    for (let source of [kept, path.dirname(kept), results, path.dirname(results)]) {
      let result = await quarantinePath({ source, layout, entryId: 'q-8', now: 0, retentionMs: DAY_MS });
      assert.equal(result.ok, false);
    }
    assert.equal(fs.readFileSync(path.join(kept, 'report.md'), 'utf8'), 'audited');
    assert.equal(fs.existsSync(results), true);
  });

  it('refuses to quarantine a path outside the managed previews folder', async () => {
    let outside = path.join(projectsRoot, 'src');
    fs.mkdirSync(outside);

    let result = await quarantinePath({ source: outside, layout, entryId: 'q-7', now: 0, retentionMs: DAY_MS });

    assert.equal(result.ok, false);
    assert.match(result.error, /outside the previews folder/);
    assert.equal(fs.existsSync(outside), true);
  });
});
