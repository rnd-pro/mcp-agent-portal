#!/usr/bin/env node
// Update rehearsal (isolated, synthetic, no model call, no network, no signature): MAIN's own turn starts the update of
// the desktop app and is one of the runs the update drains. A stub agent behind the real Agent Pool calls main_rights
// with its task credential; the real right, drain, update helper and trial start replace a synthetic app bundle.
// Every run first has MAIN try two refused calls: a card without an audit and a call without the task credential.
// With --crash-in-drain the backend is killed while MAIN's turn is being drained: the app starts it again, and that
// backend ends the update as cancelled. With --fail-trial the new app starts without its backend after replacement,
// so the helper must restore the snapshot and previous app before the next backend can claim a generation.
// With --scenario race the owner starts the same update while MAIN applies it; exactly one may win.
// With --scenario drain-timeout MAIN's run takes no checkpoint, so the drain gives up and the update is cancelled.
// With --deps <checkout> the synthetic bundles hold real dependency folders (buildFixtureApp), so the Portal boots from them.
//
// Usage: node scripts/diagnostics/runtime-update-rehearsal.js --port <free port> --out <dir> [--deps <checkout>]
//   [--crash-in-drain | --fail-trial | --scenario race | --scenario drain-timeout]
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// A busy host refuses starts; the board tries again at its next tick.
const TURN_LIMIT_MS = 600_000;
const ENDING_MS = 420_000;
const DESKTOP = '/api/runtime/continuity/desktop';
const ENDED = ['committed', 'rolled_back', 'cancelled'];
const SCENARIOS = ['default', 'race', 'drain-timeout'];

let { values } = parseArgs({
  options: {
    port: { type: 'string' },
    out: { type: 'string' },
    'crash-in-drain': { type: 'boolean' },
    'fail-trial': { type: 'boolean' },
    deps: { type: 'string' },
    scenario: { type: 'string' },
  },
});
let port = Number(values.port);
let crash = Boolean(values['crash-in-drain']);
let failTrial = Boolean(values['fail-trial']);
let scenario = values.scenario ?? 'default';
let deps = values.deps ? path.resolve(values.deps) : null;
let race = scenario === 'race';
let drainTimeout = scenario === 'drain-timeout';
let exclusive = [crash, failTrial, race || drainTimeout].filter(Boolean).length;
if (!Number.isInteger(port) || !values.out || process.platform !== 'darwin' || exclusive > 1 || !SCENARIOS.includes(scenario)) {
  process.stderr.write('usage (macOS): runtime-update-rehearsal.js --port <port> --out <dir> [--deps <checkout>] [--crash-in-drain | --fail-trial | --scenario race | --scenario drain-timeout]\n');
  process.exit(64);
}
let expected = crash || drainTimeout ? 'cancelled' : failTrial ? 'rolled_back' : 'committed';
let outDir = path.resolve(values.out);
fs.mkdirSync(outDir, { recursive: true });

await import('../../test/setup/isolated-home.js');
let isolated = fs.realpathSync(path.dirname(process.env.HOME));
let home = fs.realpathSync(process.env.HOME);
let root = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR), 'update-rehearsal-')));
delete process.env.NODE_OPTIONS;
for (let name of ['PORTAL_DESKTOP_MANAGED', 'PORTAL_DESKTOP_BUNDLE', 'PORTAL_DESKTOP_PID', 'PORTAL_DESKTOP_TRIAL', 'SYMBIOTE_DESKTOP_PARENT_PID', 'PORTAL_FIXTURE_RELEASE_DIR']) {
  delete process.env[name];
}
process.env.AGENT_PORTAL_PORT = String(port);
process.env.PORTAL_DESKTOP_AUTO_CHECK = '0';
// The handover refuses a state folder behind a link, and TMPDIR is one on macOS.
process.env.AGENT_POOL_LEDGER_DIR = path.join(home, '.agent-portal', 'agent-pool-ledger');
let inside = target => target === isolated || target.startsWith(isolated + path.sep);
let portBusy = number => new Promise(resolve => {
  let server = net.createServer();
  server.once('error', () => resolve(true));
  server.once('listening', () => server.close(() => resolve(false)));
  server.listen(number, '127.0.0.1');
});
if (!inside(home) || !inside(root) || !inside(process.env.AGENT_POOL_LEDGER_DIR)) {
  throw new Error(`Refusing to run: HOME or the work folder is outside the isolated root ${isolated}.`);
}
if (await portBusy(port)) throw new Error(`Refusing to run: port ${port} is busy.`);
console.log(`isolated root ok; HOME and work folder inside it; port ${port} free; deps ${deps ? 'given' : 'none'}; scenario ${scenario}`);

