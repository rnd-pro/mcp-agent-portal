#!/usr/bin/env node
// Desktop install rehearsal (isolated, synthetic, no network outside the local fixture, no signing key kept): the
// installed app starts through its own launcher and offers the signed fixture release published in a local folder.
// The release is installed through the app's own HTTP routes (discover, stage-development, plan, start); the real
// helper replaces the bundle, the candidate's health gate decides the outcome. Nothing inside the bundles is replaced:
// the drivers that stand in for the desktop shell and its supervisor live outside them.
// With --fail-trial the candidate's supervisor never starts a backend, so the helper must roll back.
//
// Usage: node scripts/diagnostics/desktop-install-rehearsal.js --deps <checkout> --port <free port> --out <dir> [--fail-trial]
//        [--serve] [--unmanaged] [--web-root <dir>]
import { execFileSync, spawn } from 'node:child_process';
import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DESKTOP = '/api/runtime/continuity/desktop';
const ENDED = ['committed', 'rolled_back', 'cancelled'];
const NOTES = 'Fixture Development release for the #164 install check.';
const ROUTE_MS = 180_000;
const ENDING_MS = 600_000;

let { values } = parseArgs({
  options: {
    deps: { type: 'string' },
    port: { type: 'string' },
    out: { type: 'string' },
    'fail-trial': { type: 'boolean' },
    serve: { type: 'boolean' },
    unmanaged: { type: 'boolean' },
    'web-root': { type: 'string' },
  },
});
let port = Number(values.port);
let failTrial = Boolean(values['fail-trial']);
let serve = Boolean(values.serve);
let unmanaged = Boolean(values.unmanaged);
let webRoot = values['web-root'] ? path.resolve(values['web-root']) : null;
const SERVE_MS = 20 * 60_000;
if (!values.deps || !Number.isInteger(port) || !values.out || process.platform !== 'darwin') {
  process.stderr.write('usage (macOS): desktop-install-rehearsal.js --deps <checkout> --port <port> --out <dir> [--fail-trial] [--serve [--unmanaged] [--web-root <dir>]]\n');
  process.exit(64);
}
let deps = path.resolve(values.deps);
let outDir = path.resolve(values.out);
fs.mkdirSync(outDir, { recursive: true });
for (let name of ['ready.json', 'ended.json', 'stop']) fs.rmSync(path.join(outDir, name), { force: true });
for (let file of ['app.jsonl', 'backend.log']) fs.rmSync(path.join(outDir, file), { force: true });
let appLog = path.join(outDir, 'app.jsonl');

await import('../../test/setup/isolated-home.js');
let isolated = fs.realpathSync(path.dirname(process.env.HOME));
let home = fs.realpathSync(process.env.HOME);
let root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR), 'install-rehearsal-'));
delete process.env.NODE_OPTIONS;
delete process.env.PORTAL_FIXTURE_RELEASE_DIR;
process.env.AGENT_PORTAL_PORT = String(port);
process.env.PORTAL_DESKTOP_AUTO_CHECK = '0';

let { readProcessIdentity } = await import('../../packages/agent-pool-mcp/src/operations/process-identity.js');
let { readRuntimeHealth } = await import('../../src/node/runtime-continuity/runtime-health.js');
let { request, syntheticCommit, waitFor } = await import('./runtime-continuity-rehearsal-parts.js');
let { appSource } = await import('./runtime-update-rehearsal-parts.js');
let { buildFixtureApp } = await import('./desktop-release-fixture.js');
let { provisionTrust, publishFixtureRelease } = await import('./desktop-release-channel.js');

const { writePortalConfig } = await import('../../src/node/ops/config-file.js');
const { portalStateDir } = await import('../../src/node/ops/portal-paths.js');
const { readHandover } = await import('../../src/node/runtime-continuity/desktop-recovery.js');
const { readGeneration } = await import('../../src/node/runtime-continuity/generation.js');
const { stopProcess } = await import('../../src/node/runtime-continuity/release-launch.js');

