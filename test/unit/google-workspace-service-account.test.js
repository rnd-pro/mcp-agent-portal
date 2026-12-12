import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { GoogleAuthRequiredError } from '../../src/node/google-workspace/google-account.js';
import {
  createServiceAccount,
  parseServiceAccountKey,
  signServiceAccountAssertion,
} from '../../src/node/google-workspace/service-account.js';
import { createWorkspaceService } from '../../src/node/google-workspace/workspace-service.js';
import { readVaultFile, vaultReadCommand } from '../../src/node/ops/vault-file.js';
import { destroy, noteAuthOutcome, queueAuthState } from '../../src/node/plugins/tracker-queue/index.js';
import { createRestSheetsTransport } from '../../src/node/tracker-queue/google-sheets-transports.js';
import { googleAuthNoticeState } from '../../web/common/google-auth-notice.js';

const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const DRIVE_READ_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const CLIENT_EMAIL = 'tester@example-project.iam.gserviceaccount.com';

// A throwaway key made for these tests only.
const { privateKey: TEST_PRIVATE_KEY, publicKey: TEST_PUBLIC_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const TEST_KEY_PEM = TEST_PRIVATE_KEY.export({
  type: 'pkcs8',
  format: 'pem',
}).toString();

function keyFile(overrides = {}) {
  return Buffer.from(JSON.stringify({
    type: 'service_account',
    project_id: 'example-project',
    client_email: CLIENT_EMAIL,
    private_key: TEST_KEY_PEM,
    token_uri: TOKEN_URI,
    ...overrides,
  }));
}

function decodePart(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

/** A token endpoint that verifies the assertion against the test key and records each grant. */
function fakeTokenEndpoint() {
  let grants = [];
  let refuse = null;
  let fetch = async (url, init) => {
    assert.equal(url, TOKEN_URI);
    let form = new URLSearchParams(String(init.body));
    let assertion = form.get('assertion');
    let [header, claims, signature] = assertion.split('.');
    let valid = crypto.verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), TEST_PUBLIC_KEY, Buffer.from(signature, 'base64url'));
    grants.push({
      grantType: form.get('grant_type'),
      header: decodePart(header),
      claims: decodePart(claims),
      valid,
    });
    if (refuse || !valid) {
      return new Response(JSON.stringify(refuse ?? {
        error: 'invalid_grant',
        error_description: 'Invalid JWT Signature.',
      }), {
        status: 400,
      });
    }
    return new Response(JSON.stringify({
      access_token: `test-token-${grants.length}`,
      expires_in: 3600,
      token_type: 'Bearer',
    }), {
      status: 200,
    });
  };
  return {
    grants,
    fetch,
    refuseWith(body) {
      refuse = body;
    },
  };
}

/** A stand-in for `vault read`: hands out the key file, or fails like the vault CLI. */
function fakeVault() {
  let calls = [];
  let failure = null;
  return {
    calls,
    fail(error) {
      failure = error;
    },
    async readFile(source) {
      calls.push(source);
      if (failure) throw failure;
      return keyFile();
    },
  };
}

const VAULT = {
  project: 'example-project',
  path: 'credentials.json',
};

describe('service account key and assertion', () => {
  it('parses the key into a KeyObject, zeroes the file bytes and never quotes them in errors', () => {
    let content = keyFile();
    let { clientEmail, privateKey } = parseServiceAccountKey(content);
    assert.equal(clientEmail, CLIENT_EMAIL);
    assert.equal(privateKey.asymmetricKeyType, 'rsa');
    assert.ok(content.every(byte => byte === 0));

    let broken = Buffer.from(`{"private_key": "${TEST_KEY_PEM.slice(0, 80)}`);
    assert.throws(() => parseServiceAccountKey(broken), (error) => {
      assert.equal(error.reason, 'key_invalid');
      assert.doesNotMatch(error.message, /PRIVATE KEY|MII/);
      return true;
    });
    assert.throws(() => parseServiceAccountKey(keyFile({
      type: 'authorized_user',
    })), {
      reason: 'key_invalid',
    });
    assert.throws(() => parseServiceAccountKey(keyFile({
      private_key: 'not a key',
    })), (error) => {
      assert.equal(error.reason, 'key_invalid');
      assert.doesNotMatch(error.message, /not a key/);
      return true;
    });
  });

  it('signs an RS256 JWT bearer assertion for the requested scopes', () => {
    let assertion = signServiceAccountAssertion({
      clientEmail: CLIENT_EMAIL,
      privateKey: TEST_PRIVATE_KEY,
      scopes: [
        SHEETS_SCOPE,
        DRIVE_READ_SCOPE,
      ],
      issuedAt: 1_000,
    });
    let [header, claims, signature] = assertion.split('.');
    assert.deepEqual(decodePart(header), {
      alg: 'RS256',
      typ: 'JWT',
    });
    assert.deepEqual(decodePart(claims), {
      iss: CLIENT_EMAIL,
      scope: `${SHEETS_SCOPE} ${DRIVE_READ_SCOPE}`,
      aud: TOKEN_URI,
      iat: 1_000,
      exp: 4_600,
    });
    assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), TEST_PUBLIC_KEY, Buffer.from(signature, 'base64url')));
  });
});

