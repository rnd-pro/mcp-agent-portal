import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { emitJson, installCatalogSpawn, mockProcess, modelFixture } from '../setup/codex-model-catalog.js';

function setProviders(t, providers) {
  let previous = process.env.AGENT_POOL_PROVIDERS;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_POOL_PROVIDERS;
    else process.env.AGENT_POOL_PROVIDERS = previous;
  });
  process.env.AGENT_POOL_PROVIDERS = providers;
}

async function readResponse(route) {
  let result;
  await route({}, {
    writeHead(status) { assert.equal(status, 200); },
    end(body) { result = JSON.parse(body); },
  });
  return result;
}

describe('Codex model discovery', () => {
  beforeEach(() => {
    installCatalogSpawn();
  });

  afterEach(() => {
    mock.restoreAll();
  });

  it('performs the handshake, follows pagination, filters hidden models, and caches normalized data', async () => {
    let writes = [];
    mock.restoreAll();
    installCatalogSpawn({ writes });
    let discovery = await import('../../src/node/adapters/codex-discovery.js');
    discovery.clearCodexDiscoveryCache();

    let models = await discovery.discoverCodexModels();

    assert.deepEqual(models.map(model => model.id), ['gpt-sol-1', 'gpt-luna-1']);
    assert.deepEqual(
      discovery.getCachedCodexModels({ includeHidden: true }).map(model => model.id),
      ['gpt-sol-1', 'gpt-luna-1', 'codex-auto-review'],
    );
    assert.equal(discovery.getCodexDiscoveryStatus().status, 'ready');
    assert.deepEqual(writes[1], { jsonrpc: '2.0', method: 'initialized' });
    assert.equal(writes[2].params.limit, 100);
    assert.equal(writes[3].params.cursor, 'page-2');

    await discovery.discoverCodexModels();
    assert.equal(writes.filter(request => request.method === 'initialize').length, 1);
  });

  it('surfaces process exit detail without losing discovery status', async () => {
    mock.restoreAll();
    mock.method(childProcess, 'spawn', () => {
      let processHandle = mockProcess();
      process.nextTick(() => {
        processHandle.stderr.emit('data', 'authentication required');
        processHandle.emit('exit', 1);
      });
      return processHandle;
    });
    let discovery = await import('../../src/node/adapters/codex-discovery.js');
    discovery.clearCodexDiscoveryCache();

    await assert.rejects(() => discovery.discoverCodexModels(), /authentication required/);
    assert.equal(discovery.getCodexDiscoveryStatus().status, 'error');
    assert.match(discovery.getCodexDiscoveryStatus().error, /exited before model discovery/);
  });

  it('times out and cleans up the child process and listeners', async t => {
    mock.restoreAll();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let processHandle = mockProcess();
    mock.method(childProcess, 'spawn', () => processHandle);
    let discovery = await import('../../src/node/adapters/codex-discovery.js');
    discovery.clearCodexDiscoveryCache();

    let pending = discovery.discoverCodexModels();
    t.mock.timers.tick(5000);

    await assert.rejects(pending, /timed out after 5000ms/);
    assert.equal(processHandle.stdin.end.mock.callCount(), 1);
    assert.equal(processHandle.kill.mock.callCount(), 1);
    assert.equal(processHandle.stdout.listenerCount('data'), 0);
    assert.equal(processHandle.listenerCount('exit'), 0);
  });

  it('rejects malformed JSON and malformed result structures', async () => {
    mock.restoreAll();
    let processHandle = mockProcess((request, activeProcess) => {
      if (request.method === 'initialize') {
        emitJson(activeProcess, { jsonrpc: '2.0', id: 1, result: {} });
      } else if (request.method === 'model/list') {
        emitJson(activeProcess, { jsonrpc: '2.0', id: request.id, result: { data: 'invalid' } });
      }
    });
    mock.method(childProcess, 'spawn', () => processHandle);
    let discovery = await import('../../src/node/adapters/codex-discovery.js');
    discovery.clearCodexDiscoveryCache();

    await assert.rejects(() => discovery.discoverCodexModels(), /result.data must be an array/);

    mock.restoreAll();
    processHandle = mockProcess();
    mock.method(childProcess, 'spawn', () => {
      process.nextTick(() => processHandle.stdout.emit('data', 'not-json\n'));
      return processHandle;
    });
    discovery.clearCodexDiscoveryCache();
    await assert.rejects(() => discovery.discoverCodexModels(), /Malformed JSON/);
  });

  it('rejects schema-invalid model fields instead of coercing them', async () => {
    mock.restoreAll();
    mock.method(childProcess, 'spawn', () => mockProcess((request, processHandle) => {
      if (request.method === 'initialize') {
        emitJson(processHandle, { jsonrpc: '2.0', id: 1, result: {} });
      } else if (request.method === 'model/list') {
        emitJson(processHandle, {
          jsonrpc: '2.0',
          id: request.id,
          result: { data: [modelFixture('invalid-model', { hidden: 'false' })] },
        });
      }
    }));
    let discovery = await import('../../src/node/adapters/codex-discovery.js');
    discovery.clearCodexDiscoveryCache();

    await assert.rejects(() => discovery.discoverCodexModels(), /hidden must be a boolean/);
  });

  it('requires schema booleans and known input modalities', async () => {
    let invalidModels = [
      modelFixture('missing-default-flag', { isDefault: undefined }),
      modelFixture('invalid-modality', { inputModalities: ['audio'] }),
    ];
    let discovery = await import('../../src/node/adapters/codex-discovery.js');

    for (let invalidModel of invalidModels) {
      mock.restoreAll();
      mock.method(childProcess, 'spawn', () => mockProcess((request, processHandle) => {
        if (request.method === 'initialize') emitJson(processHandle, { id: 1, result: {} });
        if (request.method === 'model/list') {
          emitJson(processHandle, { id: request.id, result: { data: [invalidModel] } });
        }
      }));
      discovery.clearCodexDiscoveryCache();
      await assert.rejects(() => discovery.discoverCodexModels(), /isDefault must be a boolean|inputModalities must contain only/);
    }
  });

  it('returns stale data during background refresh and records a failed refresh', async t => {
    mock.restoreAll();
    t.mock.timers.enable({ apis: ['Date'] });
    let spawnCount = 0;
    mock.method(childProcess, 'spawn', () => {
      spawnCount += 1;
      if (spawnCount === 1) {
        return mockProcess((request, processHandle) => {
          if (request.method === 'initialize') emitJson(processHandle, { jsonrpc: '2.0', id: 1, result: {} });
          if (request.method === 'model/list') {
            emitJson(processHandle, { jsonrpc: '2.0', id: request.id, result: { data: [modelFixture('cached-model')] } });
          }
        });
      }
      let processHandle = mockProcess();
      process.nextTick(() => processHandle.emit('error', new Error('refresh failed')));
      return processHandle;
    });
    let discovery = await import('../../src/node/adapters/codex-discovery.js');
    discovery.clearCodexDiscoveryCache();
    await discovery.discoverCodexModels();
    t.mock.timers.tick(31000);

    let stale = await discovery.discoverCodexModels();
    assert.equal(stale[0].id, 'cached-model');
    assert.equal(discovery.getCodexDiscoveryStatus().status, 'refreshing');
    for (let attempt = 0; attempt < 5 && discovery.getCodexDiscoveryStatus().status === 'refreshing'; attempt += 1) {
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(discovery.getCodexDiscoveryStatus().status, 'stale');
    assert.match(discovery.getCodexDiscoveryStatus().error, /refresh failed/);
  });

  it('forces and awaits a fresh query even while the cache is fresh', async () => {
    mock.restoreAll();
    let generation = 0;
    mock.method(childProcess, 'spawn', () => {
      generation += 1;
      return mockProcess((request, processHandle) => {
        if (request.method === 'initialize') emitJson(processHandle, { jsonrpc: '2.0', id: 1, result: {} });
        if (request.method === 'model/list') {
          emitJson(processHandle, { jsonrpc: '2.0', id: request.id, result: { data: [modelFixture(`model-${generation}`)] } });
        }
      });
    });
    let discovery = await import('../../src/node/adapters/codex-discovery.js');
    discovery.clearCodexDiscoveryCache();

    assert.equal((await discovery.discoverCodexModels())[0].id, 'model-1');
    assert.equal((await discovery.discoverCodexModels({ force: true }))[0].id, 'model-2');
    assert.equal(generation, 2);
  });

  it('keeps isolated imports and reads passive, including auth hints, until an explicit refresh', async t => {
    setProviders(t, 'claude,codex,antigravity,kimi,opencode');
    let discovery = await import('../../src/node/adapters/codex-discovery.js');
    discovery.clearCodexDiscoveryCache();
    let unexpected = [];
    let refuse = command => {
      unexpected.push(command);
      throw new Error('Unexpected provider call');
    };
    mock.method(childProcess, 'execFile', refuse);
    mock.method(childProcess, 'execFileSync', refuse);
    mock.method(globalThis, 'fetch', refuse);
    // The adapters and auth readers use both named and default child_process imports.
    syncBuiltinESMExports();
    t.after(() => {
      mock.restoreAll();
      syncBuiltinESMExports();
    });
    let { createCoreRoutes } = await import('../../src/node/server/routes/core-routes.js');
    let { createSettingsRoutes } = await import('../../src/node/server/routes/settings-routes.js');
    let types = createCoreRoutes({})['GET /api/adapter/types'];
    let settings = createSettingsRoutes();
    let read = settings['GET /api/settings/models'];
    let cold = await readResponse(types);
    let initial = await readResponse(read);

    assert.equal(childProcess.spawn.mock.callCount(), 0);
    assert.deepEqual(unexpected, []);
    assert.deepEqual(initial.codexModels, []);
    assert.deepEqual(initial.codexDiscovery, { status: 'stale', error: null, timestamp: 0 });
    assert.deepEqual(cold.metadata.codex.discovery, initial.codexDiscovery);
    assert.equal(initial.providerAuth.providers.claude.loggedIn, null);
    assert.equal(initial.providerAuth.providers.opencode.version, null);
    assert.ok(initial.userModels);
    assert.ok(initial.defaultModels);

    let refreshed = await readResponse(settings['POST /api/settings/models/refresh']);
    assert.equal(refreshed.ok, true);
    for (let response of [initial, refreshed]) {
      assert.equal(response.providerAuth.providers.claude.installed, null);
      assert.equal(response.providerAuth.providers.opencode.installed, null);
    }
    assert.equal(refreshed.codexDiscovery.status, 'ready');
    assert.deepEqual(refreshed.codexModels.map(model => model.id), ['gpt-sol-1', 'gpt-luna-1']);
    let warm = await readResponse(types);
    let cached = await readResponse(read);
    assert.deepEqual(warm.metadata.codex.models, refreshed.codexModels);
    assert.deepEqual(cached.codexModels, refreshed.codexModels);
    assert.deepEqual(cached.codexDiscovery, refreshed.codexDiscovery);

    t.mock.timers.enable({ apis: ['Date'], now: refreshed.codexDiscovery.timestamp });
    t.mock.timers.tick(31000);
    let expired = await readResponse(read);
    assert.equal(expired.codexDiscovery.status, 'stale');
    assert.deepEqual(expired.codexModels, refreshed.codexModels);
    assert.deepEqual((await readResponse(types)).metadata.codex.discovery, expired.codexDiscovery);
    assert.deepEqual(childProcess.spawn.mock.calls.map(call => call.arguments[0]), ['codex']);
    assert.deepEqual(unexpected, []);
  });

  it('neither starts nor reports Codex discovery while the policy disables Codex', async t => {
    setProviders(t, 'claude');
    let { createCoreRoutes } = await import('../../src/node/server/routes/core-routes.js');
    let { createSettingsRoutes } = await import('../../src/node/server/routes/settings-routes.js');
    let routes = createSettingsRoutes({
      getProviderAuthStatus: () => ({ providers: {} }),
    });
    let types = await readResponse(createCoreRoutes({})['GET /api/adapter/types']);
    let models = await readResponse(routes['GET /api/settings/models']);
    let refresh = await readResponse(routes['POST /api/settings/models/refresh']);

    assert.equal(childProcess.spawn.mock.callCount(), 0);
    assert.equal(types.metadata.codex, undefined);
    for (let payload of [models, refresh]) {
      assert.deepEqual(payload.codexDiscovery, { status: 'disabled', error: null });
      assert.deepEqual(payload.providers.enabled, ['claude']);
      assert.deepEqual(payload.providerAuth, { providers: {} });
    }
    assert.deepEqual(refresh.errors, {}, 'a disabled provider is no discovery failure');
  });

  it('awaits cold Codex discovery and reuses the cache in the ordinary profile', t => {
    // A separate process exercises the ordinary profile without changing the test runner's guards.
    let home = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-models-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    let bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    let script = `
      import { installCatalogSpawn } from './test/setup/codex-model-catalog.js';
      globalThis.fetch = () => { throw new Error('Unexpected network call'); };
      let spawn = installCatalogSpawn();
      let { createCoreRoutes } = await import('./src/node/server/routes/core-routes.js');
      let route = createCoreRoutes({})['GET /api/adapter/types'];
      let reads = [];
      let response = {
        writeHead() {},
        end(body) {
          let launches = spawn.mock.calls.map(call => call.arguments[0]);
          reads.push({ launches, codex: JSON.parse(body).metadata.codex });
        },
      };
      await route({}, response);
      process.env.AGENT_POOL_PROVIDERS = 'claude,codex';
      await route({}, response);
      await route({}, response);
      process.stdout.write(JSON.stringify(reads));
    `;
    let result = childProcess.execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: path.resolve(import.meta.dirname, '../..'),
      env: { HOME: home, USERPROFILE: home, PATH: bin, AGENT_POOL_PROVIDERS: 'claude' },
      encoding: 'utf8',
      timeout: 15000,
    });
    let [disabled, cold, warm] = JSON.parse(result);
    assert.deepEqual(disabled, { launches: [] });
    assert.deepEqual(cold.launches, ['codex']);
    assert.equal(cold.codex.discovery.status, 'ready');
    let models = cold.codex.parameters.find(parameter => parameter.id === 'model').options;
    assert.ok(models.some(option => option.val === 'gpt-sol-1'));
    assert.deepEqual(
      cold.codex.parameters.find(parameter => parameter.id === 'reasoningEffort').optionsByModel.default,
      ['default', 'low', 'high'],
    );
    assert.deepEqual(warm, cold);
  });
});