let stateDir = portalStateDir();
let inside = target => target === isolated || target.startsWith(isolated + path.sep);
let portBusy = number => new Promise(resolve => {
  let server = net.createServer();
  server.once('error', () => resolve(true));
  server.once('listening', () => server.close(() => resolve(false)));
  server.listen(number, '127.0.0.1');
});
if (!inside(home) || !inside(stateDir) || !inside(root)) {
  throw new Error(`Refusing to run: HOME or the state folder is outside the isolated root ${isolated}.`);
}
if (await portBusy(port)) throw new Error(`Refusing to run: port ${port} is busy.`);
console.log(`isolated root ok; state and HOME inside it; port ${port} free`);
let api =(method, urlPath, body, timeoutMs) => request(port, method, urlPath, body, timeoutMs);
let linesOf = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []);
let checks = [];
let check = (label, pass, detail = '') => {
  checks.push(pass);
  console.log(`${pass ? 'ok' : 'FAIL'} ${label}${detail ? `: ${detail}` : ''}`);
};
let owned = [];

let workspace = path.join(root, 'workspace');
let teamMemory = path.join(root, 'team-memory');
let tasksFile = path.join(root, 'tasks.json');
let releaseDir = path.join(root, 'release');
let installedApp = path.join(root, 'apps', 'Agent Portal.app');
let nextApp = path.join(root, 'next', 'Agent Portal.app');
let preload = path.join(REPO, 'scripts', 'diagnostics', 'desktop-release-preload.mjs');
for (let dir of [workspace, teamMemory, path.dirname(installedApp), path.dirname(nextApp), path.join(home, '.config', 'agent-pool')]) {
  fs.mkdirSync(dir, { recursive: true });
}
fs.writeFileSync(tasksFile, '[]');
fs.writeFileSync(path.join(home, '.config', 'agent-pool', 'config.json'), JSON.stringify({ safety: { badCwdList: ['/'] } }));
execFileSync('git', ['-C', workspace, 'init', '--quiet', '--initial-branch=main']);
writePortalConfig({
  mcpServers: {},
  projects: [],
  globalCli: {},
  activeProjectIds: [],
  agentPortal: { teamMemoryRoot: teamMemory },
  plugins: {
    'google-workspace': { enabled: false },
    'tracker-queue': {
      workerId: 'desktop-install',
      source: { type: 'json-file', path: tasksFile },
      pollIntervalMs: 1000,
      autoRun: { statuses: ['new'], codeField: 'repo' },
    },
  },
});

let driver = (name, drop) => {
  let file = path.join(root, `driver-${name}.mjs`);
  fs.writeFileSync(file, appSource({ stateDir, workspace, port, logDir: outDir, failTrial: drop, managed: !unmanaged, webRoot }));
  return file;
};
let launcher = file => `#!/bin/sh
contents="$(cd "$(dirname "$0")/.." && pwd -P)"
export PORTAL_FIXTURE_RELEASE_DIR='${releaseDir}'
export NODE_OPTIONS='--import ${pathToFileURL(preload).href}'
exec "$contents/Resources/runtime/node/bin/node" '${file}' "$(dirname "$contents")"
`;

let head = execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
let dirty = execFileSync('git', ['-C', REPO, 'status', '--porcelain'], { encoding: 'utf8' }).trim().length > 0;
let version = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;
let previous = { commit: head, version };
let next = { commit: syntheticCommit(head, 'install'), version: `${version}.1` };
console.log(`source dirty=${dirty}`);

let healthy = commit => waitFor(() => readRuntimeHealth(port).then(body => {
  if (body?.identity?.commit !== commit || !body.health?.ok) return null;
  let owner = readGeneration(stateDir);
  let startup = linesOf(appLog).findLast(item => item.event === 'backend_started');
  if (!owner?.process || owner.process.pid !== startup?.backend
    || owner.commit !== commit || owner.generation !== body.identity.generation
    || owner.activationId !== body.identity.activationId
    || !isDeepStrictEqual(owner.process, body.identity.process)) {
    throw new Error('The local port does not belong to this rehearsal backend.');
  }
  let pool = body.health.checks.find(item => item.name === 'pool');
  let watcher = body.health.checks.find(item => item.name === 'watcher');
  return pool?.state === 'ok' && watcher?.state === 'ok' && watcher.detail === 'active' ? body.identity : null;
}, () => null), { timeoutMs: 90_000, intervalMs: 250, what: `a working Pool and watcher on ${commit.slice(0, 8)}` });