const { commandHash } = await import('../../packages/agent-pool-mcp/src/operations/checkout-commit.js');
const { appendHistory } = await import('../../packages/agent-pool-mcp/src/operations/operation-records.js');
const { DEFAULT_WORKFLOW_BOARD_ID } = await import('../../src/iso/workflow-board.js');
const { readRuntimeHealth } = await import('../../src/node/runtime-continuity/runtime-health.js');
const { request, syntheticCommit, waitFor } = await import('./runtime-continuity-rehearsal-parts.js');
const { buildApp, stubMainSource } = await import('./runtime-update-rehearsal-parts.js');
const { writePortalConfig } = await import('../../src/node/ops/config-file.js');
const { portalStateDir } = await import('../../src/node/ops/portal-paths.js');
const { getStateGraph } = await import('../../src/node/state-graph.js');
const { MAIN_RIGHTS_STATE_PATH } = await import('../../src/node/main-rights/right-record.js');
const { readHandover } = await import('../../src/node/runtime-continuity/desktop-recovery.js');
const { readGeneration } = await import('../../src/node/runtime-continuity/generation.js');
const { stopProcess } = await import('../../src/node/runtime-continuity/release-launch.js');
const { readProcessIdentity } = await import('../../packages/agent-pool-mcp/src/operations/process-identity.js');

let stateDir = portalStateDir();
let handoverFile = path.join(stateDir, 'runtime-continuity', 'desktop-handover.json');
let handoversDir = path.join(stateDir, 'runtime-continuity', 'desktop-handovers');
let mark = (event, detail = {}) => process.stdout.write(`${new Date().toISOString()} ${event} ${JSON.stringify(detail)}\n`);
let api = (method, url, body) => request(port, method, url, body);
let stored = async name => (await api('GET', `/api/state?path=${encodeURIComponent(name)}`)).body?.value ?? {};
let linesOf = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []);
let agentLog = path.join(outDir, 'agent-runs.jsonl');
let appLog = path.join(outDir, 'app.jsonl');
for (let file of [agentLog, appLog]) fs.rmSync(file, { force: true });

