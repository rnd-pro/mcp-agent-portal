// From an authorized commit to an installed update: build branch, unsigned build, signature, prerelease, handover. One
// durable record holds the phase. Each tick does at most one phase and looks at GitHub before it acts, so a restarted
// backend goes on where the last one ended. The publication workflow is started at most once per record: its start is
// recorded first, and a start whose run does not appear ends the record instead of a second start.
import fs from 'node:fs';
import path from 'node:path';

import { RightRefusal } from '../main-rights/rights.js';
import { fetchUnsignedCandidate } from './development-artifact.js';
import {
  APPROVAL_VARIABLE, DEVELOPMENT_BRANCH, GithubUnavailable, REVIEW_VARIABLE, releaseTag,
} from './development-github.js';
import { compareVersions, fileSha256 } from './desktop-candidate-manifest.js';
import { readHandover, writeDurable } from './desktop-recovery.js';
import { continuityDir } from './generation.js';

const MINUTE = 60_000;
/** How long a phase may take. A build or a publication can also wait for an approval on GitHub. */
export const PHASE_LIMITS_MS = Object.freeze({
  review: 15 * MINUTE,
  building: 90 * MINUTE,
  signing: 45 * MINUTE,
  publishing: 60 * MINUTE,
  verifying: 30 * MINUTE,
  installing: 15 * MINUTE,
});
/** A started publication has a run on GitHub within this time. */
const RUN_APPEARS_MS = 5 * MINUTE;
const POLL_MS = 20_000;
const ENDED = new Set(['handed_over', 'failed']);

/**
 * @typedef {object} PublicationRecord
 * @property {string} id of MAIN's right and of the handover
 * @property {'review'|'building'|'signing'|'publishing'|'verifying'|'installing'|'handed_over'|'failed'} phase
 * @property {string} commit
 * @property {string} version
 * @property {string} publicKey fingerprint of the trusted key
 * @property {import('../main-rights/update-authorization.js').RuntimeAuthorization} authorization
 * @property {string|null} newestOperation the newest finished operation the last proof saw
 * @property {number} requestedAt
 * @property {number} phaseAt
 * @property {number} updatedAt
 * @property {{runId: number, attempt: number}|null} build
 * @property {{runId: number, attempt: number}|null} rebuild the failed attempt that was started again
 * @property {{digest: string, manifestSha256: string, signature: string, signatureSha256: string}|null} candidate
 * @property {{startedAt: number, after: number}|null} publish `after`: the newest older run of the workflow for this build
 * @property {string|null} reason
 *
 * @typedef {object} PublicationSteps what the update right does for the record
 * @property {(record: PublicationRecord) => void} assertRequest throws when the record is not what MAIN applied
 * @property {(record: PublicationRecord) => void} assertStored the same, and that audit and tests still hold
 * @property {(record: PublicationRecord) => Promise<string|null>} prove the same, and that the commit is on main; resolves
 *   to the newest operation it saw
 * @property {(record: PublicationRecord) => Promise<void>} stage
 * @property {(record: PublicationRecord) => Promise<void>} install resolves when the handover has begun
 */

/** @param {string} stateDir @returns {string} */
export function publicationFile(stateDir) {
  return path.join(continuityDir(stateDir), 'development-publication.json');
}