let finalState = null;
try {
  buildFixtureApp({ repo: REPO, deps, app: installedApp, commit: previous.commit, version: previous.version, launcher: launcher(driver('installed', false)) });
  buildFixtureApp({ repo: REPO, deps, app: nextApp, commit: next.commit, version: next.version, launcher: launcher(driver('next', failTrial)) });
  let key = crypto.generateKeyPairSync('ed25519');
  let published = await publishFixtureRelease({ app: nextApp, dir: releaseDir, privateKey: key.privateKey, notes: NOTES });
  provisionTrust(stateDir, key.publicKey);

  let first = spawn(path.join(installedApp, 'Contents', 'MacOS', 'rehearsal-app'), { detached: true, stdio: 'ignore' });
  first.unref();
  let started = await healthy(previous.commit);
  console.log(`installed healthy: generation=${started.generation} commit=${started.commit.slice(0, 12)} version=${previous.version}`);

  let cardId = 'install-resting';
  let created = await api('POST', '/api/workflow-board/cards', {
    id: cardId,
    title: 'Resting card of the install check',
    columnId: 'done',
    owner: 'orchestrator',
    acceptanceCriteria: ['The card is unchanged by the update'],
  });
  if (created.status !== 200) throw new Error(`Card setup refused: ${JSON.stringify(created.body)}`);
  let cardBefore = (await api('GET', `/api/workflow-board/card?cardId=${cardId}`)).body.card;
  console.log(`card ${cardId} column=${cardBefore.columnId} version=${cardBefore.version}`);

  let status = (await api('GET', DESKTOP)).body;
  check('a GET reports a managed, trusted installed app',
    status.managed === !unmanaged && (unmanaged || status.unmanagedReason === null) && status.trusted === true
      && status.identity?.version === previous.version && status.identity?.commit === previous.commit,
    `managed=${status.managed} unmanagedReason=${status.unmanagedReason} trusted=${status.trusted} version=${status.identity?.version} commit=${status.identity?.commit}`);

  let commandId;
  if (!serve) {
    let discovered = await api('POST', `${DESKTOP}/discover`, {}, ROUTE_MS);
    let offer = discovered.body.candidate ?? null;
    check('b discover returns the published version, commit and digest',
      discovered.status === 200 && offer?.version === next.version && offer.commit === next.commit && offer.digest === published.digest,
      JSON.stringify(discovered.body));
    let selection = { version: offer?.version, commit: offer?.commit, digest: offer?.digest };

    let staged = await api('POST', `${DESKTOP}/stage-development`, selection, ROUTE_MS);
    let sameCandidate = staged.status === 200 && isDeepStrictEqual(
      [staged.body.candidate?.version, staged.body.candidate?.commit, staged.body.candidate?.digest],
      [offer.version, offer.commit, offer.digest],
    );
    check('c stage-development returns the same candidate', sameCandidate, JSON.stringify(staged.body));

    let planned = await api('POST', `${DESKTOP}/plan`, { digest: offer.digest }, ROUTE_MS);
    let previewOne = planned.body.previewId;
    check('d plan returns previewId and the current generation',
      planned.status === 200 && typeof previewOne === 'string' && planned.body.plan?.generation === status.identity.generation,
      `status=${planned.status} generation=${planned.body.plan?.generation} current=${status.identity.generation}`);

    let replanned = await api('POST', `${DESKTOP}/plan`, { digest: offer.digest }, ROUTE_MS);
    let previewTwo = replanned.body.previewId;
    let startBody = (previewId, commandId = randomUUID()) => ({ ...selection, previewId, commandId });
    let stale = await api('POST', `${DESKTOP}/start`, startBody(previewOne), ROUTE_MS);
    check('e start with the first previewId after a new plan is refused as preview_stale',
      stale.status === 409 && stale.body.code === 'preview_stale', `${stale.status} ${stale.body.error}`);
    check('e no handover record exists after the stale start', !readHandover(stateDir));

    let wrong = await api('POST', `${DESKTOP}/start`, { ...startBody(previewTwo), digest: '0'.repeat(64) }, ROUTE_MS);
    check('f start with a wrong digest is refused', wrong.status === 409, `${wrong.status} ${wrong.body.error}`);
    check('f no handover record exists after the wrong digest', !readHandover(stateDir));

    commandId = randomUUID();
    let same = startBody(previewTwo, commandId);
    let [firstStart, repeatStart, otherStart] = await Promise.all([
      api('POST', `${DESKTOP}/start`, same, ROUTE_MS),
      api('POST', `${DESKTOP}/start`, same, ROUTE_MS),
      api('POST', `${DESKTOP}/start`, startBody(previewTwo), ROUTE_MS),
    ]);
    check('g the two equal starts get the same handover id',
      firstStart.status === 200 && repeatStart.status === 200 && firstStart.body.id === commandId && repeatStart.body.id === commandId,
      `${firstStart.status} ${JSON.stringify(firstStart.body)} | ${repeatStart.status} ${JSON.stringify(repeatStart.body)}`);
    check('g the third start with another command id is refused',
      otherStart.status !== 200, `${otherStart.status} ${otherStart.body.error ?? JSON.stringify(otherStart.body)}`);
  }

  let stopFile = path.join(outDir, 'stop');
  let ended;
  if (serve) {
    let badReleaseDir = path.join(root, 'bad-release');
    let { privateKey } = crypto.generateKeyPairSync('ed25519');
    await publishFixtureRelease({ app: nextApp, dir: badReleaseDir, privateKey, notes: NOTES });
    fs.writeFileSync(path.join(outDir, 'ready.json'), JSON.stringify({
      port,
      releaseDir,
      badReleaseDir,
      installedApp,
      stateDir,
      version: previous.version,
      commit: previous.commit,
      next: { version: next.version, commit: next.commit, digest: published.digest },
      webRoot,
      unmanaged,
    }, null, 2));
    console.log(`serve: ready on port ${port}; waiting for a handover or ${stopFile}`);
    ended = await waitFor(() => {
      if (fs.existsSync(stopFile)) return { phase: 'stopped' };
      let record = readHandover(stateDir);
      return ENDED.includes(record?.phase) ? record : null;
    }, { timeoutMs: SERVE_MS, intervalMs: 250, what: 'a desktop handover or the stop file' });
    commandId = ended.id ?? commandId;
    if (ended.phase !== 'stopped') {
      fs.writeFileSync(path.join(outDir, 'ended.json'), JSON.stringify(ended, null, 2));
    }
  } else {
    ended = await waitFor(() => {
      let record = readHandover(stateDir);
      return ENDED.includes(record?.phase) ? record : null;
    }, { timeoutMs: ENDING_MS, intervalMs: 250, what: 'the desktop handover to end' });
  }
  if (ended.phase !== 'stopped') {
    let expectedPhase = failTrial ? 'rolled_back' : 'committed';
    let expectedVersion = failTrial ? previous.version : next.version;
    check('h the handover ends as expected',
      ended.phase === expectedPhase && (!failTrial || ended.reason === 'Desktop health gate failed.'),
      `phase=${ended.phase} reason=${ended.reason ?? null}`);
    let running = await healthy(failTrial ? previous.commit : next.commit);
    check('h the running backend is healthy on the expected commit',
      running.commit === (failTrial ? previous.commit : next.commit),
      `commit=${running.commit.slice(0, 12)} generation=${running.generation}`);
    if (!failTrial) {
      check('h generation is one above the installed one', running.generation === started.generation + 1,
        `${started.generation} -> ${running.generation}`);
      check('h the activation is the command id', running.activationId === commandId, running.activationId);
    }
    let appLines = linesOf(appLog);
    let trials = appLines.filter(item => item.event === 'trial_failed').length;
    let candidateStarts = appLines.filter(item => item.event === 'backend_started' && item.phase === 'candidate_starting').length;
    if (failTrial) check('h the failed trial is logged once', trials === 1, `trial_failed=${trials}`);
    else check('h exactly one candidate start is logged', candidateStarts === 1 && trials === 0,
      `candidate_starting=${candidateStarts} trial_failed=${trials}`);

    let handovers = fs.readdirSync(path.join(stateDir, 'runtime-continuity', 'desktop-handovers'));
    check('i exactly one handover folder exists', handovers.length === 1 && handovers[0] === commandId, handovers.join(',') || 'none');

    let cardAfter = (await api('GET', `/api/workflow-board/card?cardId=${cardId}`)).body.card;
    check('j the resting card is unchanged after the restart',
      cardAfter.columnId === cardBefore.columnId && cardAfter.title === cardBefore.title && cardAfter.version === cardBefore.version,
      `column=${cardAfter.columnId} version=${cardAfter.version}`);

    let afterStatus = (await api('GET', DESKTOP)).body;
    let drain = (await api('GET', '/api/runtime/continuity')).body.drain;
    let helperLock = fs.existsSync(path.join(stateDir, 'runtime-continuity', 'desktop-handovers', commandId, 'helper.lock'));
    let incoming = fs.readdirSync(path.dirname(installedApp)).filter(name => name.startsWith('.incoming-'));
    check('k GET shows the outcome and the running version',
      JSON.stringify(afterStatus.handover).includes(ended.phase) && afterStatus.identity?.version === expectedVersion,
      `version=${afterStatus.identity?.version} handover=${JSON.stringify(afterStatus.handover).slice(0, 200)}`);
    check('k no helper.lock, no active drain and no incoming bundle remain',
      !helperLock && drain == null && incoming.length === 0,
      `helper.lock=${helperLock} drain=${JSON.stringify(drain)} incoming=${incoming.join(',') || 'none'}`);

    if (!failTrial) {
      let again = await api('POST', `${DESKTOP}/discover`, {}, ROUTE_MS);
      check('l discover offers no release after the update', again.status === 200 && again.body.candidate === null,
        JSON.stringify(again.body));
    }
  }
  finalState = { ended: ended.phase };
  if (serve) {
    await waitFor(() => fs.existsSync(stopFile) ? true : null, { timeoutMs: SERVE_MS, intervalMs: 500, what: 'the stop file' });
  }
} catch (error) {
  check('run completed without an error', false, error.message);
} finally {
  let appLines = linesOf(appLog);
  let live = appLines.filter((line, index) => line.event === 'app_started'
    && !appLines.slice(index + 1).some(item => item.pid === line.pid && ['app_started', 'app_ended'].includes(item.event)));
  for (let { pid, at } of live) {
    let identity = readProcessIdentity(pid);
    if (identity?.name === 'node' && Math.abs(identity.startedAt - at) < 10_000) owned.push(identity);
  }
  for (let identity of owned) await stopProcess(identity, { graceMs: 6000 }).catch(() => {});
  await stopProcess(readGeneration(stateDir)?.process, { graceMs: 5000 }).catch(() => {});
  let records = path.join(stateDir, 'runtime-continuity');
  for (let name of ['desktop-handover.json', 'generation.json']) {
    if (fs.existsSync(path.join(records, name))) fs.copyFileSync(path.join(records, name), path.join(outDir, name));
  }
  let handoverDirs = fs.existsSync(path.join(stateDir, 'runtime-continuity', 'desktop-handovers'))
    ? fs.readdirSync(path.join(stateDir, 'runtime-continuity', 'desktop-handovers'))
    : [];
  for (let id of handoverDirs) {
    let helperLog = path.join(stateDir, 'runtime-continuity', 'desktop-handovers', id, 'helper.log');
    if (fs.existsSync(helperLog)) fs.copyFileSync(helperLog, path.join(outDir, `helper-${id}.log`));
  }
  if (!checks.length || checks.some(pass => !pass)) process.exitCode = 1;
  if (finalState) console.log(`final handover phase: ${finalState.ended}`);
}
