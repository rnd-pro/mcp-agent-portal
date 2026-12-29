#!/usr/bin/env node
// Rehearsal of the Development publication (isolated, synthetic, no network, no model call, no real key): the real update
// right, record, GitHub client and signer process in a backend process of its own, against a local stand-in for `gh`. The
// backend is killed around every call that changes something and in every phase, then started again; each case must end
// with one prerelease and one installation. The managed handover is replaced; one case uses its real start inside a
// synthetic app and is killed while it copies the new app. A minute takes 0.3 seconds.
//
// Usage: node scripts/diagnostics/development-publication-rehearsal.js
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), '..', '..');
const COMMIT = '1'.repeat(40);
const INSTALLED = 'a'.repeat(40);
const VERSION = '99.0.0-alpha.2';
const TIME_FACTOR = 200;
const CASE_LIMIT_MS = 60_000;

let backendDir = process.argv[2] === '--backend' ? process.argv[3] : null;
if (backendDir) await backend(backendDir);
else await rehearse();

/** One backend process: it takes MAIN's request when there is no record, then ticks until the record has ended. */
async function backend(dir) {
  let { StateGraph } = await import('../../src/node/state-graph.js');
  let { createDefaultWorkflowBoard } = await import('../../src/iso/workflow-board.js');
  let { updateRight } = await import('../../src/node/main-rights/update-right.js');
  let { commandHash } = await import('../../packages/agent-pool-mcp/src/operations/checkout-commit.js');
  let { stageDesktopCandidate } = await import('../../src/node/runtime-continuity/desktop-candidate.js');
  let { saveRecord } = await import('../../src/node/main-rights/right-record.js');
  let { handoverFile, readHandover, writeDurable } = await import('../../src/node/runtime-continuity/desktop-recovery.js');
  let { createDevelopmentGithub } = await import('../../src/node/runtime-continuity/development-github.js');
  let { publicationFile, readPublication } = await import('../../src/node/runtime-continuity/development-publication.js');
  let { createPublicationOf } = await import('../../src/node/runtime-continuity/development-publication-runtime.js');
  let file = name => path.join(dir, name);
  let has = name => fs.existsSync(file(name));
  let github = () => JSON.parse(fs.readFileSync(path.join(dir, 'github', 'github.json'), 'utf8'));
  let stateDir = file('state');
  let sg = new StateGraph({ snapshotPath: file('state/state.json'), walPath: file('state/state.wal'), chatsDir: file('state/chats') });
  sg.load();
  if (!sg.get('workflowCards/release')) {
    let independentAudit = { id: 'audit-1', taskId: 'task-audit', status: 'approved', completedAt: 1, reviewer: 'code-reviewer', commit: COMMIT };
    sg.commit([
      { op: 'set', path: 'workflowBoards/board', value: { ...createDefaultWorkflowBoard(), id: 'board' } },
      { op: 'set', path: 'workflowCards/release', value: { id: 'release', boardId: 'board', columnId: 'done', metadata: { independentAudit } } },
    ], 'rehearsal');
  }
  let hold = (when) => {
    if (!has(`install-${when}`)) return;
    fs.rmSync(file(`install-${when}`));
    fs.writeFileSync(file('github/held'), '');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, CASE_LIMIT_MS);
  };
  let client = createDevelopmentGithub({ command: file('github/gh') });
  let runtime = {
    operationHistory: () => (has('untested') ? [] : [{
      leaseId: 'op-1', commit: COMMIT, commandHash: commandHash(['npm', 'test']), exitReason: 'success', exitCode: 0, endedAt: 1,
    }]),
    commitOnMain: commit => client.commitOnMain(commit),
    publication: () => publication,
    updates: {
      check: async () => null,
      async stageDevelopment() {
        let source = fs.mkdtempSync(file('release-'));
        let state = github();
        fs.copyFileSync(state.manifest, path.join(source, 'candidate.json'));
        fs.copyFileSync(state.payload, path.join(source, 'candidate.zip'));
        fs.writeFileSync(path.join(source, 'candidate.sig'), `${readPublication(stateDir).candidate.signature}\n`);
        let { version, commit, digest } = await stageDesktopCandidate({ stateDir, source });
        return { version, commit, digest };
      },
      plan: async ({ digest }) => ({ previewId: 'preview', candidate: { version: VERSION, commit: COMMIT, digest }, plan: { snapshotId: null } }),
      async start({ commandId }, { confirm, onBegun }) {
        confirm();
        hold('before');
        fs.appendFileSync(file('installations'), `${commandId}\n`);
        writeDurable(handoverFile(stateDir), { id: commandId, phase: 'draining', stateDir });
        hold('after');
        onBegun();
      },
    },
  };
  let publication = createPublicationOf({ stateDir, stateGraph: sg, projectRoot: file('projects'), owns: () => true, reportLast() {} }, {
    github: client,
    keyFile: file('keys/ed25519.pem'),
    runtime,
    managed: () => true,
    now: () => Date.now() * TIME_FACTOR,
  });
  if (has('real-start')) Object.assign(runtime.updates, await realStart({ dir, stateDir, sg }));
  let request = async () => {
    let deps = { sg, runtime, caller: { taskId: 'task-main' }, assertMain() {} };
    let { change } = await updateRight.preview(deps, { cardId: 'release', publishIfMissing: true });
    await updateRight.apply(deps, { change }, {
      announce() {
        let id = randomUUID();
        saveRecord(sg, { id, right: 'update', action: 'apply', change, pending: true });
        return id;
      },
    });
  };
  let finish = (result) => {
    fs.writeFileSync(file('result'), result);
    process.exit(0);
  };
  let record = readPublication(stateDir);
  if (!record || has('request')) {
    fs.rmSync(file('request'), { force: true });
    await request().catch(error => finish(`refused: ${error.code ?? error.message}`));
  }
  if (has('second')) await request().then(() => finish('second accepted'), error => fs.writeFileSync(file('second'), error.code));
  while (!['handed_over', 'failed'].includes((record = readPublication(stateDir)).phase)) {
    // Ends this backend as soon as it reaches the phase, or changes the world at that point.
    if (has(`end-in-${record.phase}`)) {
      fs.rmSync(file(`end-in-${record.phase}`));
      process.kill(process.pid, 'SIGKILL');
    }
    if (record.phase === 'signing' && has('change-commit')) {
      fs.rmSync(file('change-commit'));
      writeDurable(publicationFile(stateDir), { ...record, commit: 'e'.repeat(40) });
    }
    if (record.phase === 'signing' && has('limit-lookup')) {
      fs.rmSync(file('limit-lookup'));
      fs.writeFileSync(file('github/github.json'), JSON.stringify({ ...github(), limited: 3 }));
    }
    if (record.phase === 'signing' && has('widen-key')) fs.chmodSync(file('keys/ed25519.pem'), 0o644);
    await publication.tick();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  // The real start gives up after its drain stand-in and records that in the background.
  while (has('real-start') && readHandover(stateDir).phase !== 'cancelled') await new Promise(resolve => setTimeout(resolve, 10));
  finish(record.phase === 'failed' ? `failed: ${/\((\w+), version/.exec(record.reason)?.[1]}` : 'installed');
}

