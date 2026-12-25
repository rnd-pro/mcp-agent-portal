import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createFakeGithub, provisionPublicKey, secretForms } from '../../scripts/diagnostics/development-publication-fake.js';
import { commandHash } from '../../packages/agent-pool-mcp/src/operations/checkout-commit.js';
import { createChangeResults, changeOutcome } from '../../src/node/runtime-continuity/change-results.js';
import { stageDesktopCandidate } from '../../src/node/runtime-continuity/desktop-candidate.js';
import { handoverFile, writeDurable } from '../../src/node/runtime-continuity/desktop-recovery.js';
import { createDevelopmentGithub } from '../../src/node/runtime-continuity/development-github.js';
import { PHASE_LIMITS_MS, readPublication } from '../../src/node/runtime-continuity/development-publication.js';
import { createPublicationOf } from '../../src/node/runtime-continuity/development-publication-runtime.js';
import { createSigningKey } from '../../src/node/runtime-continuity/signing-key.js';
import { createRightsHarness } from './fixtures/main-rights.js';

const COMMIT = '1'.repeat(40);
const VERSION = '99.0.0-alpha.2';
const UPDATE = Object.freeze({ right: 'update', cardId: 'release' });
const TEST_RUN = Object.freeze({
  leaseId: 'op-1', commit: COMMIT, commandHash: commandHash(['npm', 'test']), exitReason: 'success', exitCode: 0, endedAt: 500,
});
const RELEASE_WRITES = [
  'PATCH environments/development-review/variables/REVIEWED_DEVELOPMENT_SHA',
  'PATCH git/refs/heads/release/development',
  'PATCH environments/development-publication/variables/APPROVED_DEVELOPMENT_SHA',
  'POST actions/workflows/development-publish.yml/dispatches',
];

