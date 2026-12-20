// Settings file safety through the config store and the settings-history routes, on a synthetic settings
// file in a temporary folder: backups before changes, an invalid file kept, schema refusal, and a rollback
// that needs a fresh preview.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { addProject, readConfig, setGlobalSettings, updateConfig } from '../../src/node/config-store.js';
import { portalConfigErrors, portalConfigFile } from '../../src/node/ops/config-file.js';
import { createConfigHistoryRoutes } from '../../src/node/server/routes/config-history-routes.js';

const SECRET = 'sentinel-gateway-token-0001';

/**
 * @param {Function} handler
 * @param {object} [body]
 * @returns {Promise<{status: number, body: any}>}
 */
async function call(handler, body) {
  let req = Readable.from(body ? [JSON.stringify(body)] : []);
  let result = {};
  let res = {
    writeHead(status) {
      result.status = status;
    },
    end(text) {
      result.body = JSON.parse(text);
    },
  };
  await handler(req, res);
  return /** @type {{status: number, body: any}} */ (result);
}

describe('settings file safety', () => {
  let dir;
  let savedPath;
  let configPath;
  let routes = createConfigHistoryRoutes();

  before(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'config-file-safety-')));
    configPath = path.join(dir, 'agent-portal.json');
    savedPath = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_CONFIG_PATH = configPath;
  });

  after(() => {
    if (savedPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = savedPath;
    fs.rmSync(dir, {
      recursive: true,
      force: true,
    });
  });

  it('keeps a private backup and a value-free history entry for each change', () => {
    addProject({
      name: 'demo',
      path: '/work/demo',
    });
    setGlobalSettings({ gatewayToken: SECRET });
    setGlobalSettings({ gatewayToken: 'rotated-sentinel' });
    setGlobalSettings({ gatewayToken: 'rotated-sentinel' });
    let store = portalConfigFile();
    assert.equal(store.listBackups().length, 2, 'an unchanged write keeps no extra backup');
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(store.backupDir).mode & 0o777, 0o700);
    let history = fs.readFileSync(path.join(store.backupDir, 'history.jsonl'), 'utf8');
    assert.ok(!history.includes(SECRET));
    assert.ok(history.includes('settings.gatewayToken'));
  });

  it('refuses a structurally invalid change and keeps the file', () => {
    let before = fs.readFileSync(configPath, 'utf8');
    assert.throws(() => updateConfig((config) => {
      config.projects = 'not a list';
    }), { code: 'schema' });
    assert.equal(fs.readFileSync(configPath, 'utf8'), before);
    assert.deepEqual(portalConfigErrors([]), ['settings must be a JSON object']);
  });

  it('never replaces a settings file that does not parse with defaults', () => {
    let good = fs.readFileSync(configPath, 'utf8');
    fs.writeFileSync(configPath, '{"projects": [');
    assert.throws(() => readConfig(), /Failed to parse config/);
    assert.throws(() => addProject({
      name: 'other',
      path: '/work/other',
    }), { code: 'invalid-file' });
    assert.equal(fs.readFileSync(configPath, 'utf8'), '{"projects": [');
    fs.writeFileSync(configPath, good);
  });

  it('lists versions, previews a rollback without secrets and restores only with a fresh confirmation', async () => {
    let listed = await call(routes['GET /api/settings/config-history']);
    assert.equal(listed.status, 200);
    let oldest = listed.body.backups.at(-1);
    let preview = await call(routes['POST /api/settings/config-history/preview'], { backupId: oldest.id });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.valid, true);
    assert.ok(!JSON.stringify(preview.body).includes(SECRET));

    setGlobalSettings({ theme: 'dark' });
    let stale = await call(routes['POST /api/settings/config-history/rollback'], {
      backupId: oldest.id,
      confirmToken: preview.body.confirmToken,
    });
    assert.equal(stale.status, 409);

    let fresh = await call(routes['POST /api/settings/config-history/preview'], { backupId: oldest.id });
    let restored = await call(routes['POST /api/settings/config-history/rollback'], {
      backupId: oldest.id,
      confirmToken: fresh.body.confirmToken,
    });
    assert.equal(restored.status, 200);
    assert.equal(readConfig().settings, undefined);
    assert.equal(readConfig().projects[0].path, '/work/demo');

    let unknown = await call(routes['POST /api/settings/config-history/preview'], { backupId: '../agent-portal.json' });
    assert.equal(unknown.status, 404);
  });
});