/** The real plan and start of the handover, up to a drain that misses its deadline. */
async function realStart({ dir, stateDir, sg }) {
  let { planDesktopHandover, startDesktopHandover } = await import('../../src/node/runtime-continuity/desktop-handover.js');
  let { writeDurable } = await import('../../src/node/runtime-continuity/desktop-recovery.js');
  let { readIdentity } = await import('../../src/node/runtime-continuity/desktop-process.js');
  let apps = path.dirname(process.env.PORTAL_DESKTOP_BUNDLE);
  writeDurable(path.join(stateDir, 'runtime-continuity', 'generation.json'), {
    generation: 4, commit: INSTALLED, stateSchema: 1, process: readIdentity(process.pid),
  });
  let flag = path.join(dir, 'end-in-copy');
  if (fs.existsSync(flag)) {
    setInterval(() => {
      if (!fs.readdirSync(apps).some(name => name.startsWith('.incoming-'))) return;
      fs.rmSync(flag);
      process.kill(process.pid, 'SIGKILL');
    }, 1);
  }
  return {
    async plan({ digest }) {
      let { version, commit } = await planDesktopHandover({ stateDir, digest });
      return { previewId: 'preview', candidate: { version, commit, digest }, plan: { snapshotId: null } };
    },
    start: ({ digest, commit, version, commandId }, { authorization, confirm, onBegun }) => startDesktopHandover({
      stateDir, digest, commit, version, commandId, authorization, confirm, onBegun,
    }, {
      drain: /** @type {any} */ ({
        active: null,
        async drain() {
          fs.appendFileSync(path.join(dir, 'installations'), `${commandId}\n`);
          return { outcome: 'deadline', startedAt: Date.now() };
        },
        async release() {},
      }),
      stateGraph: sg,
      projectRoot: path.join(dir, 'projects'),
      getPort: () => 49321,
    }),
  };
}

