import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { createGoogleAccount } from '../../src/node/google-workspace/google-account.js';
import { parseOAuthClient } from '../../src/node/google-workspace/oauth-client-config.js';
import { createSecretStore } from '../../src/node/ops/secret-store.js';
import { createFakeGoogle, createMemorySecrets, FAKE_CLIENT, signInFake } from './fixtures/fake-google-sheets.js';

const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

/** A stand-in for `/usr/bin/security` keeping items in a Map, recording every invocation. */
function fakeSecurity() {
  let items = new Map();
  let calls = [];
  let run = (args, input) => {
    calls.push({
      args,
      input,
    });
    let command = args[0] === '-i' ? input.trim().split(' ') : args;
    let option = flag => command[command.indexOf(flag) + 1];
    let key = `${option('-s')}/${option('-a')}`;
    if (command[0] === 'add-generic-password') {
      items.set(key, option('-w'));
      return {
        status: 0,
        stdout: '',
        stderr: '',
      };
    }
    if (!items.has(key)) {
      return {
        status: 44,
        stdout: '',
        stderr: 'The specified item could not be found in the keychain.',
      };
    }
    if (command[0] === 'delete-generic-password') items.delete(key);
    return {
      status: 0,
      stdout: command[0] === 'find-generic-password' ? `${items.get(key)}\n` : '',
      stderr: '',
    };
  };
  return {
    items,
    calls,
    run,
  };
}

describe('google workspace secret store', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-secrets-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  it('keeps secrets in the macOS Keychain without putting them in process arguments', () => {
    let security = fakeSecurity();
    let store = createSecretStore({
      dir: tmpDir,
      platform: 'darwin',
      env: {},
      run: security.run,
    });

    store.set('google-refresh-token', '1//secret token');

    assert.equal(store.kind, 'keychain');
    assert.equal(store.get('google-refresh-token'), '1//secret token');
    assert.ok(security.calls.every(call => !call.args.join(' ').includes('secret')));
    assert.ok(security.calls.every(call => !String(call.input ?? '').includes('secret token')));
    store.delete('google-refresh-token');
    assert.equal(store.get('google-refresh-token'), null);
    assert.equal(fs.readdirSync(tmpDir).length, 0);
  });

  it('falls back to an owner-only file elsewhere', () => {
    let store = createSecretStore({
      dir: path.join(tmpDir, 'gw'),
      platform: 'linux',
    });

    store.set('google-client-secret', 'shh');

    assert.equal(store.kind, 'file');
    assert.equal(store.get('google-client-secret'), 'shh');
    assert.equal(fs.statSync(path.join(tmpDir, 'gw', 'secrets.json')).mode & 0o777, 0o600);
  });
});

describe('google oauth client import', () => {
  it('reads Desktop and loopback Web client JSON and pasted credentials', () => {
    assert.deepEqual(parseOAuthClient({
      json: JSON.stringify({
        installed: {
          client_id: FAKE_CLIENT.clientId,
          client_secret: FAKE_CLIENT.clientSecret,
        },
      }),
    }), {
      ...FAKE_CLIENT,
      type: 'desktop',
      redirectUri: null,
    });
    assert.equal(parseOAuthClient({
      json: {
        web: {
          client_id: FAKE_CLIENT.clientId,
          client_secret: FAKE_CLIENT.clientSecret,
          redirect_uris: [
            'https://example.com/callback',
            'http://127.0.0.1:8765',
          ],
        },
      },
    }).redirectUri, 'http://127.0.0.1:8765');
    assert.equal(parseOAuthClient(FAKE_CLIENT).type, 'desktop');
  });

  it('explains what is wrong with a client it cannot use', () => {
    let code = input => {
      try {
        parseOAuthClient(input);
        return null;
      } catch (error) {
        return error.code;
      }
    };
    assert.equal(code({
      json: '{not json',
    }), 'invalid_client_json');
    assert.equal(code({
      json: {
        web: {
          client_id: FAKE_CLIENT.clientId,
          client_secret: 'x',
          redirect_uris: [
            'https://example.com/callback',
          ],
        },
      },
    }), 'web_client_without_loopback');
    assert.equal(code({
      json: {
        service_account: true,
      },
    }), 'unsupported_client_type');
    assert.equal(code({
      clientId: 'not-a-client',
      clientSecret: 'x',
    }), 'invalid_client_id');
    assert.equal(code({
      clientId: FAKE_CLIENT.clientId,
    }), 'missing_client_secret');
  });
});

