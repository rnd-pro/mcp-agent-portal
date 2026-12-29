// The publication of an audited commit with MAIN's real update right, record, signer and staging, against the local
// stand-in for the GitHub CLI. Only the handover is replaced.
import { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createFakeGithub, provisionPublicKey } from '../../../scripts/diagnostics/development-publication-fake.js';
import { commandHash } from '../../../packages/agent-pool-mcp/src/operations/checkout-commit.js';
import { createChangeResults, changeOutcome } from '../../../src/node/runtime-continuity/change-results.js';
import { stageDesktopCandidate } from '../../../src/node/runtime-continuity/desktop-candidate.js';
import { handoverFile, writeDurable } from '../../../src/node/runtime-continuity/desktop-recovery.js';
import { createDevelopmentGithub } from '../../../src/node/runtime-continuity/development-github.js';
import { readPublication } from '../../../src/node/runtime-continuity/development-publication.js';
import { createPublicationOf } from '../../../src/node/runtime-continuity/development-publication-runtime.js';
import { createSigningKey } from '../../../src/node/runtime-continuity/signing-key.js';
import { createRightsHarness } from './main-rights.js';

export const COMMIT = '1'.repeat(40);
export const VERSION = '99.0.0-alpha.2';
export const UPDATE = Object.freeze({ right: 'update', cardId: 'release', publishIfMissing: true });
export const TEST_RUN = Object.freeze({
  leaseId: 'op-1', commit: COMMIT, commandHash: commandHash(['npm', 'test']), exitReason: 'success', exitCode: 0, endedAt: 500,
});
export const RELEASE_WRITES = [
  'PATCH environments/development-review/variables/REVIEWED_DEVELOPMENT_SHA',
  'PATCH git/refs/heads/release/development',
  'PATCH environments/development-publication/variables/APPROVED_DEVELOPMENT_SHA',
  'POST actions/workflows/development-publish.yml/dispatches',
];

/** Registers the setup of each test. The parts are new for each test, so read them from the answer when they are used. */
export function publicationSuite() {
  let root;
  let stateDir;
  let keyFile;
  let harness;
  let github;
  let publication;
  let results;
  let world;

  function openPublication() {
    let client = { ...createDevelopmentGithub({ command: github.command }), ...world.github };
    let runtime = {
      operationHistory: () => world.operations,
      commitOnMain: commit => client.commitOnMain(commit),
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
      reportLast: () => (world.reportLast ?? results.report)(),
    }, {
      github: client,
      keyFile,
      signing: world.signing,
      runtime: world.ownRuntime ? undefined : runtime,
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
      offer: null, operations: [TEST_RUN], github: {}, signing: undefined, managed: true, owns: true, now: 1_000_000, stagings: 0, starts: [], wakes: 0,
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

  return {
    get root() { return root; },
    get stateDir() { return stateDir; },
    get keyFile() { return keyFile; },
    get harness() { return harness; },
    get world() { return world; },
    get results() { return results; },
    get publication() { return publication; },
    get github() { return github; },
    set github(value) { github = value; },
    openPublication,
    releaseCard,
    record,
    reason,
    ticks,
    toPhase,
    history,
    told,
  };
}
