import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { createFakeGithub, provisionPublicKey, secretForms } from '../../scripts/diagnostics/development-publication-fake.js';
import { createCandidateSigning } from '../../src/node/runtime-continuity/candidate-signing.js';
import { handoverFile, writeDurable } from '../../src/node/runtime-continuity/desktop-recovery.js';
import { createDevelopmentGithub } from '../../src/node/runtime-continuity/development-github.js';
import { publicationFile } from '../../src/node/runtime-continuity/development-publication.js';
import { createSigningKey } from '../../src/node/runtime-continuity/signing-key.js';
import { COMMIT, RELEASE_WRITES, TEST_RUN, UPDATE, VERSION, publicationSuite } from './fixtures/development-publication.js';

// What is refused, and that key, request, audit, tests and main are read again before a step that counts on them.
describe('proof of a publication', () => {
  let suite = publicationSuite();

  it('refuses before anything is pushed', async () => {
    let refusals = [];
    let refused = async (expected, change, undo) => {
      change();
      let { ok } = await suite.harness.call({ action: 'preview', ...UPDATE });
      refusals.push([expected, ok ? 'accepted' : suite.reason()]);
      undo?.();
      suite.world.operations = [TEST_RUN];
      suite.releaseCard();
    };
    await refused('card_not_done', () => suite.releaseCard({ columnId: 'quality-audit' }));
    await refused('audit_missing', () => suite.releaseCard({ audit: { status: 'changes_requested' } }));
    await refused('audit_other_commit', () => suite.releaseCard({ audit: { commit: null } }));
    await refused('tests_missing', () => { suite.world.operations = []; });
    await refused('tests_failed', () => { suite.world.operations = [TEST_RUN, { ...TEST_RUN, exitReason: 'failed', exitCode: 1 }]; });
    await refused('not_on_main', () => suite.github.set({ onMain: false }), () => suite.github.set({ onMain: true }));
    await refused('version_not_higher', () => suite.github.set({ packageVersion: '1.0.0-alpha.1' }));
    await refused('version_not_higher', () => suite.github.set({ packageVersion: null, tags: [`development-${VERSION}`] }));
    await refused('version_missing', () => suite.github.set({ packageVersion: 'next', tags: [] }));
    let { variables } = suite.github.read();
    await refused('github_key_differs', () => suite.github.set({ packageVersion: null, variables: {} }), () => suite.github.set({ variables }));
    await refused('releases_mutable', () => suite.github.set({ immutable: false }), () => suite.github.set({ immutable: true }));
    assert.deepEqual(refusals.filter(([expected, code]) => expected !== code), []);
    assert.equal((await suite.harness.call({ action: 'preview', ...UPDATE })).ok, true);
    assert.deepEqual([suite.github.writes(), suite.record()], [[], null]);
  });

  it('is off without a safe key pair, and names the reason with and without an offered release', async () => {
    let off = async (expected) => {
      suite.world.offer = null;
      let answer = await suite.harness.call({ action: 'preview', ...UPDATE });
      assert.deepEqual([answer.ok, suite.reason()], [false, 'no_update']);
      assert.match(answer.error, expected);
      suite.world.offer = { version: VERSION, commit: COMMIT, digest: 'a'.repeat(64) };
      let offered = await suite.harness.call({ action: 'preview', ...UPDATE });
      assert.equal(offered.ok, true);
      assert.match(offered.publication, expected);
      suite.world.offer.commit = 'e'.repeat(40);
      let other = await suite.harness.call({ action: 'preview', ...UPDATE });
      assert.deepEqual([other.ok, suite.reason()], [false, 'audit_other_commit']);
      assert.match(other.error, expected);
    };
    fs.chmodSync(suite.keyFile, 0o644);
    await off(/publication is off\..*mode 0600/);
    fs.chmodSync(suite.keyFile, 0o600);
    fs.renameSync(suite.keyFile, `${suite.keyFile}.moved`);
    await off(/publication is off\..*no signing key/);
    createSigningKey(suite.keyFile);
    await off(/publication is off\..*does not belong/);
    fs.rmSync(path.join(suite.stateDir, 'runtime-continuity', 'desktop-updates', 'trusted-public-key.pem'));
    await off(/publication is off\..*no trusted public key/);
    suite.world.managed = false;
    await off(/publication is off\..*not the managed desktop app/);
    assert.deepEqual(suite.github.calls().filter(call => !call.name.startsWith('GET compare/')), []);
  });

  for (let [field, value, code] of [['commit', 'e'.repeat(40), 'manifest_commit'], ['version', '99.0.0-alpha.3', 'manifest_version'],
    ['arch', process.arch === 'arm64' ? 'x64' : 'arm64', 'manifest_platform'], ['payload', { sha256: '0'.repeat(64) }, 'payload_hash'],
    ['payload', { bytes: 9 }, 'artifact_invalid'], ['notes', '', 'artifact_invalid']]) {
    it(`signs nothing when the manifest has another ${field} (${code})`, async () => {
      suite.github = createFakeGithub(path.join(suite.root, 'other'), {
        commit: COMMIT, version: VERSION, publicKey: suite.github.read().variables.DEVELOPMENT_ED25519_PUBLIC_KEY, manifestChange: { [field]: value },
      });
      suite.openPublication();
      await suite.harness.applied(UPDATE);
      await suite.toPhase('failed');
      assert.ok(suite.record().reason.includes(code), suite.record().reason);
      assert.deepEqual([suite.record().candidate, suite.github.writes()], [null, RELEASE_WRITES.slice(0, 2)]);
    });
  }

  it('reads the proof again before each step that changes something', async () => {
    for (let [phase, writes] of [['review', 0], ['signing', 2], ['publishing', 2]]) {
      suite.github.set({ branch: '0'.repeat(40), buildRuns: [] });
      let before = suite.github.writes().length;
      assert.equal((await suite.harness.applied(UPDATE)).ok, true);
      await suite.toPhase(phase);
      suite.releaseCard({ audit: { status: 'changes_requested' } });
      await suite.ticks();
      assert.match(suite.record().reason, /audit_missing/, phase);
      assert.equal(suite.github.writes().length - before, writes, phase);
      suite.releaseCard();
    }
  });

  // The stored record is a file: what it asks for must be what MAIN applied and the audit passed.
  for (let [field, change] of Object.entries({
    commit: () => ({ commit: 'e'.repeat(40) }),
    'commit in both places': ({ authorization }) => ({ commit: 'e'.repeat(40), authorization: { ...authorization, commit: 'e'.repeat(40) } }),
    version: () => ({ version: '99.0.0-alpha.3' }),
    card: ({ authorization }) => ({ authorization: { ...authorization, cardId: 'other' } }),
    key: () => ({ publicKey: 'f'.repeat(64) }),
  })) {
    for (let phase of ['review', 'signing', 'publishing', 'installing']) {
      it(`refuses a record with another ${field} in ${phase}`, async () => {
        suite.harness.readyCard('other');
        suite.harness.sg.commit([{ op: 'set', path: 'workflowCards/other', value: { ...suite.harness.sg.get('workflowCards/release'), id: 'other' } }], 'test');
        await suite.harness.applied(UPDATE);
        await suite.toPhase(phase);
        let before = suite.github.writes().length;
        writeDurable(publicationFile(suite.stateDir), { ...suite.record(), ...change(suite.record()) });
        await suite.ticks(2);
        assert.equal(suite.record().phase, 'failed');
        assert.match(suite.record().reason, /request_changed/);
        assert.deepEqual([suite.github.writes().length - before, suite.world.starts.length], [0, 0]);
      });
    }
  }

  it('compares the request again as the last step before the handover', async () => {
    await suite.harness.applied(UPDATE);
    await suite.toPhase('installing');
    suite.world.beforeConfirm = () => {
      let [id, row] = Object.entries(suite.harness.sg.get('mainRights')).at(-1);
      suite.harness.sg.commit([{ op: 'set', path: `mainRights/${id}`, value: { ...row, change: { ...row.change, commit: 'e'.repeat(40) } } }], 'test');
    };
    await suite.ticks();
    assert.match(suite.record().reason, /request_changed/);
    assert.equal(suite.world.starts.length, 0);
  });

  it('installs nothing when the proof is gone after the publication', async () => {
    await suite.harness.applied(UPDATE);
    suite.world.beforeConfirm = () => suite.releaseCard({ audit: { status: 'changes_requested' } });
    await suite.toPhase('failed');
    assert.match(suite.record().reason, /audit_missing/);
    assert.equal(suite.world.starts.length, 0);
  });

  it('keeps a proven test run that newer entries pushed out, unless the history has a gap', async () => {
    let other = { commit: null, commandHash: 'x', exitReason: 'success', exitCode: 0 };
    suite.world.operations = [TEST_RUN, { ...other, leaseId: 'seen', endedAt: 900 }];
    await suite.harness.applied(UPDATE);
    assert.equal(suite.record().newestOperation, 'seen');
    suite.world.operations = [{ ...other, leaseId: 'seen', endedAt: 900 }, { ...other, leaseId: 'later', endedAt: 901 }];
    await suite.toPhase('signing');
    assert.equal(suite.record().newestOperation, 'later');
    // The clock went back: the time of the oldest entry says nothing.
    suite.world.operations = [{ ...other, leaseId: 'newer', endedAt: 1 }, { ...other, leaseId: 'newest', endedAt: 902 }];
    await suite.ticks();
    assert.match(suite.record().reason, /tests_missing/);
  });

  it('asks again whether the commit is on main before each step', async () => {
    for (let phase of ['review', 'signing', 'publishing', 'installing']) {
      suite.github.set({ onMain: true, branch: '0'.repeat(40), buildRuns: [], publishRuns: [], releases: [] });
      assert.equal((await suite.harness.applied(UPDATE)).ok, true, phase);
      await suite.toPhase(phase);
      suite.github.set({ onMain: false });
      await suite.ticks();
      assert.match(suite.record().reason, /not_on_main/, phase);
    }
    assert.equal(suite.world.starts.length, 0);
  });

  it('looks the commit up on main through the GitHub CLI when nothing is replaced', async () => {
    // The history of this isolated host is empty, so a commit that is on main is refused for its tests.
    for (let [answer, expected] of [[{ onMain: false }, /not_on_main/], [{ onMain: true }, /tests_missing/]]) {
      suite.world.ownRuntime = false;
      suite.github.set({ onMain: true });
      suite.openPublication();
      assert.equal((await suite.harness.applied(UPDATE)).ok, true);
      suite.world.ownRuntime = true;
      suite.github.set(answer);
      suite.openPublication();
      let before = suite.github.calls().length;
      await suite.ticks();
      assert.match(suite.record().reason, expected);
      assert.deepEqual(suite.github.calls().slice(before).map(call => call.name), [`GET compare/${COMMIT}...main`]);
    }
  });

  it('takes no comparison of another commit for the lookup of main', async () => {
    suite.github.set({ comparedBase: 'e'.repeat(40) });
    assert.equal((await suite.harness.call({ action: 'preview', ...UPDATE })).ok, false);
    assert.equal(suite.reason(), 'not_on_main');
  });

  it('checks the key pair and the stored proof again between the download and the signature', async () => {
    let real = createDevelopmentGithub({ command: suite.github.command });
    let other = createSigningKey(path.join(suite.root, 'other', 'ed25519.pem'));
    let changes = [[/key_mismatch/, () => provisionPublicKey(suite.stateDir, other.pem)], [/audit_missing/, () => suite.releaseCard({ audit: { status: 'changes_requested' } })],
      [/tests_failed/, () => { suite.world.operations = [TEST_RUN, { ...TEST_RUN, leaseId: 'op-2', exitReason: 'failed', exitCode: 1 }]; }]];
    let trusted = suite.github.read().variables.DEVELOPMENT_ED25519_PUBLIC_KEY;
    for (let [expected, change] of changes) {
      let signed = 0;
      suite.world.github = {
        async downloadArtifact(...args) {
          await real.downloadArtifact(...args);
          change();
        },
      };
      suite.world.signing = undefined;
      let signer = createCandidateSigning({ keyFile: suite.keyFile, outside: [suite.stateDir] });
      suite.world.signing = { ...signer, async sign(...args) { signed++; await signer.sign(...args); } };
      suite.github.set({ branch: '0'.repeat(40), buildRuns: [] });
      suite.openPublication();
      await suite.harness.applied(UPDATE);
      await suite.toPhase('failed');
      assert.match(suite.record().reason, expected);
      assert.equal(signed, 0);
      provisionPublicKey(suite.stateDir, trusted);
      suite.world.operations = [TEST_RUN];
      suite.releaseCard();
    }
  });

  it('checks the signed manifest again after the signature', async () => {
    let signer = createCandidateSigning({ keyFile: suite.keyFile, outside: [suite.stateDir] });
    suite.world.signing = {
      ...signer,
      async sign(directory, manifestSha256) {
        await signer.sign(directory, manifestSha256);
        let file = path.join(directory, 'candidate.json');
        let bytes = Buffer.from(JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), notes: 'Another build' }));
        fs.writeFileSync(file, bytes);
        fs.writeFileSync(path.join(directory, 'candidate.sig'), crypto.sign(null, bytes, fs.readFileSync(suite.keyFile)).toString('base64'));
      },
    };
    suite.openPublication();
    await suite.harness.applied(UPDATE);
    await suite.toPhase('failed');
    assert.match(suite.record().reason, /artifact_invalid/);
    assert.deepEqual(suite.github.writes(), RELEASE_WRITES.slice(0, 2));
  });

  it('leaves no part of the key in state, records, journal, logs or calls', async (t) => {
    let logged = [];
    for (let name of ['log', 'warn', 'error']) t.mock.method(console, name, (...parts) => logged.push(parts.join(' ')));
    await suite.harness.applied(UPDATE);
    await suite.toPhase('handed_over');
    fs.chmodSync(suite.keyFile, 0o644);
    fs.rmSync(handoverFile(suite.stateDir));
    suite.github.set({ releases: [], publishRuns: [] });
    await suite.harness.applied(UPDATE);
    suite.harness.sg.flush();
    let files = fs.readdirSync(suite.harness.dir, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => fs.realpathSync(path.join(entry.parentPath, entry.name)));
    let keyFolder = path.dirname(fs.realpathSync(suite.keyFile));
    let searched = files.filter(file => path.dirname(file) !== keyFolder);
    assert.deepEqual(files.filter(file => !searched.includes(file)), [fs.realpathSync(suite.keyFile)], 'only the key itself is left out');
    let text = [...logged, JSON.stringify(suite.harness.sg.get('workflowTransitions')),
      ...searched.map(file => fs.readFileSync(file, 'latin1'))].join('\n');
    assert.ok(text.includes(suite.record().candidate.signature), 'the search sees the records');
    assert.ok(logged.some(line => line.includes(suite.record().publicKey) && line.includes(suite.record().candidate.digest)));
    for (let secret of secretForms(suite.keyFile)) assert.equal(text.includes(secret), false);
    assert.equal(suite.github.calls().some(call => call.env.some(name => /^(PORTAL|AGENT)_/.test(name))), false);
  });
});