describe('service account access tokens', () => {
  let clock;
  let google;
  let vault;
  let scopes;

  beforeEach(() => {
    clock = 1_800_000_000_000;
    google = fakeTokenEndpoint();
    vault = fakeVault();
    scopes = [
      SHEETS_SCOPE,
    ];
  });

  function account() {
    return createServiceAccount({
      vault: VAULT,
      scopes: () => scopes,
      readFile: vault.readFile,
      fetch: google.fetch,
      now: () => clock,
    });
  }

  it('mints a token once, caches it, and mints again before expiry or for new scopes', async () => {
    let sa = account();
    assert.equal(sa.status().signedIn, false);
    assert.equal(await sa.getAccessToken(), 'test-token-1');
    assert.equal(await sa.getAccessToken(), 'test-token-1');
    assert.equal(google.grants.length, 1);
    assert.equal(google.grants[0].grantType, 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    assert.equal(google.grants[0].valid, true);
    assert.equal(google.grants[0].claims.scope, SHEETS_SCOPE);

    clock += 3600_000 - 30_000;
    assert.equal(await sa.getAccessToken(), 'test-token-2');
    scopes = [
      SHEETS_SCOPE,
      DRIVE_READ_SCOPE,
    ];
    assert.equal(await sa.getAccessToken(), 'test-token-3');
    assert.equal(google.grants[2].claims.scope, `${SHEETS_SCOPE} ${DRIVE_READ_SCOPE}`);
    assert.equal(vault.calls.length, 1, 'the key is read from vault once per process');

    let status = sa.status();
    assert.equal(status.method, 'service-account');
    assert.equal(status.signedIn, true);
    assert.equal(status.account, CLIENT_EMAIL);
    assert.equal(status.secretStorage, 'vault');
    assert.deepEqual(status.vault, VAULT);
    assert.doesNotMatch(JSON.stringify(status), /PRIVATE KEY|test-token/);
  });

  it('reports a vault failure as a lost sign-in and recovers once vault works', async () => {
    let sa = account();
    vault.fail(new Error('vault: no_key: no vault key is available'));
    await assert.rejects(sa.getAccessToken(), (error) => {
      assert.ok(error instanceof GoogleAuthRequiredError);
      assert.equal(error.reason, 'vault_unavailable');
      assert.match(error.message, /no_key/);
      return true;
    });
    assert.equal(sa.status().signedIn, false);
    assert.equal(sa.status().lostReason, 'vault_unavailable');

    vault.fail(null);
    assert.equal(await sa.getAccessToken(), 'test-token-1');
    assert.equal(sa.status().lostReason, null);
    assert.equal(sa.status().signedIn, true);
  });

  it('drops a refused key, reads vault again, and reconnects on request', async () => {
    let sa = account();
    await sa.getAccessToken();
    google.refuseWith({
      error: 'invalid_grant',
      error_description: 'Invalid JWT Signature.',
    });
    await assert.rejects(sa.getAccessToken({
      forceRefresh: true,
    }), (error) => {
      assert.equal(error.reason, 'key_refused');
      assert.match(error.message, /invalid_grant: Invalid JWT Signature/);
      assert.doesNotMatch(error.message, /PRIVATE KEY|eyJ/);
      return true;
    });
    assert.equal(sa.status().lostReason, 'key_refused');

    google.refuseWith(null);
    let { url, completion } = await sa.startAuthorization();
    assert.equal(url, null);
    assert.deepEqual(await completion, {
      account: CLIENT_EMAIL,
      scopes,
    });
    assert.equal(vault.calls.length, 2);
    assert.equal(sa.status().signedIn, true);
    assert.throws(() => sa.importClient(), {
      code: 'service_account',
    });
  });

  it('serves the workspace service with no sign-in step and no OAuth files', async () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-sa-'));
    try {
      let workspace = createWorkspaceService({
        dir,
        auth: {
          type: 'service-account',
          vault: {
            ...VAULT,
            command: path.join(dir, 'no-vault'),
          },
        },
        fetch: google.fetch,
        now: () => clock,
      });
      assert.equal(workspace.account.method, 'service-account');
      assert.equal(workspace.status().needsSignIn, false);
      await assert.rejects(workspace.account.getAccessToken(), (error) => {
        assert.equal(error.reason, 'vault_unavailable');
        assert.match(error.message, /vault command was not found/);
        return true;
      });
      assert.throws(() => createWorkspaceService({
        dir,
        auth: {
          type: 'service-account',
        },
      }), /vault\.project and vault\.path/);
      assert.equal(fs.readdirSync(dir).filter(name => name !== 'usage.json').length, 0);
    } finally {
      fs.rmSync(dir, {
        recursive: true,
        force: true,
      });
    }
  });
});

