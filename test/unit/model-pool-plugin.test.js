import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

let tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-pool-plugin-'));
process.env.PORTAL_CONFIG_PATH = path.join(tmpDir, 'agent-portal.json');
process.env.PORTAL_STATE_DIR = path.join(tmpDir, 'state');

const TOKEN_ENV = 'MPG_TEST_PLUGIN_TOKEN';
const TOKEN = 'plugin-test-token-value';

let plugin = await import('../../src/node/plugins/model-pool/index.js');
let { AdapterPool } = await import('../../src/node/adapters/pool.js');
let { registerAdapter, resolveAdapter } = await import('../../src/node/adapters/registry.js');

/** A fake gateway: answers like model-pool-gateway for one tenant token. */
function startFakeGateway({ token = TOKEN, chatStatus = 200 } = {}) {
  let calls = [];
  let server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      calls.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        json: body ? JSON.parse(body) : null,
      });
      let send = (status, payload, headers = {}) => {
        res.writeHead(status, {
          'content-type': 'application/json',
          ...headers,
        });
        res.end(JSON.stringify(payload));
      };
      if (req.url === '/healthz') return send(200, { ok: true });
      if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: { code: 'gateway_unauthorized' } });
      if (req.url === '/v1/pool/status') return send(200, { tenant: 'harness', pools: [] });
      if (chatStatus !== 200) {
        return send(chatStatus, {
          error: {
            code: 'no_free_route',
            message: 'no route of this pool is admitted',
          },
        });
      }
      send(200, {
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'PONG',
            },
          },
        ],
        usage: { total_tokens: 7 },
      }, {
        'x-workspace-provenance-id': 'gw-test',
        'x-workspace-route-provider': 'openrouter',
        'x-workspace-route-model': 'free/model:free',
        'x-workspace-attempts': '1',
        'x-workspace-fallback': 'none',
      });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}`,
      calls,
      close: () => new Promise((done) => {
        server.closeAllConnections();
        server.close(done);
      }),
    }));
  });
}

after(() => {
  fs.rmSync(tmpDir, {
    recursive: true,
    force: true,
  });
});

describe('model-pool plugin', () => {
  it('does not let a plugin replace a built-in adapter', () => {
    assert.throws(() => registerAdapter('claude', () => ({})), /built in/);
  });

  describe('attached to a running gateway', () => {
    let gateway;
    before(async () => {
      gateway = await startFakeGateway();
      process.env[TOKEN_ENV] = TOKEN;
      await plugin.init({}, {
        url: gateway.url,
        tokenEnv: TOKEN_ENV,
      });
    });
    after(async () => {
      await plugin.destroy();
      delete process.env[TOKEN_ENV];
      await gateway.close();
    });

    it('serves an adapter through the AdapterPool with route provenance', async () => {
      let pool = new AdapterPool({});
      let adapter = pool.acquire('model-pool');
      assert.ok(adapter, 'the model-pool adapter is available');
      let result = await adapter.run({ prompt: 'ping' });
      assert.equal(result.exitCode, 0);
      assert.equal(result.response, 'PONG');
      assert.equal(result.provenance.routeModel, 'free/model:free');
      let chat = gateway.calls.find((call) => call.url === '/v1/chat/completions');
      assert.equal(chat.authorization, `Bearer ${TOKEN}`);
      assert.equal(chat.json.model, 'workspace/free-auto');
      assert.equal(chat.json.stream, false);
      assert.deepEqual(chat.json.messages, [
        {
          role: 'user',
          content: 'ping',
        },
      ]);
    });

    it('reports status without the token value', async () => {
      let status = await plugin.getStatus();
      assert.equal(status.service.mode, 'attached');
      assert.equal(status.service.token, 'env');
      assert.equal(status.pool.tenant, 'harness');
      assert.ok(!JSON.stringify(status).includes(TOKEN));
    });
  });

  it('turns gateway refusals into a failed run with the gateway code', async () => {
    let gateway = await startFakeGateway({ chatStatus: 503 });
    process.env[TOKEN_ENV] = TOKEN;
    try {
      await plugin.init({}, {
        url: gateway.url,
        tokenEnv: TOKEN_ENV,
      });
      let result = await resolveAdapter('model-pool')({}).run({ prompt: 'ping' });
      assert.equal(result.exitCode, 1);
      assert.match(result.errors[0], /model-pool:no_free_route/);
    } finally {
      await plugin.destroy();
      delete process.env[TOKEN_ENV];
      await gateway.close();
    }
    assert.throws(() => resolveAdapter('model-pool'), /Unknown adapter type/);
  });

  it('reports an unreachable gateway when no service is configured', async () => {
    await plugin.init({}, {
      url: 'http://127.0.0.1:9',
      tokenEnv: TOKEN_ENV,
    });
    try {
      let result = await resolveAdapter('model-pool')({}).run({ prompt: 'ping' });
      assert.equal(result.exitCode, 1);
      assert.match(result.errors[0], /no gateway answers/);
    } finally {
      await plugin.destroy();
    }
  });

  it('starts the configured gateway with a minted 0600 token and stops it on destroy', async () => {
    let entry = path.join(tmpDir, 'fake-gateway.js');
    fs.writeFileSync(entry, `
      import http from 'node:http';
      import { parseArgs } from 'node:util';
      let { values } = parseArgs({ allowPositionals: true, options: { port: { type: 'string' }, config: { type: 'string' }, state: { type: 'string' }, ledger: { type: 'string' }, 'parent-pid': { type: 'string' } } });
      let token = process.env.${TOKEN_ENV};
      http.createServer((req, res) => {
        if (req.url === '/healthz') return res.end(JSON.stringify({ ok: true }));
        let ok = req.headers.authorization === 'Bearer ' + token;
        res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
        res.end(JSON.stringify(ok ? { choices: [{ message: { content: 'STARTED ' + values.state } }] } : { error: { code: 'gateway_unauthorized' } }));
      }).listen(Number(values.port), '127.0.0.1');
    `);
    let configFile = path.join(tmpDir, 'gateway.json');
    fs.writeFileSync(configFile, '{}');
    let probe = await startFakeGateway();
    let port = new URL(probe.url).port;
    await probe.close();

    await plugin.init({}, {
      url: `http://127.0.0.1:${port}`,
      tokenEnv: TOKEN_ENV,
      service: {
        entry,
        config: configFile,
      },
    });
    let status = await plugin.getStatus();
    try {
      assert.equal(status.service.mode, 'owned');
      assert.equal(status.service.token, 'file');
      let tokenFile = path.join(tmpDir, 'model-pool', 'tenant-token');
      assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
      let result = await resolveAdapter('model-pool')({}).run({ prompt: 'ping' });
      assert.equal(result.exitCode, 0);
      assert.equal(result.response, `STARTED ${path.join(tmpDir, 'model-pool', 'state.json')}`);
    } finally {
      await plugin.destroy();
    }
    assert.throws(() => process.kill(status.service.pid, 0), /ESRCH/);
  });
});