/** @param {string} stateDir @returns {PublicationRecord|null} a damaged record throws */
export function readPublication(stateDir) {
  try {
    let record = JSON.parse(fs.readFileSync(publicationFile(stateDir), 'utf8'));
    if (typeof record !== 'object' || Array.isArray(record)) throw new Error('The publication record is no object.');
    return record;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * @param {object} options
 * @param {string} options.stateDir
 * @param {import('./development-github.js').DevelopmentGithub} options.github
 * @param {ReturnType<typeof import('./candidate-signing.js').createCandidateSigning>} options.signing
 * @param {PublicationSteps} options.steps
 * @param {() => string|null} options.trustedKey fingerprint of the key the app checks updates with
 * @param {(pem: string) => string|null} options.fingerprintOf
 * @param {(directory: string) => {commit: string, version: string}} options.verifySigned with the trusted key
 * @param {() => string} options.installedVersion
 * @param {() => boolean} options.managed whether the installed app can replace itself
 * @param {() => boolean} options.owns whether this process is still the backend of the state
 * @param {() => void} options.reportLast delivers the result of the last record
 * @param {() => number} [options.now]
 * @param {number} [options.pollMs]
 */
export function createDevelopmentPublication({
  stateDir, github, signing, steps, trustedKey, fingerprintOf, verifySigned, installedVersion, managed, owns, reportLast,
  now = Date.now, pollMs = POLL_MS,
}) {
  let workDir = path.join(continuityDir(stateDir), 'development-publication');
  let working = false;
  let nextAt = 0;

  function open() {
    let record = readPublication(stateDir);
    return record && !ENDED.has(record.phase) ? record : null;
  }

  function assertIdle() {
    let record;
    try {
      record = open();
    } catch {
      throw new RightRefusal('publication_unreadable', 'The record of the last publication cannot be read: see desktop/RECOVERY.md');
    }
    if (record) {
      throw new RightRefusal('publication_in_progress', `Version ${record.version} is being published (${record.phase}); its result comes by itself`);
    }
  }

  function assertOwner() {
    if (!owns()) throw new Error('Another backend owns this state now.');
  }

  /** @param {PublicationRecord} record @param {Partial<PublicationRecord>} change */
  function save(record, change) {
    assertOwner();
    let at = now();
    Object.assign(record, change, { updatedAt: at, ...(change.phase ? { phaseAt: at } : {}) });
    writeDurable(publicationFile(stateDir), record);
  }

  /** @returns {Promise<string>} the fingerprint of the pair; refuses while the publication is off */
  async function assertReady() {
    if (!managed()) throw new RightRefusal('not_managed', 'This Portal is not the managed desktop app');
    let trusted = trustedKey();
    if (!trusted) throw new RightRefusal('public_key_missing', 'There is no trusted public key for updates');
    if (await signing.fingerprint() !== trusted) {
      throw new RightRefusal('key_mismatch', 'The signing key does not belong to the trusted public key');
    }
    return trusted;
  }

  /**
   * What a publication of this commit would do. Reads only.
   * @param {string} commit an authorized one
   */
  async function plan(commit) {
    assertIdle();
    let publicKey = await assertReady();
    let version = await github.versionAt(commit);
    if (!version) throw new RightRefusal('version_missing', 'The root package.json of the commit has no valid version');
    let used = await github.usedVersions();
    let newest = [...used, installedVersion()].sort(compareVersions).at(-1);
    if (compareVersions(version, newest) <= 0) {
      throw new RightRefusal('version_not_higher', `Version ${version} is not higher than ${newest}: raise it in a new release commit`);
    }
    let githubKey = await github.publicationKey();
    if (!githubKey || fingerprintOf(githubKey) !== publicKey) {
      throw new RightRefusal('github_key_differs', 'The public key in the publication environment is not the trusted one');
    }
    if (!await github.releasesAreImmutable()) {
      throw new RightRefusal('releases_mutable', 'Immutable releases are not enabled in the repository');
    }
    return {
      version,
      publicKey,
      actions: [
        `Set ${REVIEW_VARIABLE.name} in ${REVIEW_VARIABLE.environment} to the commit`,
        `Move ${DEVELOPMENT_BRANCH} forward to the commit, which starts the unsigned build`,
        'Check and sign the build on this Mac',
        `Set ${APPROVAL_VARIABLE.name} in ${APPROVAL_VARIABLE.environment} to the commit`,
        `Publish the public prerelease ${releaseTag(version)}`,
        'Stage it and install it with the managed update; running tasks stop at their next checkpoint and resume',
      ],
    };
  }

  /**
   * Record an authorized publication. The next tick starts it.
   * @param {Pick<PublicationRecord, 'id'|'commit'|'version'|'publicKey'|'authorization'|'newestOperation'>} wanted
   */
  function begin(wanted) {
    assertIdle();
    reportLast();
    let at = now();
    save(/** @type {PublicationRecord} */ ({
      ...wanted, requestedAt: at, build: null, rebuild: null, candidate: null, publish: null, reason: null,
    }), { phase: 'review' });
    nextAt = 0;
  }

  /** @param {PublicationRecord} record */
  async function prove(record) {
    save(record, { newestOperation: await steps.prove(record) });
  }

  async function review(record) {
    await prove(record);
    // The build reads the variable at its start, so it is set before the push.
    let head = await github.branchHead();
    assertOwner();
    await github.setReviewed(record.commit);
    assertOwner();
    if (head !== record.commit) await github.forwardBranch(record.commit);
    else if (!record.rebuild) await rebuildFailed(record);
    save(record, { phase: 'building' });
  }

  /** The branch has the commit since an earlier request: start its failed build again, recorded first and only once. */
  async function rebuildFailed(record) {
    let run = await github.buildRun(record.commit);
    if (run?.status !== 'completed' || run.conclusion === 'success') return;
    save(record, { rebuild: { runId: run.id, attempt: run.run_attempt } });
    await github.rerunBuild(run.id);
  }

  async function building(record) {
    let run = await github.buildRun(record.commit);
    if (record.rebuild && run?.id === record.rebuild.runId && run.run_attempt <= record.rebuild.attempt) {
      if (now() - record.phaseAt <= RUN_APPEARS_MS) return;
      throw new RightRefusal('build_not_started', `The failed build (run ${run.id}) was started again, but no new attempt appeared`);
    }
    if (run?.status !== 'completed') return;
    if (run.conclusion !== 'success') throw new RightRefusal('build_failed', `The build ended with ${run.conclusion} (run ${run.id})`);
    save(record, { phase: 'signing', build: { runId: run.id, attempt: run.run_attempt } });
  }

  async function sign(record) {
    await prove(record);
    let { commit, version, build } = record;
    fs.rmSync(workDir, { recursive: true, force: true });
    let { digest, manifestSha256 } = await fetchUnsignedCandidate(github, { commit, version, ...build }, workDir);
    if (await assertReady() !== record.publicKey) throw new RightRefusal('key_mismatch', 'The trusted key changed after the preview');
    // The download takes long: what is stored here can have changed meanwhile.
    steps.assertStored(record);
    await signing.sign(workDir, manifestSha256);
    let signed = verifySigned(workDir);
    let signatureFile = path.join(workDir, 'candidate.sig');
    if (signed.commit !== commit || await fileSha256(path.join(workDir, 'candidate.json')) !== manifestSha256) {
      throw new RightRefusal('artifact_invalid', 'The manifest changed while it was signed');
    }
    let candidate = {
      digest,
      manifestSha256,
      signature: fs.readFileSync(signatureFile, 'utf8').trim(),
      signatureSha256: await fileSha256(signatureFile),
    };
    console.log(`[development-publication] signed version ${version}: card ${record.authorization.cardId}, commit ${commit}, `
      + `payload ${digest}, public key ${record.publicKey}`);
    save(record, { phase: 'publishing', candidate });
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  async function publishing(record) {
    let build = { commit: record.commit, runId: record.build.runId };
    let runs = await github.publishRuns(build);
    if (!record.publish) {
      let [latest] = runs;
      // A run of an earlier record of this commit that still works or did work is the publication.
      let adopted = latest && (latest.status !== 'completed' || latest.conclusion === 'success');
      if (!adopted) {
        await prove(record);
        assertOwner();
        await github.setApproved(record.commit);
      }
      save(record, { publish: { startedAt: now(), after: adopted ? latest.id - 1 : latest?.id ?? 0 } });
      if (!adopted) await github.startPublish({ ...build, signature: record.candidate.signature });
      return;
    }
    let run = runs.find(item => item.id > record.publish.after);
    if (!run) {
      if (now() - record.publish.startedAt <= RUN_APPEARS_MS) return;
      throw new RightRefusal('publish_not_started', 'The publication was started, but no run of it appeared');
    }
    if (run.status !== 'completed') return;
    if (run.conclusion !== 'success') throw new RightRefusal('publish_failed', `The publication ended with ${run.conclusion} (run ${run.id})`);
    save(record, { phase: 'verifying' });
  }

  async function verifying(record) {
    let release = await github.release(record.version);
    if (!release) return;
    let { digest, manifestSha256, signatureSha256 } = record.candidate;
    let expected = { 'candidate.json': manifestSha256, 'candidate.sig': signatureSha256, 'candidate.zip': digest };
    let names = Object.keys(expected);
    if (release.draft || !release.prerelease || !release.immutable || release.target_commitish !== record.commit
      || release.assets.length !== names.length
      || names.some(name => !release.assets.some(asset => asset.name === name && asset.state === 'uploaded'
        && asset.digest === `sha256:${expected[name]}`))) {
      throw new RightRefusal('release_differs', 'The published prerelease is not the signed candidate');
    }
    await steps.stage(record);
    save(record, { phase: 'installing' });
  }

  async function installing(record) {
    if (readHandover(stateDir)?.id !== record.id) {
      if (now() - record.phaseAt > PHASE_LIMITS_MS.installing) throw new RightRefusal('installing_timeout', 'The update did not begin in time');
      await steps.install(record);
    }
    save(record, { phase: 'handed_over' });
  }

  const PHASES = { review, building, signing: sign, publishing, verifying, installing };

  /** @param {PublicationRecord} record @param {string} code @param {string} message */
  function fail(record, code, message) {
    save(record, { phase: 'failed', reason: `${message} (${code}, version ${record.version}, commit ${record.commit}, during ${record.phase})` });
    fs.rmSync(workDir, { recursive: true, force: true });
    console.error(`[development-publication] ${record.id} failed: ${record.reason}`);
  }

  function failLate(record, detail) {
    if (now() - record.phaseAt <= PHASE_LIMITS_MS[record.phase]) return;
    fail(record, `${record.phase}_timeout`, `The step did not end in time${detail ? `: ${detail}` : ''}`);
  }

  /** @param {PublicationRecord} record @param {any} error */
  function settleError(record, error) {
    // The handover has a record of its own, which gives the result.
    if (record.phase === 'installing' && readHandover(stateDir)?.id === record.id) return save(record, { phase: 'handed_over' });
    if (error instanceof RightRefusal) return fail(record, error.code, error.message);
    // The network, or a release the public list does not show yet: the same phase is tried again until its limit.
    if (error instanceof GithubUnavailable || record.phase === 'verifying') return failLate(record, error.message);
    fail(record, 'error', error.message);
  }

  /**
   * One look at the open record. Calls at any rate are safe: one works at a time, and GitHub is asked at most each `pollMs`.
   * @returns {Promise<void>}
   */
  async function tick() {
    if (working || now() < nextAt) return;
    let record = open();
    if (!record || !owns()) return;
    working = true;
    let { phase } = record;
    try {
      steps.assertRequest(record);
      await PHASES[phase](record);
      if (record.phase === phase) failLate(record, null);
    } catch (error) {
      if (owns()) settleError(record, error);
    } finally {
      working = false;
      nextAt = record.phase === phase ? now() + pollMs : 0;
    }
    if (ENDED.has(record.phase)) reportLast();
  }

  return {
    assertIdle,
    assertReady,
    plan,
    begin,
    tick,
  };
}

/** @typedef {ReturnType<typeof createDevelopmentPublication>} DevelopmentPublication */