/** An installed app with copies of Node.js and the modules, because the real start runs only inside one. */
function installApp(dir) {
  let bundle = path.join(dir, 'apps', 'Agent Portal.app');
  let runtime = path.join(bundle, 'Contents', 'Resources', 'runtime');
  let portal = path.join(runtime, 'agent-portal');
  let node = path.join(runtime, 'node', 'bin', 'node');
  for (let folder of [path.dirname(node), path.join(portal, 'packages', 'agent-pool-mcp')]) fs.mkdirSync(folder, { recursive: true });
  let clone = (from, to) => execFileSync('/bin/cp', ['-Rc', from, to]);
  clone(process.execPath, node);
  for (let name of ['src', 'scripts', 'package.json', 'packages/agent-pool-mcp/src', 'packages/agent-pool-mcp/package.json']) {
    clone(path.join(REPO, name), path.join(portal, name));
  }
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(portal, 'index.js'), '');
  fs.writeFileSync(path.join(portal, 'release.json'), JSON.stringify({ commit: INSTALLED, stateSchema: 1 }));
  return {
    bundle,
    node,
    script: path.join(portal, path.relative(REPO, SELF)),
    env: { PORTAL_DESKTOP_MANAGED: '1', PORTAL_DESKTOP_BUNDLE: bundle, PORTAL_DESKTOP_PID: String(process.pid) },
  };
}

