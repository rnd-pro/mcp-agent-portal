// The Portal's login Keychain paths and its state snapshot in an isolated run. The secret store and the model
// pool Keychain refuse the login Keychain before any `security` process starts (the real tool is never
// launched here; injected runners only record calls), and a damaged state snapshot stops the load instead of
// being replaced by the default state.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createSecretStore } from '../../src/node/ops/secret-store.js';
import { createKeychain } from '../../src/node/ops/keychain.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { deniedKeychainAccesses } from '../../packages/agent-pool-mcp/src/isolation/keychain-guard.js';

let dir;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'isolation-keychain-state-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('login Keychain in an isolated run', () => {
  it('the secret store refuses the login Keychain before any security process', () => {
    let before = deniedKeychainAccesses().length;
    assert.throws(() => createSecretStore({
      dir,
      platform: 'darwin',
      env: {},
    }), { code: 'login-keychain' });
    assert.equal(deniedKeychainAccesses().length, before + 1);
  });

  it('the secret store still uses the file store under PORTAL_SECRET_STORE=file', () => {
    let store = createSecretStore({
      dir,
      platform: 'darwin',
      env: {
        PORTAL_SECRET_STORE: 'file',
      },
    });
    store.set('probe', 'value');
    assert.equal(store.kind, 'file');
    assert.equal(store.get('probe'), 'value');
  });

  it('an injected runner (no real security process) keeps working for contract tests', () => {
    let calls = [];
    let store = createSecretStore({
      dir,
      platform: 'darwin',
      env: {},
      run: (args) => {
        calls.push(args[0]);
        return {
          status: 44,
          stdout: '',
          stderr: '',
        };
      },
    });
    assert.equal(store.get('missing'), null);
    assert.deepEqual(calls, ['find-generic-password']);
  });

  it('the model pool Keychain reports itself unavailable and refuses every item', () => {
    let keychain = createKeychain({ platform: 'darwin' });
    assert.equal(keychain.supported, false);
    assert.throws(() => keychain.has('mpg.provider.key'), { code: 'isolated' });
    assert.throws(() => keychain.write('mpg.provider.key', 'abcdefgh1234'), { code: 'isolated' });
  });
});

describe('damaged state snapshot', () => {
  it('stops the load and leaves the file unchanged instead of starting from the default state', () => {
    let snapshotPath = path.join(dir, 'agent-portal-state.json');
    let damaged = '{"settings": {"mcpServers": {';
    fs.writeFileSync(snapshotPath, damaged);
    let graph = new StateGraph({
      snapshotPath,
      walPath: path.join(dir, 'agent-portal.wal'),
      chatsDir: path.join(dir, 'chats'),
      oldConfigPath: path.join(dir, 'missing-config.json'),
    });
    assert.throws(() => graph.load(), { code: 'corrupt-state' });
    assert.equal(fs.readFileSync(snapshotPath, 'utf8'), damaged);
  });
});
