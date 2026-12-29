import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { handoverFile, writeDurable } from '../../src/node/runtime-continuity/desktop-recovery.js';
import { GithubUnavailable, createDevelopmentGithub } from '../../src/node/runtime-continuity/development-github.js';
import { PHASE_LIMITS_MS, publicationFile } from '../../src/node/runtime-continuity/development-publication.js';
import { COMMIT, RELEASE_WRITES, UPDATE, VERSION, publicationSuite } from './fixtures/development-publication.js';

// From MAIN's request to the handover: each step once, over restarts and failures.
describe('publication of an audited commit', () => {
  let suite = publicationSuite();

  it('never plans a publication for a plain update, even when a publisher is configured', async () => {
    let calls = [];
    let publisher = suite.publication;
    suite.harness.stubs.publication = () => ({
      assertIdle: () => publisher.assertIdle(),
      plan: () => calls.push('publication'),
    });
    let request = { action: 'preview', right: 'update', cardId: 'release' };
    for (let fields of [{}, { publishIfMissing: false }]) {
      let answer = await suite.harness.call({ ...request, ...fields });
      assert.deepEqual([answer.ok, suite.reason()], [false, 'no_update']);
    }
    for (let value of ['false', 'true', 1, null]) {
      let answer = await suite.harness.call({ ...request, publishIfMissing: value });
      assert.deepEqual([answer.ok, suite.reason()], [false, 'invalid_value']);
    }
    suite.world.offer = { version: VERSION, commit: 'a'.repeat(40), digest: 'a'.repeat(64) };
    assert.equal((await suite.harness.call(request)).ok, false);
    assert.equal(suite.reason(), 'audit_other_commit');
    suite.world.offer.commit = COMMIT;
    for (let fields of [{}, { publishIfMissing: true }]) {
      let preview = await suite.harness.call({ ...request, ...fields });
      assert.equal(preview.ok, true, preview.error);
      assert.equal(preview.change.actions, undefined);
      let changed = await suite.harness.call({ action: 'apply', previewId: preview.previewId, publishIfMissing: true });
      assert.deepEqual([changed.ok, suite.reason()], [false, 'field_not_allowed']);
    }
    assert.deepEqual([calls, suite.github.writes(), suite.record()], [[], [], null]);
  });

  it('previews what it will do and changes nothing', async () => {
    let preview = await suite.harness.call({ action: 'preview', ...UPDATE });
    assert.equal(preview.ok, true, preview.error);
    assert.deepEqual([preview.change.version, preview.change.commit], [VERSION, COMMIT]);
    let actions = preview.change.actions.join('\n');
    for (let part of ['release/development', 'REVIEWED_DEVELOPMENT_SHA', 'APPROVED_DEVELOPMENT_SHA', `prerelease development-${VERSION}`, 'managed update']) {
      assert.ok(actions.includes(part), part);
    }
    assert.deepEqual([suite.github.writes(), suite.record()], [[], null]);
  });

  it('publishes once and installs, with one id and exactly the allowed calls', async () => {
    let applied = await suite.harness.applied(UPDATE);
    assert.deepEqual([applied.ok, applied.pending], [true, true], applied.error);
    assert.deepEqual(suite.github.writes(), [], 'the answer comes before the first step');
    await suite.toPhase('handed_over');
    await suite.ticks(3);
    assert.deepEqual(suite.github.writes(), RELEASE_WRITES);
    let state = suite.github.read();
    assert.deepEqual([state.branch, state.variables.REVIEWED_DEVELOPMENT_SHA, state.variables.APPROVED_DEVELOPMENT_SHA], [COMMIT, COMMIT, COMMIT]);
    assert.deepEqual(state.releases.map(release => [release.tag_name, release.prerelease]), [[`development-${VERSION}`, true]]);
    let [push, dispatch] = [1, 3].map(index => suite.github.calls().filter(call => !call.name.startsWith('GET '))[index].fields);
    assert.deepEqual([push.force, dispatch.ref, dispatch['inputs[commit]']], ['false', 'main', COMMIT]);
    assert.deepEqual([suite.world.starts.length, suite.world.starts[0].commandId, suite.world.starts[0].authorization.taskId], [1, applied.recordId, 'task-main']);
    assert.equal((await suite.history())[0].pending, true, 'the handover gives the result');
    assert.equal(fs.existsSync(path.join(suite.stateDir, 'runtime-continuity', 'development-publication')), false);
  });

  it('goes on after a restart in each phase', async () => {
    await suite.harness.applied(UPDATE);
    for (let phase of ['review', 'building', 'signing', 'publishing', 'verifying', 'installing']) {
      await suite.toPhase(phase);
      suite.openPublication();
    }
    await suite.toPhase('handed_over');
    suite.openPublication();
    await suite.ticks(2);
    assert.deepEqual([suite.github.writes(), suite.world.starts.length], [RELEASE_WRITES, 1]);
  });

  it('starts no second publication when the backend ended around the start of the first', async () => {
    await suite.harness.applied(UPDATE);
    await suite.toPhase('publishing');
    await suite.ticks();
    let stored = suite.record();
    assert.ok(stored.publish);
    // The start was recorded and never sent: the record ends, and the next call may start it.
    suite.github.set({ publishRuns: [], releases: [] });
    suite.openPublication();
    suite.world.now += 6 * 60_000;
    await suite.ticks();
    assert.match(suite.record().reason, /publish_not_started/);
    assert.equal(suite.github.writes().filter(name => name.startsWith('POST')).length, 1);
    assert.equal((await suite.harness.applied(UPDATE)).ok, true);
    await suite.toPhase('handed_over');
    assert.equal(suite.github.read().releases.length, 1);
    assert.equal(suite.github.writes().filter(name => name === RELEASE_WRITES[1]).length, 1, 'the branch had the commit already');
  });

  it('takes over the running publication of an earlier record', async () => {
    await suite.harness.applied(UPDATE);
    await suite.toPhase('publishing');
    await suite.ticks();
    writeDurable(publicationFile(suite.stateDir), { ...suite.record(), publish: null });
    suite.openPublication();
    await suite.toPhase('handed_over');
    assert.equal(suite.github.writes().filter(name => name.startsWith('POST')).length, 1);
  });

  it('uses an offered release of the commit instead of a second publication', async () => {
    suite.world.offer = { version: VERSION, commit: COMMIT, digest: 'a'.repeat(64) };
    let { change } = await suite.harness.call({ action: 'preview', ...UPDATE });
    assert.deepEqual([change.digest, change.actions], ['a'.repeat(64), undefined]);
  });

  it('refuses a second call while the first one works', async () => {
    let early = await suite.harness.call({ action: 'preview', ...UPDATE });
    assert.equal((await suite.harness.applied(UPDATE)).ok, true);
    assert.equal((await suite.harness.call({ action: 'apply', previewId: early.previewId })).ok, false);
    assert.equal(suite.reason(), 'publication_in_progress');
    assert.equal((await suite.harness.call({ action: 'preview', ...UPDATE })).ok, false);
    assert.equal(suite.reason(), 'publication_in_progress');
    assert.equal((await suite.history()).length, 1);
  });

  let failures = [
    ['the build fails', { build: 'failure' }, /build_failed/, 2],
    ['the rules of the branch refuse the push', { rules: true }, /branch_rules/, 2],
    ['the branch has other commits', { diverged: true }, /not_fast_forward/, 2],
    ['the sign-in may not set the variable', { denied: 'PATCH environments' }, /github_denied/, 1],
    ['the digest of the artifact is wrong', { artifactDigest: `sha256:${'f'.repeat(64)}` }, /artifact_digest/, 2],
    ['the publication fails', { publish: 'failure' }, /publish_failed/, 4],
    ['the release is no prerelease', { release: { prerelease: false } }, /release_differs/, 4],
    ['an asset has another digest', { release: { assets: ['candidate.json', 'candidate.sig', 'candidate.zip']
      .map(name => ({ name, state: 'uploaded', digest: `sha256:${'f'.repeat(64)}` })) } }, /release_differs/, 4],
    ['the artifact is larger than announced', { artifactSize: 10 }, /signing_timeout/, 2],
    ['the release is mutable', { release: { immutable: false } }, /release_differs/, 4],
    ['the release is for another commit', { release: { target_commitish: 'e'.repeat(40) } }, /release_differs/, 4],
  ];
  for (let [name, change, expected, writes] of failures) {
    it(`ends with one result when ${name}`, async () => {
      suite.github.set(change);
      let { recordId } = await suite.harness.applied(UPDATE);
      if (change.artifactSize) {
        await suite.toPhase('signing');
        await suite.ticks(2);
        assert.equal(suite.record().phase, 'signing');
        let received = path.join(suite.stateDir, 'runtime-continuity', 'development-publication', 'unsigned.zip');
        assert.ok(fs.statSync(received).size <= change.artifactSize, 'the download stops at the announced size');
        suite.world.now += PHASE_LIMITS_MS.signing;
      }
      await suite.toPhase('failed');
      await suite.ticks(2);
      suite.results.report();
      assert.match(suite.record().reason, expected);
      assert.deepEqual([suite.github.writes(), suite.world.starts.length], [RELEASE_WRITES.slice(0, writes), 0]);
      let [entry] = await suite.history();
      assert.deepEqual([entry.id, entry.pending, entry.failed], [recordId, false, true]);
      assert.deepEqual(suite.told().map(item => [item.handoverId, item.outcome]), [[recordId, 'cancelled']]);
      assert.match(suite.told()[0].detail, expected);
      assert.equal(suite.world.wakes, 1);
    });
  }

  it('starts a failed build of an earlier request again, once', async () => {
    suite.github.set({ build: 'failure' });
    await suite.harness.applied(UPDATE);
    await suite.toPhase('failed');
    suite.github.set({ build: 'success' });
    assert.equal((await suite.harness.applied(UPDATE)).ok, true);
    await suite.toPhase('building');
    assert.deepEqual(suite.record().rebuild, { runId: 100, attempt: 1 });
    suite.openPublication();
    await suite.toPhase('handed_over');
    assert.equal(suite.record().build.attempt, 2);
    assert.deepEqual(suite.github.writes().filter(name => name.endsWith('/rerun')), ['POST actions/runs/100/rerun']);
  });

  it('does not start a build twice when the backend ended around the new start', async () => {
    suite.github.set({ build: 'failure' });
    await suite.harness.applied(UPDATE);
    await suite.toPhase('failed');
    suite.github.set({ rerun: 'never' });
    await suite.harness.applied(UPDATE);
    await suite.toPhase('building');
    writeDurable(publicationFile(suite.stateDir), { ...suite.record(), phase: 'review' });
    suite.openPublication();
    await suite.toPhase('building');
    await suite.ticks();
    assert.equal(suite.record().phase, 'building');
    suite.world.now += 6 * 60_000;
    await suite.ticks();
    assert.match(suite.record().reason, /build_not_started/);
    assert.equal(suite.github.writes().filter(name => name.endsWith('/rerun')).length, 1);
  });

  it('takes no build of another branch or of a fork', async () => {
    suite.github.set({ build: 'never' });
    await suite.harness.applied(UPDATE);
    await suite.toPhase('building');
    let run = {
      id: 1, run_attempt: 1, path: '.github/workflows/development-build.yml', event: 'push', head_branch: 'release/development',
      head_sha: COMMIT, head_repository: { full_name: 'rnd-pro/mcp-agent-portal' }, status: 'completed', conclusion: 'success',
    };
    for (let change of [{ head_branch: 'other' }, { head_repository: { full_name: 'someone/mcp-agent-portal' } }, { event: 'workflow_dispatch' },
      { path: '.github/workflows/other.yml' }, { head_sha: 'e'.repeat(40) }]) {
      suite.github.set({ buildRuns: [{ ...run, ...change }] });
      await suite.ticks();
      assert.equal(suite.record().phase, 'building', JSON.stringify(change));
    }
    suite.github.set({ buildRuns: [run] });
    await suite.ticks();
    assert.equal(suite.record().phase, 'signing');
  });

  it('ends an installation that does not begin in time, and starts none for a handover of the same id', async () => {
    let { recordId } = await suite.harness.applied(UPDATE);
    await suite.toPhase('installing');
    suite.world.now += PHASE_LIMITS_MS.installing + 1;
    await suite.ticks();
    assert.match(suite.record().reason, /installing_timeout/);
    assert.equal(suite.world.starts.length, 0);

    writeDurable(publicationFile(suite.stateDir), { ...suite.record(), phase: 'installing', reason: null });
    writeDurable(handoverFile(suite.stateDir), { id: recordId, phase: 'draining', stateDir: suite.stateDir });
    await suite.ticks();
    assert.deepEqual([suite.record().phase, suite.world.starts.length], ['handed_over', 0]);
  });

  it('delivers the last result before a new request replaces its record', async () => {
    suite.github.set({ build: 'failure' });
    let first = await suite.harness.applied(UPDATE);
    await suite.toPhase('failed');
    suite.harness.sg.commit([{ op: 'set', path: `mainRights/${first.recordId}`, value: { ...suite.harness.sg.get(`mainRights/${first.recordId}`), pending: true } }], 'test');
    let seen = [];
    suite.world.reportLast = () => seen.push(suite.record().id);
    await suite.harness.applied(UPDATE);
    assert.equal(seen[0], first.recordId);
    assert.notEqual(suite.record().id, first.recordId);
  });

  it('changes nothing on GitHub once another backend owns the state', async () => {
    let real = createDevelopmentGithub({ command: suite.github.command });
    for (let last of ['branchHead', 'setReviewed']) {
      suite.world.owns = true;
      suite.world.github = {
        async [last](...args) {
          let answer = await real[last](...args);
          suite.world.owns = false;
          return answer;
        },
      };
      suite.openPublication();
      if (!suite.record()) await suite.harness.applied(UPDATE);
      await suite.ticks();
      assert.equal(suite.record().phase, 'review');
      assert.deepEqual(suite.github.writes(), last === 'branchHead' ? [] : RELEASE_WRITES.slice(0, 1));
    }
  });

  it('names a damaged record and leaves the results of other changes alone', async (t) => {
    let logged = t.mock.method(console, 'error', () => {});
    let { recordId } = await suite.harness.applied(UPDATE);
    fs.writeFileSync(publicationFile(suite.stateDir), '{');
    writeDurable(handoverFile(suite.stateDir), { id: recordId, phase: 'cancelled', stateDir: suite.stateDir, fromGeneration: 4, authorization: {}, reason: 'Test.' });
    suite.results.report();
    suite.results.report();
    assert.deepEqual(suite.told().map(item => item.handoverId), [recordId]);
    assert.equal(logged.mock.calls.filter(call => /unreadable/.test(call.arguments[0])).length, 1);
    assert.equal((await suite.harness.call({ action: 'preview', ...UPDATE })).ok, false);
    assert.equal(suite.reason(), 'publication_unreadable');
  });

  for (let content of ['[]', '5', '"x"', 'true', '{']) {
    it(`takes a record of ${content} for a damaged one`, async (t) => {
      let logged = t.mock.method(console, 'error', () => {});
      fs.mkdirSync(path.dirname(publicationFile(suite.stateDir)), { recursive: true });
      fs.writeFileSync(publicationFile(suite.stateDir), content);
      let answer = await suite.harness.call({ action: 'preview', ...UPDATE });
      assert.deepEqual([answer.ok, suite.reason()], [false, 'publication_unreadable']);
      suite.results.report();
      suite.results.report();
      assert.equal(logged.mock.calls.filter(call => /unreadable/.test(call.arguments[0])).length, 1);
      await assert.rejects(suite.publication.tick());
      assert.equal(fs.readFileSync(publicationFile(suite.stateDir), 'utf8'), content, 'it stays as evidence');
    });
  }

  it('records the new start of a build before it asks for it', async () => {
    suite.github.set({ build: 'failure' });
    await suite.harness.applied(UPDATE);
    await suite.toPhase('failed');
    let recorded = [];
    suite.world.github = {
      async rerunBuild() {
        recorded.push(suite.record().rebuild);
        throw new GithubUnavailable('No answer');
      },
    };
    suite.openPublication();
    await suite.harness.applied(UPDATE);
    await suite.toPhase('building');
    assert.deepEqual(recorded, [{ runId: 100, attempt: 1 }]);
  });

  it('waits through a failed or limited lookup of the main branch', async () => {
    await suite.harness.applied(UPDATE);
    for (let [limited, times] of [[false, 1], [true, 1]]) {
      suite.github.set({ offline: limited ? 0 : times, limited: limited ? times : 0 });
      await suite.ticks();
      assert.deepEqual([suite.record().phase, suite.github.writes()], ['review', []]);
    }
    await suite.toPhase('handed_over');
  });

  it('waits through a GitHub outage and ends at the limit of the phase', async () => {
    await suite.harness.applied(UPDATE);
    suite.github.set({ offline: 3 });
    await suite.toPhase('building');
    suite.github.set({ buildRuns: [{ ...suite.github.read().buildRuns[0], polls: 1000 }] });
    await suite.ticks(3);
    assert.equal(suite.record().phase, 'building');
    suite.world.now += PHASE_LIMITS_MS.building;
    await suite.ticks();
    assert.match(suite.record().reason, /building_timeout/);
  });

  it('tries the staging again until the public list shows the release', async () => {
    await suite.harness.applied(UPDATE);
    suite.world.stageError = new Error('Development staging failed.');
    await suite.toPhase('verifying');
    await suite.ticks(3);
    assert.equal(suite.record().phase, 'verifying');
    suite.world.stageError = null;
    await suite.toPhase('handed_over');
  });

  it('does nothing when another backend owns the state', async () => {
    await suite.harness.applied(UPDATE);
    suite.world.owns = false;
    await suite.ticks(3);
    assert.deepEqual([suite.record().phase, suite.github.writes()], ['review', []]);
  });
});
