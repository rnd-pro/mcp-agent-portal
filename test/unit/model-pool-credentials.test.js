import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

let tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-pool-credentials-'));
process.env.PORTAL_CONFIG_PATH = path.join(tmpDir, 'agent-portal.json');
process.env.PORTAL_STATE_DIR = path.join(tmpDir, 'state');

const TOKEN_ENV = 'MPG_TEST_CREDENTIALS_TOKEN';
const TOKEN = 'credentials-test-token';
const DUMMY_KEY = 'dummy-test-key-0123456789';

let { createKeychain } = await import('../../src/node/ops/keychain.js');
let { describeCredentials } = await import('../../src/node/plugins/model-pool/credentials.js');
let plugin = await import('../../src/node/plugins/model-pool/index.js');
let { createModelPoolRoutes } = await import('../../src/node/server/routes/model-pool-routes.js');

const POOL_STATUS = {
  tenant: 'harness',
  providers: [
    {
      id: 'openrouter',
      label: 'OpenRouter',
      credential: {
        env: 'OPENROUTER_API_KEY',
        keychain: 'mpg.test.shared',
        present: true,
      },
    },
    {
      id: 'openrouter-team',
      label: 'OpenRouter',
      credential: {
        env: 'OPENROUTER_API_KEY',
        keychain: 'mpg.test.shared',
        present: true,
      },
    },
    {
      id: 'nim',
      label: 'NVIDIA NIM',
      credential: {
        env: 'NVIDIA_API_KEY',
        keychain: 'mpg.test.nim',
        present: false,
      },
    },
    {
      id: 'local',
      label: 'Local',
      credential: {
        env: 'LOCAL_KEY',
        keychain: null,
        present: false,
      },
    },
  ],
  pools: [
    {
      id: 'free',
      label: 'Free Models',
      routes: [
        { provider: 'openrouter' },
        { provider: 'nim' },
      ],
    },
    {
      id: 'team',
      label: 'Team',
      routes: [
        { provider: 'openrouter-team' },
      ],
    },
  ],
};

/** A fake `security` binary: records calls, keeps items in memory. */
function fakeSecurity(items = new Map()) {
  let calls = [];
  let run = (args, input) => {
    calls.push({
      args,
      input,
    });
    if (args[0] === 'find-generic-password') {
      let item = items.get(args[args.indexOf('-s') + 1]);
      if (!item) {
        return {
          status: 44,
          stdout: '',
          stderr: 'not found',
        };
      }
      return {
        status: 0,
        stdout: `keychain: "login.keychain-db"\nattributes:\n    "acct"<blob>=${item.account === null ? '<NULL>' : `"${item.account}"`}\n`,
        stderr: '',
      };
    }
    if (args[0] === '-i') {
      let match = /-s (\S+) -a "([^"]*)"(?: -l \S+)? -w (\S+)\n$/.exec(input);
      items.set(match[1], {
        account: match[2],
        value: match[3],
      });
      return {
        status: 0,
        stdout: '',
        stderr: '',
      };
    }
    throw new Error(`unexpected security call ${args.join(' ')}`);
  };
  return {
    calls,
    items,
    run,
  };
}

after(() => {
  fs.rmSync(tmpDir, {
    recursive: true,
    force: true,
  });
});

describe('system Keychain helper', () => {
  it('writes through stdin only and keeps the account of an existing item', () => {
    let security = fakeSecurity(new Map([
      [
        'mpg.test.shared',
        {
          account: 'owner',
          value: 'old',
        },
      ],
    ]));
    let keychain = createKeychain({
      run: security.run,
      platform: 'darwin',
    });
    keychain.write('mpg.test.shared', DUMMY_KEY);
    keychain.write('mpg.test.new', DUMMY_KEY);
    for (let call of security.calls) assert.ok(!call.args.join(' ').includes(DUMMY_KEY), 'the key never appears in argv');
    assert.equal(security.items.get('mpg.test.shared').account, 'owner');
    assert.equal(security.items.get('mpg.test.new').account, 'agent-portal');
    assert.match(security.calls.find((call) => call.input?.includes('mpg.test.new')).input, / -l mpg\.test\.new /);
    assert.doesNotMatch(security.calls.find((call) => call.input?.includes('mpg.test.shared')).input, / -l /, 'an existing label is kept');
  });

  it('refuses unsafe names, values and accounts, and platforms without a Keychain', () => {
    let keychain = createKeychain({
      run: fakeSecurity(new Map([
        [
          'mpg.test.noaccount',
          {
            account: null,
          },
        ],
      ])).run,
      platform: 'darwin',
    });
    assert.throws(() => keychain.write('bad name; rm', DUMMY_KEY), { code: 'invalid_service' });
    assert.throws(() => keychain.write('mpg.test.x', 'short'), { code: 'invalid_value' });
    assert.throws(() => keychain.write('mpg.test.x', 'has space in the key'), { code: 'invalid_value' });
    assert.throws(() => keychain.write('mpg.test.x', 'quote"inside-key'), { code: 'invalid_value' });
    assert.throws(() => keychain.write('mpg.test.noaccount', DUMMY_KEY), { code: 'unsupported_account' });
    assert.throws(() => createKeychain({ platform: 'linux' }).has('mpg.test.x'), { code: 'unsupported' });
  });

  it('never surfaces the output of a failed write', () => {
    let keychain = createKeychain({
      run: (args, input) => (args[0] === '-i'
        ? {
          status: 1,
          stdout: '',
          stderr: `echo: ${input}`,
        }
        : {
          status: 44,
          stdout: '',
          stderr: '',
        }),
      platform: 'darwin',
    });
    assert.throws(() => keychain.write('mpg.test.x', DUMMY_KEY), (error) => error.code === 'write_failed' && !error.message.includes(DUMMY_KEY));
  });
});