describe('service account loss in the task queue and the notice', () => {
  afterEach(() => destroy());

  it('raises one queue alert when vault fails and clears it after a poll that reaches Google', async () => {
    let vault = fakeVault();
    let google = fakeTokenEndpoint();
    let sa = createServiceAccount({
      vault: VAULT,
      scopes: () => [
        SHEETS_SCOPE,
      ],
      readFile: vault.readFile,
      fetch: google.fetch,
    });
    let transport = createRestSheetsTransport({
      spreadsheetId: 'test-sheet',
      getAccessToken: options => sa.getAccessToken(options),
      fetch: async (url, init) => {
        if (url === TOKEN_URI) return google.fetch(url, init);
        return new Response(JSON.stringify({
          values: [],
        }), {
          status: 200,
        });
      },
    });
    let alerts = [];
    vault.fail(new Error('vault: git_failed: fetch failed'));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let error = await transport.readRange('Tasks').then(() => null, failure => failure);
      noteAuthOutcome(error, alert => alerts.push(alert));
    }
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].reason, 'google_auth_required');
    assert.match(alerts[0].message, /vault/);
    assert.ok(queueAuthState().authRequired);
    assert.equal(googleAuthNoticeState({
      method: 'service-account',
      lostReason: sa.status().lostReason,
    }), 'required');

    vault.fail(null);
    let error = await transport.readRange('Tasks').then(() => null, failure => failure);
    noteAuthOutcome(error, alert => alerts.push(alert));
    assert.equal(queueAuthState().authRequired, null);
    assert.equal(googleAuthNoticeState(sa.status()), 'hidden');
  });
});

describe('vault read command', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-stub-'));
    // Stands in for bin/vault.js of rnd-pro/vault.
    fs.writeFileSync(path.join(tmpDir, 'vault.js'), `
let [command, project, file, ...rest] = process.argv.slice(2);
if (command !== 'read' || project !== 'example-project' || file !== 'credentials.json') {
  process.stderr.write('vault: unknown_file: no such file\\n');
  process.exit(1);
}
if (rest.join(' ') !== '--key test.identity') {
  process.stderr.write('vault: no_key: no vault key is available\\n');
  process.exit(1);
}
process.stdout.write(process.env.STUB_VAULT_CONTENT);
`);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  it('runs a .js vault command with this Node.js and passes the key location', () => {
    assert.deepEqual(vaultReadCommand({
      ...VAULT,
      command: '/opt/vault/bin/vault.js',
      key: 'test.identity',
    }), {
      command: process.execPath,
      args: [
        '/opt/vault/bin/vault.js',
        'read',
        'example-project',
        'credentials.json',
        '--key',
        'test.identity',
      ],
    });
    assert.deepEqual(vaultReadCommand(VAULT), {
      command: 'vault',
      args: [
        'read',
        'example-project',
        'credentials.json',
      ],
    });
  });

  it('reads the file from the pipe and reports the vault error code without the content', async () => {
    let env = {
      ...process.env,
      STUB_VAULT_CONTENT: 'stub content',
    };
    let source = {
      ...VAULT,
      command: path.join(tmpDir, 'vault.js'),
      key: 'test.identity',
    };
    let content = await readVaultFile(source, {
      env,
    });
    assert.equal(content.toString('utf8'), 'stub content');

    await assert.rejects(readVaultFile({
      ...source,
      key: 'other.identity',
    }, {
      env,
    }), {
      code: 'no_key',
      message: 'vault: no_key: no vault key is available',
    });
    await assert.rejects(readVaultFile({
      ...source,
      command: path.join(tmpDir, 'missing-vault'),
    }), {
      code: 'vault_not_found',
    });
  });
});