// MAIN's update right with a commit that has no signed release yet: the real right, record, signer and staging against a
// local stand-in for the GitHub CLI. Only the handover is replaced.
describe('publication of an audited commit', () => {
  let root;
  let stateDir;
  let keyFile;
  let harness;
  let github;
  let publication;
  let results;
  let world;

  function openPublication() {
    let runtime = {
      operationHistory: () => world.operations,
      commitOnMain: async () => world.onMain,
      updates: {
        check: async () => world.offer,
        async stageDevelopment(offered) {
          world.stagings++;
          if (world.stageError) throw world.stageError;
          let source = path.join(root, `release-${world.stagings}`);
          fs.mkdirSync(source);
          let { manifest, payload } = github.read();
          fs.copyFileSync(manifest, path.join(source, 'candidate.json'));
          fs.copyFileSync(payload, path.join(source, 'candidate.zip'));
          fs.writeFileSync(path.join(source, 'candidate.sig'), github.calls().findLast(call => call.name.startsWith('POST')).fields['inputs[signature]']);
          let { version, commit, digest } = await stageDesktopCandidate({ stateDir, source });
          assert.equal(offered.digest, digest);
          return { version, commit, digest };
        },
        plan: async ({ digest }) => ({ previewId: 'preview', candidate: { version: VERSION, commit: COMMIT, digest }, plan: { snapshotId: null } }),
        async start({ commandId, ...input }, { authorization, confirm, onBegun }) {
          world.beforeConfirm?.();
          confirm();
          world.starts.push({ commandId, ...input, authorization });
          writeDurable(handoverFile(stateDir), { id: commandId, phase: 'draining', stateDir });
          onBegun();
        },
      },
    };
    results = createChangeResults({
      stateDir,
      stateGraph: harness.sg,
      claimed: () => /** @type {any} */ ({ commit: 'c'.repeat(40), generation: 4, activationId: null }),
      wake: () => { world.wakes++; },
    });
    publication = createPublicationOf({
      stateDir,
      stateGraph: harness.sg,
      projectRoot: path.join(root, 'projects'),
      owns: () => world.owns,
      reportLast: () => results.report(),
    }, {
      github: createDevelopmentGithub({ command: github.command }),
      keyFile,
      runtime,
      managed: () => world.managed,
      now: () => world.now,
      pollMs: 1000,
    });
    Object.assign(harness.stubs, runtime, {
      publication: () => publication,
      changeOutcome: id => changeOutcome(stateDir, id),
    });
  }

  function releaseCard({ columnId = 'done', audit = {} } = {}) {
    harness.readyCard('release');
    let card = harness.sg.get('workflowCards/release');
    let independentAudit = { id: 'audit-1', taskId: 'task-audit', status: 'approved', completedAt: 1000, reviewer: 'code-reviewer', commit: COMMIT, ...audit };
    harness.sg.commit([{
      op: 'set',
      path: 'workflowCards/release',
      value: { ...card, columnId, metadata: { ...card.metadata, independentAudit } },
    }], 'test');
  }

  beforeEach(() => {
    harness = createRightsHarness();
    root = fs.mkdtempSync(path.join(fs.realpathSync(harness.dir), 'publication-'));
    stateDir = path.join(root, 'state');
    keyFile = path.join(root, 'keys', 'ed25519.pem');
    let { pem } = createSigningKey(keyFile);
    provisionPublicKey(stateDir, pem);
    github = createFakeGithub(path.join(root, 'github'), { commit: COMMIT, version: VERSION, publicKey: pem });
    world = {
      offer: null, operations: [TEST_RUN], onMain: true, managed: true, owns: true, now: 1_000_000, stagings: 0, starts: [], wakes: 0,
    };
    openPublication();
    releaseCard();
  });

  afterEach(() => harness.close());

  let record = () => readPublication(stateDir);
  let reason = () => harness.rows().at(-1).reason;

  async function ticks(count = 1) {
    for (let index = 0; index < count; index++) {
      world.now += 1500;
      await publication.tick();
    }
  }

  async function toPhase(phase) {
    for (let index = 0; index < 20 && record().phase !== phase; index++) await ticks();
    assert.equal(record().phase, phase, record().reason);
  }

  let history = async () => (await harness.call({ action: 'list' })).history;
  let told = () => harness.service.orchestration.inboxes.pending('main').filter(event => event.type === 'notification').map(event => event.payload);

  it('previews what it will do and changes nothing', async () => {
    let preview = await harness.call({ action: 'preview', ...UPDATE });
    assert.equal(preview.ok, true, preview.error);
    assert.deepEqual([preview.change.version, preview.change.commit], [VERSION, COMMIT]);
    let actions = preview.change.actions.join('\n');
    for (let part of ['release/development', 'REVIEWED_DEVELOPMENT_SHA', 'APPROVED_DEVELOPMENT_SHA', `prerelease development-${VERSION}`, 'managed update']) {
      assert.ok(actions.includes(part), part);
    }
    assert.deepEqual([github.writes(), record()], [[], null]);
  });

  it('publishes once and installs, with one id and exactly the allowed calls', async () => {
    let applied = await harness.applied(UPDATE);
    assert.deepEqual([applied.ok, applied.pending], [true, true], applied.error);
    assert.deepEqual(github.writes(), [], 'the answer comes before the first step');
    await toPhase('handed_over');
    await ticks(3);
    assert.deepEqual(github.writes(), RELEASE_WRITES);
    let state = github.read();
    assert.deepEqual([state.branch, state.variables.REVIEWED_DEVELOPMENT_SHA, state.variables.APPROVED_DEVELOPMENT_SHA], [COMMIT, COMMIT, COMMIT]);
    assert.deepEqual(state.releases.map(release => [release.tag_name, release.prerelease]), [[`development-${VERSION}`, true]]);
    let [push, dispatch] = [1, 3].map(index => github.calls().filter(call => !call.name.startsWith('GET '))[index].fields);
    assert.deepEqual([push.force, dispatch.ref, dispatch['inputs[commit]']], ['false', 'main', COMMIT]);
    assert.deepEqual([world.starts.length, world.starts[0].commandId, world.starts[0].authorization.taskId], [1, applied.recordId, 'task-main']);
    assert.equal((await history())[0].pending, true, 'the handover gives the result');
    assert.equal(fs.existsSync(path.join(stateDir, 'runtime-continuity', 'development-publication')), false);
  });

  it('goes on after a restart in each phase', async () => {
    await harness.applied(UPDATE);
    for (let phase of ['review', 'building', 'signing', 'publishing', 'verifying', 'installing']) {
      await toPhase(phase);
      openPublication();
    }
    await toPhase('handed_over');
    openPublication();
    await ticks(2);
    assert.deepEqual([github.writes(), world.starts.length], [RELEASE_WRITES, 1]);
  });

  it('starts no second publication when the backend ended around the start of the first', async () => {
    await harness.applied(UPDATE);
    await toPhase('publishing');
    await ticks();
    let stored = record();
    assert.ok(stored.publish);
    // The start was recorded and never sent: the record ends, and the next call may start it.
    github.set({ publishRuns: [], releases: [] });
    openPublication();
    world.now += 6 * 60_000;
    await ticks();
    assert.match(record().reason, /publish_not_started/);
    assert.equal(github.writes().filter(name => name.startsWith('POST')).length, 1);
    assert.equal((await harness.applied(UPDATE)).ok, true);
    await toPhase('handed_over');
    assert.equal(github.read().releases.length, 1);
    assert.equal(github.writes().filter(name => name === RELEASE_WRITES[1]).length, 1, 'the branch had the commit already');
  });

  it('takes over the running publication of an earlier record', async () => {
    await harness.applied(UPDATE);
    await toPhase('publishing');
    await ticks();
    writeDurable(path.join(stateDir, 'runtime-continuity', 'development-publication.json'), { ...record(), publish: null });
    openPublication();
    await toPhase('handed_over');
    assert.equal(github.writes().filter(name => name.startsWith('POST')).length, 1);
  });

  it('refuses before anything is pushed', async () => {
    let refusals = [];
    let refused = async (expected, change, undo) => {
      change();
      let { ok } = await harness.call({ action: 'preview', ...UPDATE });
      refusals.push([expected, ok ? 'accepted' : reason()]);
      undo?.();
      world = { ...world, operations: [TEST_RUN], onMain: true, managed: true };
      releaseCard();
    };
    await refused('card_not_done', () => releaseCard({ columnId: 'quality-audit' }));
    await refused('audit_missing', () => releaseCard({ audit: { status: 'changes_requested' } }));
    await refused('audit_other_commit', () => releaseCard({ audit: { commit: null } }));
    await refused('tests_missing', () => { world.operations = []; });
    await refused('tests_failed', () => { world.operations = [TEST_RUN, { ...TEST_RUN, exitReason: 'failed', exitCode: 1 }]; });
    await refused('not_on_main', () => { world.onMain = false; });
    await refused('version_not_higher', () => github.set({ packageVersion: '1.0.0-alpha.1' }));
    await refused('version_not_higher', () => github.set({ packageVersion: null, tags: [`development-${VERSION}`] }));
    await refused('version_missing', () => github.set({ packageVersion: 'next', tags: [] }));
    let { variables } = github.read();
    await refused('github_key_differs', () => github.set({ packageVersion: null, variables: {} }), () => github.set({ variables }));
    await refused('releases_mutable', () => github.set({ immutable: false }), () => github.set({ immutable: true }));
    assert.deepEqual(refusals.filter(([expected, code]) => expected !== code), []);
    assert.equal((await harness.call({ action: 'preview', ...UPDATE })).ok, true);
    assert.deepEqual([github.writes(), record()], [[], null]);
  });

  it('is off without a safe key pair, and names the reason', async () => {
    let off = async () => {
      let answer = await harness.call({ action: 'preview', ...UPDATE });
      assert.deepEqual([answer.ok, reason()], [false, 'no_update']);
      return answer.error;
    };
    fs.chmodSync(keyFile, 0o644);
    assert.match(await off(), /mode 0600/);
    fs.chmodSync(keyFile, 0o600);
    fs.renameSync(keyFile, `${keyFile}.moved`);
    assert.match(await off(), /no signing key/);
    createSigningKey(keyFile);
    assert.match(await off(), /does not belong/);
    let trusted = path.join(stateDir, 'runtime-continuity', 'desktop-updates', 'trusted-public-key.pem');
    fs.rmSync(trusted);
    assert.match(await off(), /no trusted public key/);
    world.managed = false;
    assert.match(await off(), /not the managed desktop app/);
    assert.deepEqual(github.calls(), []);
  });

  it('uses an offered release of the commit instead of a second publication', async () => {
    world.offer = { version: VERSION, commit: COMMIT, digest: 'a'.repeat(64) };
    let { change } = await harness.call({ action: 'preview', ...UPDATE });
    assert.deepEqual([change.digest, change.actions], ['a'.repeat(64), undefined]);
  });

  it('refuses a second call while the first one works', async () => {
    let early = await harness.call({ action: 'preview', ...UPDATE });
    assert.equal((await harness.applied(UPDATE)).ok, true);
    assert.equal((await harness.call({ action: 'apply', previewId: early.previewId })).ok, false);
    assert.equal(reason(), 'publication_in_progress');
    assert.equal((await harness.call({ action: 'preview', ...UPDATE })).ok, false);
    assert.equal(reason(), 'publication_in_progress');
    assert.equal((await history()).length, 1);
  });

  let failures = [
    ['the build fails', { build: 'failure' }, /build_failed/, 2],
    ['the rules of the branch refuse the push', { rules: true }, /branch_rules/, 2],
    ['the branch has other commits', { diverged: true }, /not_fast_forward/, 2],
    ['the sign-in may not set the variable', { denied: 'PATCH environments' }, /github_denied/, 1],
    ['the digest of the artifact is wrong', { artifactDigest: `sha256:${'f'.repeat(64)}` }, /artifact_digest/, 2],
    ['the publication fails', { publish: 'failure' }, /publish_failed/, 4],
    ['the release is mutable', { release: { immutable: false } }, /release_differs/, 4],
    ['the release is for another commit', { release: { target_commitish: 'e'.repeat(40) } }, /release_differs/, 4],
  ];
  for (let [name, change, expected, writes] of failures) {
    it(`ends with one result when ${name}`, async () => {
      github.set(change);
      let { recordId } = await harness.applied(UPDATE);
      await toPhase('failed');
      await ticks(2);
      results.report();
      assert.match(record().reason, expected);
      assert.deepEqual([github.writes(), world.starts.length], [RELEASE_WRITES.slice(0, writes), 0]);
      let [entry] = await history();
      assert.deepEqual([entry.id, entry.pending, entry.failed], [recordId, false, true]);
      assert.deepEqual(told().map(item => [item.handoverId, item.outcome]), [[recordId, 'cancelled']]);
      assert.match(told()[0].detail, expected);
      assert.equal(world.wakes, 1);
    });
  }

  for (let [field, value, code] of [['commit', 'e'.repeat(40), 'manifest_commit'], ['version', '99.0.0-alpha.3', 'manifest_version'],
    ['arch', process.arch === 'arm64' ? 'x64' : 'arm64', 'manifest_platform'], ['payload', { sha256: '0'.repeat(64) }, 'payload_hash'],
    ['payload', { bytes: 9 }, 'artifact_invalid'], ['notes', '', 'artifact_invalid']]) {
    it(`signs nothing when the manifest has another ${field} (${code})`, async () => {
      github = createFakeGithub(path.join(root, 'other'), {
        commit: COMMIT, version: VERSION, publicKey: github.read().variables.DEVELOPMENT_ED25519_PUBLIC_KEY, manifestChange: { [field]: value },
      });
      openPublication();
      await harness.applied(UPDATE);
      await toPhase('failed');
      assert.ok(record().reason.includes(code), record().reason);
      assert.deepEqual([record().candidate, github.writes()], [null, RELEASE_WRITES.slice(0, 2)]);
    });
  }

  it('reads the proof again before each step that changes something', async () => {
    for (let [phase, writes] of [['review', 0], ['signing', 2], ['publishing', 2]]) {
      github.set({ branch: '0'.repeat(40), buildRuns: [] });
      let before = github.writes().length;
      assert.equal((await harness.applied(UPDATE)).ok, true);
      await toPhase(phase);
      releaseCard({ audit: { status: 'changes_requested' } });
      await ticks();
      assert.match(record().reason, /audit_missing/, phase);
      assert.equal(github.writes().length - before, writes, phase);
      releaseCard();
    }
  });

  it('installs nothing when the proof is gone after the publication', async () => {
    await harness.applied(UPDATE);
    world.beforeConfirm = () => releaseCard({ audit: { status: 'changes_requested' } });
    await toPhase('failed');
    assert.match(record().reason, /audit_missing/);
    assert.equal(world.starts.length, 0);
  });

  it('keeps a proven test run that newer entries pushed out, unless the history has a gap', async () => {
    await harness.applied(UPDATE);
    let other = { leaseId: 'later', commit: null, commandHash: 'x', exitReason: 'success', exitCode: 0 };
    world.operations = [{ ...other, endedAt: record().provenAt }];
    await toPhase('signing');
    world.operations = [{ ...other, endedAt: record().provenAt + 1 }];
    await ticks();
    assert.match(record().reason, /tests_missing/);
  });

  it('waits through a GitHub outage and ends at the limit of the phase', async () => {
    await harness.applied(UPDATE);
    github.set({ offline: 3 });
    await toPhase('building');
    github.set({ buildRuns: [{ ...github.read().buildRuns[0], polls: 1000 }] });
    await ticks(3);
    assert.equal(record().phase, 'building');
    world.now += PHASE_LIMITS_MS.building;
    await ticks();
    assert.match(record().reason, /building_timeout/);
  });

  it('tries the staging again until the public list shows the release', async () => {
    await harness.applied(UPDATE);
    world.stageError = new Error('Development staging failed.');
    await toPhase('verifying');
    await ticks(3);
    assert.equal(record().phase, 'verifying');
    world.stageError = null;
    await toPhase('handed_over');
  });

  it('does nothing when another backend owns the state', async () => {
    await harness.applied(UPDATE);
    world.owns = false;
    await ticks(3);
    assert.deepEqual([record().phase, github.writes()], ['review', []]);
  });

  it('leaves no part of the key in state, records, journal, logs or calls', async (t) => {
    let logged = [];
    for (let name of ['log', 'warn', 'error']) t.mock.method(console, name, (...parts) => logged.push(parts.join(' ')));
    await harness.applied(UPDATE);
    await toPhase('handed_over');
    fs.chmodSync(keyFile, 0o644);
    fs.rmSync(handoverFile(stateDir));
    github.set({ releases: [], publishRuns: [] });
    await harness.applied(UPDATE);
    harness.sg.flush();
    let files = fs.readdirSync(harness.dir, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && !entry.parentPath.startsWith(path.dirname(keyFile)));
    let text = [...logged, JSON.stringify(harness.sg.get('workflowTransitions')),
      ...files.map(entry => fs.readFileSync(path.join(entry.parentPath, entry.name), 'latin1'))].join('\n');
    assert.ok(text.includes(record().candidate.signature), 'the search sees the records');
    assert.ok(logged.some(line => line.includes(record().publicKey) && line.includes(record().candidate.digest)));
    for (let secret of secretForms(keyFile)) assert.equal(text.includes(secret), false);
    assert.equal(github.calls().some(call => call.env.some(name => /^(PORTAL|AGENT)_/.test(name))), false);
  });
});