let head = execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
let version = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;
let previous = { commit: head, version, stateSchema: 1 };
let next = { commit: syntheticCommit(head, 'update'), version: `${version}.1`, stateSchema: 1 };
let workspace = path.join(root, 'workspace');
let binDir = path.join(root, 'bin');
let app = path.join(root, 'apps', 'Agent Portal.app');
let stagedApp = path.join(root, 'staged', 'Agent Portal.app');
let candidate = {
  commit: next.commit,
  version: next.version,
  digest: 'c'.repeat(64),
  notes: 'Synthetic release',
  appPath: stagedApp,
  releaseDir: path.join(stagedApp, 'Contents', 'Resources', 'runtime', 'agent-portal'),
};
for (let dir of [workspace, binDir, path.dirname(app), path.dirname(stagedApp), path.join(home, '.config', 'agent-pool')]) fs.mkdirSync(dir, { recursive: true });
process.env.GIT_CEILING_DIRECTORIES = root;
let git = (...args) => execFileSync('git', ['-C', workspace, '-c', 'user.name=Rehearsal', '-c', 'user.email=rehearsal@example.invalid', ...args]);
git('init', '--quiet', '--initial-branch=main');
git('commit', '--quiet', '--allow-empty', '--message', 'Rehearsal workspace');
// As in runtime-continuity-rehearsal.js: the workspace is below the system temp folder.
fs.writeFileSync(path.join(home, '.config', 'agent-pool', 'config.json'), JSON.stringify({ safety: { badCwdList: ['/'] } }));
fs.writeFileSync(path.join(binDir, 'package.json'), JSON.stringify({ type: 'commonjs' }));
fs.writeFileSync(path.join(binDir, 'claude'), stubMainSource({
  logFile: agentLog,
  stateFile: path.join(root, 'agent-steps.json'),
  startedFile: path.join(root, 'update-started'),
  handoverFile,
  // Long enough for the backend to be killed between the answer and the checkpoint.
  steps: drainTimeout ? 130 : 60,
  stepMs: 3000,
  // The drain-timeout run takes no checkpoint and stays busy past the drain deadline.
  ignoreCheckpoint: drainTimeout,
  raceDelayMs: race ? 2000 : 0,
  callTimeoutMs: 120_000,
}), { mode: 0o755 });
process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH}`;
let teamMemory = path.join(root, 'team-memory');
fs.mkdirSync(path.join(teamMemory, 'agents'), { recursive: true });
fs.writeFileSync(path.join(teamMemory, 'agents', 'orchestrator.md'), '---\nname: orchestrator\nrole: executor\n---\nRehearsal agent.\n');
let tasksFile = path.join(root, 'tasks.json');
fs.writeFileSync(tasksFile, '[]');
writePortalConfig({
  mcpServers: {},
  projects: [],
  globalCli: {},
  activeProjectIds: [],
  agentPortal: { teamMemoryRoot: teamMemory },
  plugins: {
    'google-workspace': { enabled: false },
    'tracker-queue': {
      workerId: 'update-rehearsal',
      source: { type: 'json-file', path: tasksFile },
      pollIntervalMs: 1000,
      autoRun: { statuses: ['new'], codeField: 'repo' },
    },
  },
});

let program = { stateDir, workspace, port, logDir: outDir };
buildApp({ repo: REPO, deps, app, manifest: previous, candidate, program });
buildApp({ repo: REPO, deps, app: stagedApp, manifest: next, candidate, program: { ...program, failTrial } });

// The proof the right asks for, as an owner's audit and `agent-pool op run` leave it. The unaudited card has none.
let graph = getStateGraph();
let releaseCard = (id, metadata) => ({
  op: 'set',
  path: `workflowCards/${id}`,
  value: { id, boardId: DEFAULT_WORKFLOW_BOARD_ID, columnId: 'done', title: `Synthetic ${id}`, version: 1, metadata },
});
graph.commit([
  releaseCard('release', {
    independentAudit: {
      id: 'audit-1',
      taskId: 'task-audit',
      status: 'approved',
      reviewer: 'code-reviewer',
      commit: next.commit,
      completedAt: Date.now(),
    },
  }),
  releaseCard('unaudited', {}),
], 'rehearsal');
graph.flush();
fs.mkdirSync(process.env.AGENT_POOL_LEDGER_DIR, { recursive: true });
appendHistory(process.env.AGENT_POOL_LEDGER_DIR, [{
  leaseId: 'op-tests',
  commit: next.commit,
  startCommit: next.commit,
  commandHash: commandHash(['npm', 'test']),
  exitReason: 'success',
  exitCode: 0,
}], 200);
mark('apps_built', { previous: previous.commit, next: next.commit });

let checks = [];
let same = (name, seen, expected) => checks.push({ name, ok: isDeepStrictEqual(seen, expected), seen });
let owned = [];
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
  let checks = body.health.checks;
  let pool = checks.find(check => check.name === 'pool');
  let watcher = checks.find(check => check.name === 'watcher');
  return pool?.state === 'ok' && watcher?.state === 'ok' && watcher.detail === 'active' ? body.identity : null;
}, () => null), { timeoutMs: 90_000, intervalMs: 250, what: `a working Pool and watcher on ${commit.slice(0, 8)}` });

// The owner's update: a plan, then a start with the preview it returned, as the panel sends them.
async function ownerUpdate() {
  let planned = await request(port, 'POST', `${DESKTOP}/plan`, { digest: candidate.digest }, 180_000);
  mark('owner_planned', { status: planned.status, body: planned.body });
  if (planned.status !== 200) throw new Error(`The owner's plan was refused: ${JSON.stringify(planned.body)}`);
  await waitFor(() => linesOf(agentLog).find(entry => entry.event === 'apply_sent'), { timeoutMs: TURN_LIMIT_MS, intervalMs: 5, what: 'MAIN to send its apply' });
  let start = request(port, 'POST', `${DESKTOP}/start`, {
    digest: candidate.digest,
    commit: planned.body.candidate.commit,
    version: planned.body.candidate.version,
    previewId: planned.body.previewId,
    snapshotId: planned.body.plan?.snapshotId ?? null,
    commandId: randomUUID(),
  }, 180_000);
  return start.then(answer => ({ status: answer.status, body: answer.body }), error => ({ error: error.message }));
}