describe('Codex direct adapter settings', () => {
  afterEach(() => mock.restoreAll());

  it('rejects malformed settings and trims default sentinels', async () => {
    let { createCodexAdapter } = await import('../../src/node/adapters/codex.js');
    let adapter = createCodexAdapter();
    await assert.rejects(() => adapter.run({ prompt: 'test', reasoningEffort: 123 }), /must be a string/);
    await assert.rejects(() => adapter.run({ prompt: 'test', serviceTier: '   ' }), /non-empty string/);
  });

  it('places normalized settings before the final prompt argument', async () => {
    let capturedArgs;
    mock.method(childProcess, 'spawn', (_command, args) => {
      capturedArgs = args;
      let processHandle = mockProcess();
      process.nextTick(() => {
        processHandle.stdout.emit('data', `${JSON.stringify({ type: 'turn.completed', usage: {} })}\n`);
        processHandle.emit('close', 0);
      });
      return processHandle;
    });
    let { createCodexAdapter } = await import('../../src/node/adapters/codex.js');
    let adapter = createCodexAdapter();

    await adapter.run({
      prompt: 'Write tests',
      model: 'gpt-5.6-sol',
      reasoningEffort: ' high ',
      serviceTier: ' priority ',
    });

    assert.equal(capturedArgs.at(-1).includes('Write tests'), true);
    assert.deepEqual(capturedArgs.slice(-5, -1), [
      '-c',
      'model_reasoning_effort=high',
      '-c',
      'service_tier=priority',
    ]);
  });

  it('does not forward a trimmed default model sentinel', async () => {
    let capturedArgs;
    mock.method(childProcess, 'spawn', (_command, args) => {
      capturedArgs = args;
      let processHandle = mockProcess();
      process.nextTick(() => {
        processHandle.stdout.emit('data', `${JSON.stringify({ type: 'turn.completed', usage: {} })}\n`);
        processHandle.emit('close', 0);
      });
      return processHandle;
    });
    let { createCodexAdapter } = await import('../../src/node/adapters/codex.js');

    await createCodexAdapter().run({ prompt: 'Use the default', model: ' default ' });

    assert.equal(capturedArgs.includes('--model'), false);
  });
});