async function rehearse() {
  await import('../../test/setup/isolated-home.js');
  let { createFakeGithub, provisionPublicKey, secretForms } = await import('./development-publication-fake.js');
  let { treeDigest } = await import('../../src/node/runtime-continuity/desktop-recovery.js');
  let { createSigningKey } = await import('../../src/node/runtime-continuity/signing-key.js');
  let root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'publication-rehearsal-'));
  let failed = 0;
  let number = 0;

  /**
   * @param {string} name
   * @param {{expected: string, github?: object, manifest?: object, files?: string[], key?: (file: string) => void, again?: string, between?: object,
   *   writes?: number, releases?: number, installations?: number, second?: string}} plan
   */
  async function run(name, {
    expected, github: change = {}, manifest, files = [], key, again, between, writes = 4, releases = 1, installations = 1, second,
  }) {
    let dir = path.join(root, String(++number));
    let keyFile = path.join(dir, 'keys', 'ed25519.pem');
    fs.mkdirSync(dir);
    let { pem } = createSigningKey(keyFile);
    let secrets = secretForms(keyFile);
    provisionPublicKey(path.join(dir, 'state'), pem);
    let github = createFakeGithub(path.join(dir, 'github'), { commit: COMMIT, version: VERSION, publicKey: pem, manifestChange: manifest });
    github.set(change);
    for (let file of files) fs.writeFileSync(path.join(dir, file), '');
    key?.(keyFile);
    let app = files.includes('real-start') ? installApp(dir) : null;
    let installedBefore = app && treeDigest(app.bundle);
    let output = '';
    let kills = 0;
    let result = null;
    let start = async () => {
      result = null;
      fs.rmSync(path.join(dir, 'result'), { force: true });
      let deadline = Date.now() + CASE_LIMIT_MS;
      while (!result && Date.now() < deadline) {
        let child = spawn(app?.node ?? process.execPath, [app?.script ?? SELF, '--backend', dir], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, PORTAL_STATE_DIR: path.join(dir, 'state'), AGENT_POOL_LEDGER_DIR: path.join(dir, 'state', 'ledger'), ...app?.env },
        });
        for (let stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
        let closed = once(child, 'close');
        let watch = setInterval(() => {
          if (!fs.existsSync(github.held) && Date.now() < deadline) return;
          clearInterval(watch);
          child.kill('SIGKILL');
          let holder = fs.existsSync(github.held) && Number(fs.readFileSync(github.held, 'utf8'));
          if (holder) process.kill(holder, 'SIGKILL');
          fs.rmSync(github.held, { force: true });
        }, 10);
        let [code, signal] = await closed;
        clearInterval(watch);
        if (signal) kills++;
        else if (code !== 0) break;
        if (fs.existsSync(path.join(dir, 'result'))) result = fs.readFileSync(path.join(dir, 'result'), 'utf8');
      }
      return result ?? 'no result';
    };
    let results = [await start()];
    if (again) {
      if (between) github.set(between);
      fs.writeFileSync(path.join(dir, 'request'), '');
      results.push(await start());
    }
    let state = github.read();
    let count = file => (fs.existsSync(path.join(dir, file)) ? fs.readFileSync(path.join(dir, file), 'utf8').split('\n').filter(Boolean).length : 0);
    let started = github.writes().filter(call => call.startsWith('POST')).length;
    let seen = {
      results: results.join(', then '),
      changed: new Set(github.writes()).size,
      publications: state.publishRuns.length,
      releases: state.releases.length,
      installations: count('installations'),
    };
    let wanted = {
      results: [expected, again].filter(Boolean).join(', then '),
      changed: writes,
      publications: state.publish === 'failure' ? 1 : releases,
      releases,
      installations,
    };
    let problems = Object.keys(wanted).filter(field => seen[field] !== wanted[field]).map(field => `${field}: ${seen[field]}, expected ${wanted[field]}`);
    if (app) {
      if (treeDigest(app.bundle) !== installedBefore) problems.push('the installed app changed');
      if (fs.readdirSync(path.dirname(app.bundle)).length !== 1) problems.push('a copy is left beside the installed app');
      fs.rmSync(path.dirname(app.bundle), { recursive: true });
    }
    let text = output + fs.readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && !entry.parentPath.startsWith(path.dirname(keyFile)))
      .map(entry => fs.readFileSync(path.join(entry.parentPath, entry.name), 'latin1')).join('\n');
    if (secrets.some(secret => text.includes(secret))) problems.push('a part of the key was found');
    if ((files.some(file => /^(end-in|install)-/.test(file)) || change.hold) && !kills) problems.push('the backend was not killed');
    if (second && fs.readFileSync(path.join(dir, 'second'), 'utf8') !== second) problems.push('the second request was not refused');
    if (started > (again ? 2 : 1)) problems.push(`${started} starts`);
    if (problems.length) failed++;
    console.log(`${problems.length ? 'FAIL' : 'ok  '} ${name}: ${problems.length ? problems.join('; ') : seen.results}${kills ? ` (killed ${kills}x)` : ''}`);
    if (problems.length) console.log(output.replaceAll(root, '<root>').slice(-1500));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  let installed = { expected: 'installed' };
  let nothing = { writes: 0, releases: 0, installations: 0 };
  let unsigned = { writes: 2, releases: 0, installations: 0 };
  await run('publication', installed);
  await run('second request while the first works', { ...installed, files: ['second'], second: 'publication_in_progress' });
  await run('second request after the publication', { ...installed, again: 'refused: version_not_higher' });

  for (let phase of ['review', 'building', 'signing', 'publishing', 'verifying', 'installing']) {
    await run(`killed at the start of ${phase}`, { ...installed, files: [`end-in-${phase}`] });
  }
  let calls = {
    'review variable': 'PATCH environments/development-review',
    'branch push': 'PATCH git/refs',
    'approval variable': 'PATCH environments/development-publication',
    'artifact list': 'GET actions/runs',
    'release check': 'GET releases/tags',
  };
  for (let [name, call] of Object.entries(calls)) {
    for (let when of ['before', 'after']) await run(`killed ${when} the ${name}`, { ...installed, github: { hold: { name: call, when } } });
  }
  await run('killed after the publication start', { ...installed, github: { hold: { name: 'POST', when: 'after' } } });
  await run('killed before the publication start', {
    expected: 'failed: publish_not_started', again: 'installed', github: { hold: { name: 'POST', when: 'before' } },
  });
  for (let when of ['before', 'after']) await run(`killed ${when} the handover record`, { ...installed, files: [`install-${when}`] });

  await run('killed while the real start copies the app', { ...installed, files: ['real-start', 'end-in-copy'] });

  await run('record changed to another commit', { ...unsigned, expected: 'failed: request_changed', files: ['change-commit'] });
  await run('lookup of the main branch fails for a while', { ...installed, files: ['limit-lookup'] });
  await run('second request after a failed build', {
    expected: 'failed: build_failed', again: 'installed', writes: 5, github: { build: 'failure' }, between: { build: 'success' },
  });
  await run('not on main', { ...nothing, expected: 'refused: not_on_main', github: { onMain: false } });
  await run('not tested', { ...nothing, expected: 'refused: tests_missing', files: ['untested'] });
  await run('key missing', { ...nothing, expected: 'refused: no_update', key: file => fs.rmSync(file) });
  await run('key file with wide modes', { ...nothing, expected: 'refused: no_update', key: file => fs.chmodSync(file, 0o640) });
  await run('key folder with wide modes', { ...nothing, expected: 'refused: no_update', key: file => fs.chmodSync(path.dirname(file), 0o755) });
  await run('key modes widened before the signature', { ...unsigned, expected: 'failed: key_permissions', files: ['widen-key'] });
  await run('branch rules refuse the push', { ...unsigned, expected: 'failed: branch_rules', github: { rules: true } });
  await run('build fails', { ...unsigned, expected: 'failed: build_failed', github: { build: 'failure' } });
  await run('build never appears', { ...unsigned, expected: 'failed: building_timeout', github: { build: 'never' } });
  await run('wrong artifact digest', { ...unsigned, expected: 'failed: artifact_digest', github: { artifactDigest: `sha256:${'f'.repeat(64)}` } });
  await run('wrong commit in the manifest', { ...unsigned, expected: 'failed: manifest_commit', manifest: { commit: 'e'.repeat(40) } });
  await run('wrong version in the manifest', { ...unsigned, expected: 'failed: manifest_version', manifest: { version: '99.0.0-alpha.3' } });
  await run('wrong payload hash in the manifest', { ...unsigned, expected: 'failed: payload_hash', manifest: { payload: { sha256: '0'.repeat(64) } } });
  await run('publication run fails', { expected: 'failed: publish_failed', releases: 0, installations: 0, github: { publish: 'failure' } });
  await run('release for another commit', { expected: 'failed: release_differs', installations: 0, github: { release: { target_commitish: 'e'.repeat(40) } } });

  fs.rmSync(root, { recursive: true, force: true });
  console.log(`${number - failed} of ${number} cases passed`);
  process.exitCode = failed ? 1 : 0;
}