try {
  let appProcess = spawn(path.join(app, 'Contents', 'MacOS', 'rehearsal-app'), { detached: true, stdio: 'ignore' });
  appProcess.unref();
  let first = await healthy(previous.commit);
  mark('previous_healthy', { generation: first.generation });

  let configured = await api('POST', '/api/workflow-board/automation', { mode: 'autonomous' });
  let coordinated = await api('POST', '/api/workflow-board/columns/update', { columnId: 'ready', patch: { automation: { coordinator: 'main' } } });
  let created = await api('POST', '/api/workflow-board/cards', {
    id: 'request',
    title: 'Update the Portal',
    columnId: 'ready',
    owner: 'orchestrator',
    acceptanceCriteria: ['The update has a result'],
  });
  for (let answer of [configured, coordinated, created]) if (answer.status !== 200) throw new Error(`Board setup refused: ${JSON.stringify(answer.body)}`);

  let refusals = await waitFor(() => linesOf(agentLog).find(entry => entry.event === 'refusals_checked'), { timeoutMs: TURN_LIMIT_MS, what: 'MAIN to try its refused calls' });
  let refusedCard = linesOf(agentLog).find(entry => entry.event === 'refused_unaudited');
  let refusedBare = linesOf(agentLog).find(entry => entry.event === 'refused_bare');
  mark('refusals', { unaudited: refusedCard?.message ?? null, bare: refusedBare ?? null, handoverExists: refusals.handoverExists });
  same('an unaudited card gets no preview', refusedCard?.message?.includes('The card has no passed independent audit') ?? false, true);
  same('a call without the task credential is refused and gets no preview', Boolean(refusedBare)
    && !refusedBare.body.includes('previewId')
    && (refusedBare.status === 401 || refusedBare.status === 403 || /Unauthori|Forbidden|Only the verified MAIN run/i.test(refusedBare.body)), true);
  same('the refused calls leave no handover', refusals.handoverExists, false);

  let applied = null;
  let ended;
  let mainApplied;
  let ownerAnswer = null;
  if (race) {
    let previewed = await waitFor(() => linesOf(agentLog).find(entry => entry.event === 'preview'), { timeoutMs: TURN_LIMIT_MS, what: 'MAIN to preview the update' });
    mark('main_previewed', { tookMs: previewed.tookMs });
    let ownerStart = await ownerUpdate();
    ownerAnswer = ownerStart;
    ended = await waitFor(() => {
      let record = readHandover(stateDir);
      return ENDED.includes(record?.phase) ? record : null;
    }, { timeoutMs: ENDING_MS, what: 'the race to end' });
    mainApplied = linesOf(agentLog).find(entry => entry.event === 'apply');
    let mainRefused = linesOf(agentLog).find(entry => entry.event === 'apply_refused');
    let ownerWon = ownerAnswer.body?.id === ended.id;
    mark('race_result', { ownerWon, owner: ownerAnswer, mainApply: mainApplied?.answer ?? null, mainRefused: mainRefused?.message ?? null });
    same('exactly one side wins the race', [ownerWon, Boolean(mainApplied)].filter(Boolean).length, 1);
    same('the loser gets a refusal', ownerWon ? Boolean(mainRefused) : ownerAnswer.status !== 200 || Boolean(ownerAnswer.error), true);
    same('the handover belongs to the winner', ended.id, ownerWon ? ownerAnswer.body.id : mainApplied.answer.recordId);
    same('one handover folder exists', fs.existsSync(handoversDir) ? fs.readdirSync(handoversDir).length : -1, 1);
    same('the race ends committed', ended.phase, 'committed');
    let running = await healthy(next.commit);
    same('the next generation is +1 and runs the release', [running.commit, running.generation], [next.commit, first.generation + 1]);
    same('one candidate start', linesOf(appLog).filter(item => item.event === 'backend_started' && item.phase === 'candidate_starting').length, 1);
    same('no lock and no hold is left', [
      fs.existsSync(path.join(ended.workDir, 'helper.lock')),
      (await api('GET', '/api/runtime/continuity')).body.drain,
    ], [false, null]);
  } else {
    applied = await waitFor(() => linesOf(agentLog).find(entry => ['apply', 'error'].includes(entry.event)), { timeoutMs: TURN_LIMIT_MS, what: 'MAIN to apply the update' });
    if (applied.event === 'error') throw new Error(`MAIN's turn failed: ${applied.message}`);
    let atAnswer = readHandover(stateDir);
    let runAtAnswer = Object.values(await stored('workflowRuns')).find(item => item.cardId === 'request');
    mark('main_answered', { tookMs: applied.tookMs, answer: applied.answer, phase: atAnswer?.phase });
    same('MAIN gets a pending answer while its own run is drained', [
      applied.answer.ok, applied.answer.pending, atAnswer?.id === applied.answer.recordId, atAnswer?.phase, runAtAnswer?.status,
    ], [true, true, true, 'draining', 'running']);

    if (crash) {
      let backend = first.process.pid;
      if (!isDeepStrictEqual(readProcessIdentity(backend), first.process)) {
        throw new Error('The rehearsal backend changed before the crash.');
      }
      process.kill(backend, 'SIGKILL');
      mark('backend_killed', { backend });
    }
    ended = await waitFor(() => {
      let record = readHandover(stateDir);
      return ENDED.includes(record?.phase) ? record : null;
    }, { timeoutMs: ENDING_MS, what: 'the update to end' });
    mark('update_ended', { phase: ended.phase, reason: ended.reason ?? null });
    let wanted = crash || failTrial || drainTimeout ? previous.commit : next.commit;
    let running = await healthy(wanted);
    mark('backend_healthy', { generation: running.generation });
    same('the update ends as expected', [ended.id, ended.phase], [applied.answer.recordId, expected]);
    same('the next generation runs the expected release', [running.commit, running.generation],
      [wanted, drainTimeout ? first.generation : first.generation + 1]);
    if (!crash && !drainTimeout) same('the active app owns this change', [running.activationId, running.generation], [ended.id, ended.generation]);
    if (failTrial) {
      same('the new app reached its failed trial', linesOf(appLog).filter(item => item.event === 'trial_failed').map(item => item.trial), [ended.id]);
      same('the helper restored the previous app', ended.reason, 'Desktop health gate failed.');
    }
    if (drainTimeout) {
      same('the cancelled update reports the drain deadline', ended.reason, 'The runtime did not drain before the deadline.');
      same('the backend keeps its process and generation', running.process, first.process);
      same('one app and one backend start', [
        linesOf(appLog).filter(item => item.event === 'app_started').length,
        linesOf(appLog).filter(item => item.event === 'backend_started').length,
      ], [1, 1]);
    }

    let entry = await waitFor(async () => {
      let found = (await stored(MAIN_RIGHTS_STATE_PATH))[applied.answer.recordId];
      return found && !found.pending ? found : null;
    }, { timeoutMs: 30_000, what: 'the result of the right' });
    same('the history entry has the result', entry.failed, crash || failTrial || drainTimeout);
    await waitFor(() => {
      let entries = linesOf(agentLog);
      let told = entries.find(item => item.event === 'prompt' && item.signals.length);
      return told && entries.some(item => item.event === 'end' && item.pid === told.pid) ? entries : null;
    }, { timeoutMs: TURN_LIMIT_MS, intervalMs: 250, what: 'a turn of MAIN to read the result' });
    // A second delivery would come with the next recheck.
    await new Promise(resolve => setTimeout(resolve, 12_000));
    let turns = linesOf(agentLog);
    let signals = turns.flatMap(item => item.signals ?? []);
    mark('main_read_result', { signals });
    let events = Object.values(await stored('workflowTransitions'))
      .filter(event => event.sideEffects?.some(effect => effect.channel === 'desktop_handover' && effect.handoverId === ended.id));
    same('one result on the initiating card', events.map(event => event.cardId), ['request']);
    same('MAIN reads its exact result once', signals.map(line =>
      line.startsWith(`Desktop handover ${ended.id}: ${expected}`) && line.includes(`(journal:${events[0]?.id})`)), [true]);
    let previews = turns.filter(item => item.event === 'preview').map(item => item.answer.change);
    same('only the offered update was requested', previews.map(({ commit, version, digest }) => [commit, version, digest]),
      [[candidate.commit, candidate.version, candidate.digest]]);
    same('the update was applied once', turns.filter(item => item.event === 'apply').length, 1);
    if (!crash && !drainTimeout) {
      let suspended = turns.find(item => item.event === 'suspended');
      let drain = Object.values((await stored('runtimeContinuity')).drains ?? {}).find(item => item.id === `desktop-${ended.id}`);
      mark('drain', drain?.counts);
      same('the drain counts the run of MAIN as suspended', [Boolean(suspended), drain?.outcome, drain?.counts.suspended, drain?.counts.finished, drain?.counts.unsettled], [true, 'drained', 1, 0, 0]);
    }
    if (drainTimeout) {
      let drain = Object.values((await stored('runtimeContinuity')).drains ?? {}).find(item => item.id === `desktop-${ended.id}`);
      mark('drain', drain?.counts);
      same('the drain gives up on the run of MAIN', [drain?.outcome, drain?.counts.suspended, drain?.counts.unsettled], ['deadline', 0, 1]);
      same('MAIN finished its turn without a checkpoint', turns.some(item => item.event === 'end' && item.pid === turns.find(t => t.event === 'start')?.pid), true);
    }
    same('no lock and no hold is left', [
      fs.existsSync(path.join(ended.workDir, 'helper.lock')),
      (await api('GET', '/api/runtime/continuity')).body.drain,
    ], [false, null]);
  }
} catch (error) {
  process.exitCode = 1;
  mark('error', { message: error.message });
} finally {
  for (let check of checks) process.stdout.write(`${check.ok ? 'ok  ' : 'FAIL'} ${check.name}${check.ok ? '' : ` ${JSON.stringify(check.seen)}`}\n`);
  if (checks.some(check => !check.ok)) process.exitCode = 1;
  // The supervisor may never start a backend. Match its own startup, once per app.
  let appLines = linesOf(appLog);
  let live = appLines.filter((line, index) => line.event === 'app_started'
    && !appLines.slice(index + 1).some(item => item.pid === line.pid && ['app_started', 'app_ended'].includes(item.event)));
  for (let { pid, at } of live) {
    let identity = readProcessIdentity(pid);
    if (identity?.name === 'node' && Math.abs(identity.startedAt - at) < 10_000) owned.push(identity);
  }
  // It stops its backend itself.
  for (let identity of owned) await stopProcess(identity, { graceMs: 6000 });
  await stopProcess(readGeneration(stateDir)?.process, { graceMs: 5000 }).catch(() => {});
  let records = path.join(stateDir, 'runtime-continuity');
  for (let name of ['desktop-handover.json', 'generation.json']) {
    if (fs.existsSync(path.join(records, name))) fs.copyFileSync(path.join(records, name), path.join(outDir, name));
  }
  let ended = readHandover(stateDir);
  let helperLog = ended && path.join(ended.workDir, 'helper.log');
  if (helperLog && fs.existsSync(helperLog)) fs.copyFileSync(helperLog, path.join(outDir, 'helper.log'));
}
