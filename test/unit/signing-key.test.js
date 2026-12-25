import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { provisionPublicKey, secretForms, writeUnsignedArtifact } from '../../scripts/diagnostics/development-publication-fake.js';
import { createCandidateSigning } from '../../src/node/runtime-continuity/candidate-signing.js';
import { sha256 } from '../../src/node/runtime-continuity/desktop-candidate-manifest.js';
import { stageDesktopCandidate, verifyCandidateSignature } from '../../src/node/runtime-continuity/desktop-candidate.js';
import { createSigningKey, readSigningKey } from '../../src/node/runtime-continuity/signing-key.js';

const BUILD = Object.freeze({ commit: '1'.repeat(40), version: '99.0.0-alpha.2' });
const scriptOf = name => fileURLToPath(new URL(`../../desktop/scripts/${name}`, import.meta.url));

// The signing key: where it may be, that only a private file is read, and that no part of it leaves the signer.
describe('signing key', () => {
  let root;
  let folder;
  let file;
  let pair;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'signing-key-')));
    folder = path.join(root, 'keys');
    file = path.join(folder, 'ed25519.pem');
    pair = createSigningKey(file);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  let refusal = (options, target = file) => {
    try {
      readSigningKey(target, options);
      return null;
    } catch (error) {
      assert.equal(error.message.includes(root), false, 'no path');
      assert.equal(error.cause, undefined);
      return error.code;
    }
  };

  it('makes one private file in a private folder and never replaces it', () => {
    assert.deepEqual([fs.statSync(folder).mode & 0o7777, fs.statSync(file).mode & 0o7777], [0o700, 0o600]);
    assert.match(pair.pem, /^-----BEGIN PUBLIC KEY-----/);
    assert.equal(refusal(), null);
    let before = fs.readFileSync(file);
    assert.throws(() => createSigningKey(file), { code: 'key_exists' });
    assert.ok(fs.readFileSync(file).equals(before));
  });

  it('refuses every unsafe key file', () => {
    let modes = [];
    for (let mode of [0o644, 0o640, 0o660, 0o700, 0o400]) {
      fs.chmodSync(file, mode);
      modes.push(refusal());
    }
    fs.chmodSync(file, 0o600);
    for (let mode of [0o755, 0o750, 0o701]) {
      fs.chmodSync(folder, mode);
      modes.push(refusal());
    }
    fs.chmodSync(folder, 0o700);
    assert.deepEqual([...new Set(modes)], ['key_permissions']);

    fs.linkSync(file, path.join(root, 'second-name'));
    assert.equal(refusal(), 'key_permissions');
    fs.rmSync(path.join(root, 'second-name'));
    fs.symlinkSync(folder, path.join(root, 'link'));
    assert.equal(refusal({}, path.join(root, 'link', 'ed25519.pem')), 'key_location');
    fs.symlinkSync(file, path.join(folder, 'link.pem'));
    assert.equal(refusal({}, path.join(folder, 'link.pem')), 'key_location');
    assert.equal(refusal({}, path.join(folder, 'none.pem')), 'key_missing');
    assert.equal(refusal({ outside: [root] }), 'key_location');
    assert.equal(refusal({ outside: [path.join(root, 'key')] }), null, 'a folder with a longer name is another folder');
    fs.mkdirSync(path.join(root, '.git'));
    assert.equal(refusal(), 'key_location');
    fs.rmdirSync(path.join(root, '.git'));
  });

  it('refuses the key of another user', (t) => {
    t.mock.method(process, 'getuid', () => 0);
    assert.equal(refusal(), 'key_permissions');
  });

  it('refuses a file that is no Ed25519 private key, without a word of its content', () => {
    let content = 'SECRET-LOOKING-CONTENT';
    for (let text of [content, `-----BEGIN PRIVATE KEY-----\n${content}\n-----END PRIVATE KEY-----\n`, pair.pem,
      crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' })]) {
      fs.writeFileSync(file, text);
      assert.equal(refusal(), 'key_invalid');
    }
  });

  it('refuses an access list that allows more than the modes show', { skip: process.platform !== 'darwin' && 'needs macOS' }, () => {
    let chmod = (...args) => assert.equal(spawnSync('/bin/chmod', args).status, 0);
    for (let target of [file, folder]) {
      try {
        chmod('+a', 'everyone deny delete', target);
        assert.equal(readSigningKey(file).asymmetricKeyType, 'ed25519');
        chmod('+a', 'everyone allow read', target);
        assert.throws(() => readSigningKey(file), { code: 'key_permissions' });
      } finally {
        chmod('-N', target);
      }
    }
  });

  it('prints only the public half when it is made by the script', () => {
    let made = path.join(root, 'made', 'ed25519.pem');
    let script = [scriptOf('create-signing-key.mjs'), '--key', made];
    let first = spawnSync(process.execPath, script, { encoding: 'utf8' });
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /BEGIN PUBLIC KEY[\s\S]+fingerprint of the public key: [a-f0-9]{64}/);
    for (let secret of secretForms(made)) assert.equal(first.stdout.includes(secret), false);
    let second = spawnSync(process.execPath, script, { encoding: 'utf8' });
    assert.deepEqual([second.status, second.stdout], [1, '']);
    assert.match(second.stderr, /already exists/);
  });

  describe('signer', () => {
    let directory;
    let stateDir;

    beforeEach(() => {
      directory = path.join(root, 'candidate');
      stateDir = path.join(root, 'state');
      let built = writeUnsignedArtifact(path.join(root, 'build'), BUILD);
      fs.mkdirSync(directory);
      fs.copyFileSync(built.manifest, path.join(directory, 'candidate.json'));
      fs.copyFileSync(built.payload, path.join(directory, 'candidate.zip'));
      provisionPublicKey(stateDir, pair.pem);
    });

    let manifestSha256 = () => sha256(fs.readFileSync(path.join(directory, 'candidate.json')));
    let signing = (options = {}) => createCandidateSigning({ keyFile: file, outside: [stateDir], ...options });

    it('signs what the unchanged staging accepts, and only with the trusted key', async () => {
      assert.equal(await signing().fingerprint(), pair.fingerprint);
      await signing().sign(directory, manifestSha256());
      let sums = spawnSync('/usr/bin/shasum', ['-a', '256', '-c', 'SHA256SUMS'], { cwd: directory, encoding: 'utf8' });
      assert.equal(sums.status, 0, sums.stdout);
      assert.equal(verifyCandidateSignature(stateDir, directory).commit, BUILD.commit);
      let staged = await stageDesktopCandidate({ stateDir, source: directory });
      assert.deepEqual([staged.commit, staged.version], [BUILD.commit, BUILD.version]);

      let other = path.join(root, 'other', 'ed25519.pem');
      createSigningKey(other);
      for (let name of ['candidate.sig', 'SHA256SUMS']) fs.rmSync(path.join(directory, name));
      await signing({ keyFile: other }).sign(directory, manifestSha256());
      await assert.rejects(stageDesktopCandidate({ stateDir, source: directory }), /Invalid desktop signature/);
    });

    it('removes what an ended process left while staging, and no newer copy', async () => {
      await signing().sign(directory, manifestSha256());
      let staged = path.join(stateDir, 'runtime-continuity', 'desktop-updates', 'staged');
      let old = path.join(staged, '.incoming-old');
      let fresh = path.join(staged, '.incoming-new');
      for (let left of [old, fresh]) fs.mkdirSync(left, { recursive: true, mode: 0o700 });
      fs.chmodSync(staged, 0o700);
      fs.utimesSync(old, 1000, 1000);
      await stageDesktopCandidate({ stateDir, source: directory });
      assert.deepEqual([fs.existsSync(old), fs.existsSync(fresh)], [false, true]);
    });

    it('signs no changed payload, no signed candidate and nothing with an unsafe key', async () => {
      let codeOf = work => work.then(() => null, error => error.code);
      fs.chmodSync(file, 0o644);
      assert.equal(await codeOf(signing().sign(directory, manifestSha256())), 'key_permissions');
      assert.equal(await codeOf(signing().fingerprint()), 'key_permissions');
      fs.chmodSync(file, 0o600);
      assert.equal(await codeOf(signing({ outside: [root] }).sign(directory, manifestSha256())), 'key_location');
      assert.equal(await codeOf(signing({ keyFile: path.join(root, 'none', 'x.pem') }).sign(directory, manifestSha256())), 'key_missing');
      assert.equal(fs.existsSync(path.join(directory, 'candidate.sig')), false);
      let payload = path.join(directory, 'candidate.zip');
      let bytes = fs.readFileSync(payload);
      fs.appendFileSync(payload, 'x');
      assert.equal(await codeOf(signing().sign(directory, manifestSha256())), 'candidate_invalid');
      let changed = Buffer.from(bytes);
      changed[changed.length - 1] ^= 1;
      fs.writeFileSync(payload, changed);
      assert.equal(await codeOf(signing().sign(directory, manifestSha256())), 'candidate_invalid', 'the same size');
      fs.writeFileSync(payload, bytes);
      assert.equal(await codeOf(signing().sign(directory, '0'.repeat(64))), 'manifest_differs');
      assert.equal(fs.existsSync(path.join(directory, 'candidate.sig')), false);
      await signing().sign(directory, manifestSha256());
      assert.equal(await codeOf(signing().sign(directory, manifestSha256())), 'candidate_invalid');
    });

    it('passes no setting of the backend to the process that reads the key', async () => {
      let marker = path.join(root, 'loaded');
      let spy = path.join(root, 'spy.cjs');
      fs.writeFileSync(spy, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '');`);
      let before = process.env.NODE_OPTIONS;
      process.env.NODE_OPTIONS = `${before ?? ''} --require ${JSON.stringify(spy)}`;
      try {
        await signing().sign(directory, manifestSha256());
      } finally {
        if (before === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = before;
      }
      assert.equal(fs.existsSync(marker), false);
    });

    it('needs no environment and puts no part of the key into its output', () => {
      let signer = scriptOf('sign-desktop-candidate.mjs');
      let run = args => spawnSync(process.execPath, [signer, ...args], { encoding: 'utf8', env: {} });
      let outputs = [
        run(['--directory', directory, '--key', file]),
        run(['--directory', directory, '--key', file]),
        run(['--check', '--key', file]),
        run(['--key', file]),
        run(['--unknown', file]),
      ];
      fs.writeFileSync(path.join(folder, 'broken.pem'), fs.readFileSync(file, 'utf8').replace('MC4', 'MC5'), { mode: 0o600 });
      outputs.push(run(['--check', '--key', path.join(folder, 'broken.pem')]));
      assert.deepEqual(outputs.map(output => output.status), [0, 1, 0, 1, 1, 1]);
      let text = [...outputs.flatMap(output => [output.stdout, output.stderr]),
        ...fs.readdirSync(directory).map(name => fs.readFileSync(path.join(directory, name), 'latin1'))].join('\n');
      for (let secret of secretForms(file)) assert.equal(text.includes(secret), false);
      assert.equal(outputs.some(output => output.stderr.includes(root)), false, 'no path');
    });
  });
});