describe('provider credentials view', () => {
  it('groups providers by credential, lists the pools each key serves and reports presence only', () => {
    let keychain = {
      supported: true,
      has: (service) => service === 'mpg.test.shared',
    };
    let views = describeCredentials({
      status: POOL_STATUS,
      keychain,
      env: {
        NVIDIA_API_KEY: 'set-in-env',
      },
    });
    assert.deepEqual(views.map((view) => [
      view.keychain,
      view.providers.map((provider) => provider.id),
      view.pools.map((pool) => pool.label),
      view.stored,
      view.loaded,
      view.envOverride,
    ]), [
      [
        'mpg.test.shared',
        [
          'openrouter',
          'openrouter-team',
        ],
        [
          'Free Models',
          'Team',
        ],
        true,
        true,
        false,
      ],
      [
        'mpg.test.nim',
        ['nim'],
        ['Free Models'],
        false,
        false,
        true,
      ],
      [
        null,
        ['local'],
        [],
        null,
        false,
        false,
      ],
    ]);
    assert.ok(!JSON.stringify(views).includes('set-in-env'));
  });
});

function startFakeGateway() {
  let server = http.createServer((req, res) => {
    let send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.url === '/healthz') return send(200, { ok: true });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: { code: 'gateway_unauthorized' } });
    if (req.url === '/v1/pool/status') return send(200, POOL_STATUS);
    send(404, { error: { code: 'not_found' } });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((done) => {
        server.closeAllConnections();
        server.close(done);
      }),
    }));
  });
}

function startRoutes() {
  let routes = createModelPoolRoutes();
  let server = http.createServer((req, res) => {
    let handler = routes[`${req.method} ${new URL(req.url, 'http://x').pathname}`];
    if (!handler) {
      res.writeHead(404);
      res.end();
      return;
    }
    handler(req, res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((done) => {
        server.closeAllConnections();
        server.close(done);
      }),
    }));
  });
}

describe('Settings credential endpoints', () => {
  let gateway;
  let api;
  let security;
  before(async () => {
    gateway = await startFakeGateway();
    api = await startRoutes();
    security = fakeSecurity();
    process.env[TOKEN_ENV] = TOKEN;
    await plugin.init({
      keychain: createKeychain({
        run: security.run,
        platform: 'darwin',
      }),
    }, {
      url: gateway.url,
      tokenEnv: TOKEN_ENV,
    });
  });
  after(async () => {
    await plugin.destroy();
    delete process.env[TOKEN_ENV];
    await gateway.close();
    await api.close();
  });

  let post = (body, headers = {}) => fetch(`${api.url}/api/model-pool/credentials`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });

  it('stores a key only in a referenced Keychain item and never echoes it', async () => {
    let res = await post({
      keychain: 'mpg.test.nim',
      key: DUMMY_KEY,
    }, {
      'sec-fetch-site': 'same-origin',
    });
    let text = await res.text();
    assert.equal(res.status, 200, text);
    assert.deepEqual(JSON.parse(text), {
      keychain: 'mpg.test.nim',
      restarted: false,
      restartRequired: true,
    });
    assert.equal(security.items.get('mpg.test.nim').value, DUMMY_KEY);

    let unknown = await post({
      keychain: 'mpg.test.unrelated',
      key: DUMMY_KEY,
    });
    assert.equal(unknown.status, 404);
    assert.equal(security.items.has('mpg.test.unrelated'), false);

    let listing = await (await fetch(`${api.url}/api/model-pool/credentials`)).text();
    assert.ok(!listing.includes(DUMMY_KEY));
    let nim = JSON.parse(listing).credentials.find((view) => view.keychain === 'mpg.test.nim');
    assert.equal(nim.stored, true);
  });

  it('refuses cross-site and non-JSON writes', async () => {
    let crossSite = await post({
      keychain: 'mpg.test.nim',
      key: DUMMY_KEY,
    }, {
      'sec-fetch-site': 'cross-site',
    });
    assert.equal(crossSite.status, 403);
    let foreignOrigin = await post({
      keychain: 'mpg.test.nim',
      key: DUMMY_KEY,
    }, {
      origin: 'https://example.com',
    });
    assert.equal(foreignOrigin.status, 403);
    let plain = await fetch(`${api.url}/api/model-pool/credentials`, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
      },
      body: JSON.stringify({
        keychain: 'mpg.test.nim',
        key: DUMMY_KEY,
      }),
    });
    assert.equal(plain.status, 403);
  });
});