describe('google workspace account', () => {
  let tmpDir;
  let google;
  let secrets;
  let account;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-account-'));
    google = createFakeGoogle({
      spreadsheetId: 'sheet',
      sheet: 'Tasks',
      grid: [
        [
          'Task',
        ],
      ],
    });
    secrets = createMemorySecrets();
    account = createGoogleAccount({
      dir: path.join(tmpDir, 'google-workspace'),
      secrets,
      fetch: google.fetch,
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  it('stores the imported client secret only in the secret store', () => {
    let status = account.importClient(FAKE_CLIENT);

    assert.equal(status.clientConfigured, true);
    assert.equal(status.signedIn, false);
    assert.equal(secrets.get('google-client-secret'), FAKE_CLIENT.clientSecret);
    let stored = fs.readdirSync(path.join(tmpDir, 'google-workspace'))
      .map(name => fs.readFileSync(path.join(tmpDir, 'google-workspace', name), 'utf8'))
      .join('\n');
    assert.ok(!stored.includes(FAKE_CLIENT.clientSecret));
  });

  it('signs in through the loopback redirect with PKCE and keeps the refresh token in the secret store', async () => {
    account.importClient(FAKE_CLIENT);
    let opened = [];

    let { url, completion } = await account.startAuthorization({
      scopes: [
        SHEETS_SCOPE,
      ],
      openBrowser: link => opened.push(link),
    });
    let consent = new URL(url);
    assert.deepEqual(opened, [
      url,
    ]);
    assert.equal(consent.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(consent.searchParams.get('access_type'), 'offline');
    assert.match(consent.searchParams.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.deepEqual(consent.searchParams.get('scope').split(' '), [
      SHEETS_SCOPE,
      'openid',
      'email',
    ]);
    // A request that is no URL does not end the wait.
    let stray = net.connect(Number(new URL(consent.searchParams.get('redirect_uri')).port), '127.0.0.1');
    stray.end('GET // HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
    assert.match(String((await once(stray, 'data'))[0]), /^HTTP\/1\.1 404/);
    let response = await fetch(google.approve(url, 'tester@example.com'));
    assert.equal(response.status, 200);

    assert.equal((await completion).account, 'tester@example.com');
    let status = account.status();
    assert.equal(status.signedIn, true);
    assert.equal(status.account, 'tester@example.com');
    assert.ok(status.scopes.includes(SHEETS_SCOPE));
    assert.ok(secrets.get('google-refresh-token'));
    assert.ok(await account.getAccessToken());
  });

  it('rejects a redirect whose state does not match', async () => {
    account.importClient(FAKE_CLIENT);
    let { url, completion } = await account.startAuthorization({
      scopes: [
        SHEETS_SCOPE,
      ],
      openBrowser: () => {},
    });
    let redirect = new URL(google.approve(url, 'tester@example.com'));
    redirect.searchParams.set('state', 'forged');
    let rejected = assert.rejects(completion, /state mismatch/);

    let response = await fetch(redirect);

    assert.equal(response.status, 400);
    await rejected;
    assert.equal(account.status().signedIn, false);
  });

  it('refreshes access tokens once and reports a revoked sign-in as lost', async () => {
    signInFake(account, secrets, google);
    let refreshes = () => google.state.requests.filter(request => request.endsWith('/token')).length;

    let first = await account.getAccessToken();
    assert.equal(await account.getAccessToken(), first);
    assert.equal(refreshes(), 1);

    secrets.set('google-refresh-token', 'revoked-refresh-token');
    await assert.rejects(account.getAccessToken({
      forceRefresh: true,
    }), {
      code: 'google_auth_required',
      reason: 'expired',
    });
    let status = account.status();
    assert.equal(status.signedIn, false);
    assert.equal(status.lostReason, 'expired');
  });

  it('signs out when a different client is imported', () => {
    signInFake(account, secrets, google);
    assert.equal(account.status().signedIn, true);

    account.importClient({
      clientId: '987654321-otherclient.apps.googleusercontent.com',
      clientSecret: 'other',
    });

    assert.equal(account.status().signedIn, false);
  });

  it('moves the tracker queue\'s earlier file-based sign-in into the secret store', () => {
    let legacyDir = path.join(tmpDir, 'google');
    fs.mkdirSync(legacyDir);
    fs.writeFileSync(path.join(legacyDir, 'oauth-client.json'), JSON.stringify({
      installed: {
        client_id: FAKE_CLIENT.clientId,
        client_secret: FAKE_CLIENT.clientSecret,
      },
    }));
    fs.writeFileSync(path.join(legacyDir, 'token.json'), JSON.stringify({
      account: 'tester@example.com',
      refreshToken: 'legacy-refresh-token',
      scopes: [
        SHEETS_SCOPE,
      ],
    }));

    assert.equal(account.importLegacy(legacyDir), true);

    let status = account.status();
    assert.equal(status.signedIn, true);
    assert.equal(status.account, 'tester@example.com');
    assert.equal(secrets.get('google-refresh-token'), 'legacy-refresh-token');
    assert.deepEqual(fs.readdirSync(legacyDir), []);
    assert.equal(account.importLegacy(legacyDir), false);
  });
});
