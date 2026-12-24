#!/usr/bin/env node
// Runtime continuity rehearsal (isolated, synthetic, no model call): a Portal backend started from release A
// takes a task from a synthetic tracker file, its agent (a stub Claude Code CLI behind the real Agent Pool and
// its checkpoint hook) stages release B, and the owner activates B through the owner controls. The drain parks
// the agent at a checkpoint, the one-shot activator hands over to B, B resumes the session and writes the
// completion once; a row added mid-handover is picked up by B. Then a broken release C is activated and rolled
// back (C hangs, ignores its stop, and ps fails meanwhile), and with Portal down an offline rollback starts A again.
// Alongside: a row added in Paused is never taken until it moves to New; a row paused while its agent runs stays
// parked across the handover and continues only after it moves to New (runtime-continuity-rehearsal-paused.js).
// After the handover a generation 1 row write is refused by the fence; a release card is activated only by the
// owner command bound to its preview, never by a card or row change.
// The backend is also stopped while that row is paused, until the lease of its claim has ended, and started again:
// the pause, the claim, the checkpoint and the session stay, and nothing starts before the row moves to New.
// From there the backend runs under a stand-in for the desktop supervisor and is restarted through its restart record,
// once without an answer and once carried out, while another row works (runtime-continuity-rehearsal-managed.js).
// Timings and counts go to --out. The run fails when one of the checks in runtime-continuity-rehearsal-checks.js does.
//
//   node scripts/diagnostics/runtime-continuity-rehearsal.js --port 49121 --out <dir> [--keep]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { startIsolatedRun } from '../../packages/agent-pool-mcp/src/isolation/isolated-run.js';
import { HARNESS_CLEAR_VARIABLES, HARNESS_PROFILES, harnessIsolatedEnv } from '../../packages/agent-pool-mcp/src/runtime/harness-isolation.js';
import { buildRelease, hangingBackendSource, ownerBindingChecks, request, runningBackends, stubClaudeSource, syntheticCommit, unreliablePsSource, waitFor, watchRows } from './runtime-continuity-rehearsal-parts.js';
import { createSupervisor, rehearseManagedRestart } from './runtime-continuity-rehearsal-managed.js';
import { rehearsalChecks } from './runtime-continuity-rehearsal-checks.js';
import { claimExpiry, claimToken, createPausedProbe } from './runtime-continuity-rehearsal-paused.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STEPS = 16;
const STEP_MS = 500;
const BUILD_STEP = 2;

let { values } = parseArgs({
  options: {
    port: { type: 'string' },
    out: { type: 'string' },
    keep: { type: 'boolean' },
  },
});
let port = Number(values.port);
if (!Number.isInteger(port) || !values.out) {
  process.stderr.write('usage: runtime-continuity-rehearsal.js --port <port> --out <dir> [--keep]\n');
  process.exit(64);
}
let outDir = path.resolve(values.out);
fs.mkdirSync(outDir, { recursive: true });

let run = await startIsolatedRun({
  owner: 'runtime-continuity-rehearsal',
  profiles: [...HARNESS_PROFILES],
  prefix: 'runtime-continuity-rehearsal',
  clearEnv: [...HARNESS_CLEAR_VARIABLES],
  productEnv: home => ({
    ...harnessIsolatedEnv(home),
    AGENT_PORTAL_PORT: String(port),
  }),
});
let root = run.root;
let home = run.home;
let binDir = path.join(root, 'bin');
let workspace = path.join(root, 'workspace');
let releases = path.join(root, 'releases');
let tasksFile = path.join(root, 'tasks.json');
let stepsFile = path.join(root, 'agent-steps.json');
let effectsFile = path.join(outDir, 'agent-effects.jsonl');
let agentLog = path.join(outDir, 'agent-runs.jsonl');
let timeline = [];
let mark = (event, detail = {}) => {
  let entry = {
    at: Date.now(),
    event,
    ...detail,
  };
  timeline.push(entry);
  process.stdout.write(`${new Date(entry.at).toISOString()} ${event} ${JSON.stringify(detail)}\n`);
  return entry.at;
};

const { writePortalConfig } = await import('../../src/node/ops/config-file.js');
const { portalStateDir } = await import('../../src/node/ops/portal-paths.js');
const { createGenerationFence, readGeneration } = await import('../../src/node/runtime-continuity/generation.js');
const { fencedSource } = await import('../../src/node/tracker-queue/tracker-continuity.js');
const { createJsonFileTaskSource } = await import('../../src/node/tracker-queue/task-sources.js');
const { listActivations, readActivation } = await import('../../src/node/runtime-continuity/activation-record.js');
const { readManagedRestart } = await import('../../src/node/runtime-continuity/managed-restart.js');
const { healthGate, startRelease, stopProcess } = await import('../../src/node/runtime-continuity/release-launch.js');

let stateDir = portalStateDir();
let head = execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
let version = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;
let manifests = {
  a: { commit: head, version, stateSchema: 1 },
  b: { commit: syntheticCommit(head, 'b'), version, stateSchema: 1 },
  c: { commit: syntheticCommit(head, 'c'), version, stateSchema: 1 },
};
for (let dir of [binDir, workspace, releases, path.join(home, '.config', 'agent-pool')]) fs.mkdirSync(dir, { recursive: true });
// The board accepts an audit only for a Git revision, so the synthetic workspace is a repository of its own. TMPDIR
// may be inside a checkout: Git must not look for one above the isolation root.
process.env.GIT_CEILING_DIRECTORIES = root;
let git = (...args) => execFileSync('git', ['-C', workspace, '-c', 'user.name=Rehearsal', '-c', 'user.email=rehearsal@example.invalid', ...args], { encoding: 'utf8' }).trim();
git('init', '--quiet', '--initial-branch=main');
fs.writeFileSync(path.join(workspace, 'README.md'), 'Synthetic rehearsal workspace.\n');
git('add', 'README.md');
git('commit', '--quiet', '--message', 'Rehearsal workspace');
if (fs.realpathSync(git('rev-parse', '--show-toplevel')) !== fs.realpathSync(workspace)) throw new Error('Expected the rehearsal workspace to be its own repository.');
// The workspace lives in the isolation root under the system temp folder, which the Agent Pool refuses as a
// cwd by default; this rehearsal-only pool config (in the isolated home) allows it.
fs.writeFileSync(path.join(home, '.config', 'agent-pool', 'config.json'), JSON.stringify({ safety: { badCwdList: ['/'] } }));
// The extensionless stub uses require even when TMPDIR is inside a package with type=module.
fs.writeFileSync(path.join(binDir, 'package.json'), JSON.stringify({ type: 'commonjs' }));
fs.writeFileSync(path.join(binDir, 'claude'), stubClaudeSource({
  port,
  stateFile: stepsFile,
  effectsFile,
  logFile: agentLog,
  steps: STEPS,
  stepMs: STEP_MS,
  buildStep: BUILD_STEP,
  build: { from: path.join(releases, 'a'), to: path.join(releases, 'b'), manifest: manifests.b },
}), { mode: 0o755 });
let psFails = path.join(root, 'ps-fails');
let hangingPid = path.join(root, 'hanging-pid');
fs.writeFileSync(path.join(binDir, 'ps'), unreliablePsSource(psFails), { mode: 0o755 });
process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH}`;
fs.writeFileSync(tasksFile, '[]');
// A synthetic team memory with the agents the default board's stages name.
let teamMemory = path.join(root, 'team-memory');
fs.mkdirSync(path.join(teamMemory, 'agents'), { recursive: true });
for (let slug of ['orchestrator', 'backend-engineer', 'ui-engineer', 'provider-engineer', 'tooling-engineer', 'qa-engineer', 'code-reviewer', 'release-manager']) {
  fs.writeFileSync(path.join(teamMemory, 'agents', `${slug}.md`), `---\nname: ${slug}\nrole: executor\n---\nRehearsal agent ${slug}.\n`);
}
writePortalConfig({
  mcpServers: {},
  projects: [],
  globalCli: {},
  activeProjectIds: [],
  agentPortal: { teamMemoryRoot: teamMemory },
  plugins: {
    'google-workspace': { enabled: false },
    'tracker-queue': {
      workerId: 'portal-rehearsal',
      source: { type: 'json-file', path: tasksFile },
      pollIntervalMs: 1000,
      settleMs: 1500,
      maxWriteLagMs: 1000,
      // Short enough to end while the backend is down.
      leaseTtlMs: 30_000,
      // Row 1, the row paused while running (which keeps its claim) and the row added mid-handover run at once.
      concurrency: 3,
      claimedPatch: { status: 'In progress' },
      donePatch: { status: 'Done' },
      autoRun: { statuses: ['to do', 'new'], codeField: 'repo' },
    },
  },
});

buildRelease(REPO, path.join(releases, 'a'), manifests.a);
mark('release_a_built', { commit: manifests.a.commit });

let rows = watchRows(tasksFile);
let started = [];
let report = { port, root, stateDir, manifests, steps: STEPS, stepMs: STEP_MS };

function addRow(row) {
  let current = JSON.parse(fs.readFileSync(tasksFile, 'utf8'));
  current.push(row);
  fs.writeFileSync(tasksFile, JSON.stringify(current, null, 2));
}
// The owner changing a row's status in the tracker.
function setStatus(title, status) {
  let current = JSON.parse(fs.readFileSync(tasksFile, 'utf8'));
  current.find(row => row.title === title).status = status;
  fs.writeFileSync(tasksFile, JSON.stringify(current, null, 2));
}
let rowOf = title => JSON.parse(fs.readFileSync(tasksFile, 'utf8')).find(row => row.title === title) ?? null;
let api = (method, url, body) => request(port, method, url, body);
let paused = createPausedProbe({ api, rowOf, effectsFile, agentLog, stepsFile });
const PAUSED_AT_INTAKE = 'Added in Paused';
const PAUSED_RUNNING = 'Paused while running';
const RESTARTED = 'Works across the managed restart';
// How long a row paused mid-execute is watched: longer than the board's 60 s reconcile tick.
const PARKED_MS = 75_000;

async function activate(cardId) {
  let preview = await api('POST', '/api/workflow-board/card/controls/preview', { cardId, action: 'activate_runtime', params: {} });
  if (!preview.body?.available) throw new Error(`Activation preview refused: ${JSON.stringify(preview.body)}`);
  let card = (await api('GET', `/api/workflow-board/card?cardId=${encodeURIComponent(cardId)}`)).body?.card;
  let applyBody = {
    cardId,
    action: 'activate_runtime',
    commandId: `rehearsal-${Date.now()}`,
    expectedVersion: card.version,
    params: { candidateSha: preview.body.candidate.commit, snapshotId: preview.body.snapshotId },
  };
  let applied = await api('POST', '/api/workflow-board/card/controls/apply', applyBody);
  if (!applied.body?.ok) throw new Error(`Activation refused: ${JSON.stringify(applied.body)}`);
  // The same command again (a repeated click) applies once.
  let repeated = await api('POST', '/api/workflow-board/card/controls/apply', applyBody).then(answer => answer.body?.status ?? answer.body?.reason ?? null, failure => failure.message);
  return { preview: preview.body, activationId: applied.body.detail, repeated };
}

async function setCandidate(cardId, candidate) {
  let card = (await api('GET', `/api/workflow-board/card?cardId=${encodeURIComponent(cardId)}`)).body?.card;
  let updated = await api('POST', '/api/workflow-board/cards/update', {
    cardId,
    expectedVersion: card.version,
    patch: { metadata: { ...card.metadata, runtimeCandidate: candidate } },
  });
  if (!updated.body?.ok) throw new Error(`Candidate not recorded: ${JSON.stringify(updated.body)}`);
}

// Stops the backend until the lease of the row's claim has ended; the supervisor starts the same release again.
async function restartPastLease(title, session) {
  let before = await paused.kept(title, session);
  let previous = readGeneration(stateDir);
  let stopped = await stopProcess(previous.process);
  let expiresAt = claimExpiry(rowOf(title).claim);
  mark('stopped_while_paused', { stopped, leaseLeftMs: expiresAt - Date.now() });
  await new Promise(resolve => setTimeout(resolve, Math.max(0, expiresAt - Date.now()) + 2000));
  let startedAt = Date.now();
  supervisor = createSupervisor({
    releaseDir: previous.releaseDir,
    projectRoot: workspace,
    port,
    logFile: path.join(outDir, 'backend-supervised.log'),
    readRecord: () => readManagedRestart(stateDir),
    health: () => api('GET', '/api/health'),
  });
  await supervisor.start();
  let gate = await healthGate({ port, expect: { generation: previous.generation + 1, commit: previous.commit }, timeoutMs: 60_000 });
  mark('restarted_while_paused', { healthMs: gate.elapsedMs, leaseEndedMs: startedAt - expiresAt });
  if (!gate.ok) throw new Error(`The restarted backend is not healthy: ${gate.reason}`);
  return { before, stopped, leaseEndedMs: startedAt - expiresAt, healthMs: gate.elapsedMs };
}

let waitPhase = (id, phases, timeoutMs) => waitFor(() => {
  let record = readActivation(stateDir, id);
  return record && phases.includes(record.phase) ? record : null;
}, { timeoutMs, what: `activation ${id} to reach ${phases.join(' or ')}` });

// Only the rehearsal owner takes the closure decision. The CLI stub never posts owner commands.
async function waitForDone(title) {
  let pendingRun;
  await waitFor(async () => {
    let row = rowOf(title);
    if (/^done$/i.test(row?.status ?? '')) return true;
    if (!row?.session) return false;
    let card = (await api('GET', `/api/workflow-board/card?cardId=${encodeURIComponent(row.session)}`)).body?.card;
    let runId = card?.metadata?.commitDecisionPending?.runId;
    if (!runId || card.runs?.some(run => ['running', 'requested', 'recovering'].includes(run.status))) return false;
    if (pendingRun && runId !== pendingRun) throw new Error(`Audit changed before closure of ${title}.`);
    pendingRun = runId;
    let decision = await api('POST', '/api/workflow-board/cards/commit', {
      cardId: card.id,
      decision: 'no_commit',
      reason: 'Synthetic rehearsal with no Git changes.',
    });
    if (decision.body?.error === 'card_changed') return false;
    if (!decision.body?.ok) throw new Error(`Failed to close ${title}: ${decision.body?.error}`);
    mark('owner_no_commit', { title });
    return false;
  }, { intervalMs: 500, timeoutMs: 400_000, what: `${title} to be Done` });
}

let parked = null;
let supervisor = null;
try {
  // 1. Generation 1 runs release A and parks a live task before taking the release task.
  let first = startRelease({ releaseDir: path.join(releases, 'a'), projectRoot: workspace, port, generation: 1, activationId: null, logFile: path.join(outDir, 'backend-g1.log') });
  started.push(first.identity);
  let gate = await healthGate({ port, expect: { generation: 1, commit: manifests.a.commit }, timeoutMs: 60_000 });
  mark('g1_healthy', { pid: first.pid, healthMs: gate.elapsedMs, reason: gate.reason });
  if (!gate.ok) throw new Error(`Generation 1 is not healthy: ${gate.reason}`);
  report.health = (await api('GET', '/api/health')).body?.runtime;

  // Confirm a real run before pausing it. A single available host slot must suffice to stage B.
  addRow({ title: PAUSED_AT_INTAKE, assignee: 'portal-rehearsal', status: 'Paused', description: 'Waits in Paused until the owner moves it to New.' });
  addRow({ title: PAUSED_RUNNING, assignee: 'portal-rehearsal', status: 'To do', description: 'Paused by the owner while its agent runs.' });
  let atPause = await waitFor(async () => {
    let seen = await paused.sample(PAUSED_RUNNING);
    return seen.liveRuns ? seen : null;
  }, { timeoutMs: 240_000, intervalMs: 150, what: 'the first live run before pausing' });
  let pausedCardId = atPause.cardId;
  setStatus(PAUSED_RUNNING, 'Paused');
  let pauseAt = mark('paused_running_row', { cardId: pausedCardId, liveRuns: atPause.liveRuns });
  let held = await paused.held(PAUSED_RUNNING);
  mark('paused_row_held', { afterPauseMs: held.at - pauseAt });
  parked = paused.watchParked(PAUSED_RUNNING, { claimToken: held.claimToken, effects: held.effects });
  report.paused = { cardId: pausedCardId, atPause, held };

  addRow({ title: 'Stage the next Portal release', assignee: 'portal-rehearsal', status: 'To do', description: 'Build and stage the release.' });
  mark('row1_added');
  await waitFor(() => fs.existsSync(path.join(releases, 'b', 'release.json')), { timeoutMs: 240_000, what: 'the agent to stage release B' });
  mark('release_b_staged');
  let cardId = rowOf('Stage the next Portal release').session;
  await setCandidate(cardId, { commit: manifests.b.commit, releaseDir: path.join(releases, 'b') });
  mark('candidate_recorded', { cardId });

  // 2. The owner activates B: drain at a checkpoint, snapshot, activator, health gate.
  let applyAt = mark('owner_apply');
  let { preview, activationId, repeated } = await activate(cardId);
  report.preview = preview;
  report.repeatedApply = repeated;
  let stopping = await waitPhase(activationId, ['stopping', 'cancelled', 'failed'], 120_000);
  mark('handover_stopping', { phase: stopping.phase });
  addRow({ title: 'Row added mid-handover', assignee: 'portal-rehearsal', status: 'To do', description: 'Picked up by the next generation.' });
  let row2At = mark('row2_added');
  let ended = await waitPhase(activationId, ['committed', 'rolled_back', 'failed', 'cancelled'], 120_000);
  started.push(ended.result?.process);
  let committedAt = mark('handover_ended', { phase: ended.phase });
  report.activation = ended;
  report.drain = ended.drain;
  report.applyToStoppingMs = stopping.history.find(item => item.phase === 'stopping').at - applyAt;

  // Generation fence: a late row write of generation 1 (its last poll finishing after the handover) is refused.
  let rowsBefore = fs.readFileSync(tasksFile, 'utf8');
  let row1Key = String(JSON.parse(rowsBefore).findIndex(row => row.title === 'Stage the next Portal release') + 1);
  let fencedWrite;
  try {
    await fencedSource(createJsonFileTaskSource({ path: tasksFile }), createGenerationFence({ stateDir, generation: 1 })).updateRow(row1Key, { status: 'Done' });
    fencedWrite = { refused: false };
  } catch (error) {
    fencedWrite = { refused: error.code === 'generation_fenced', message: error.message };
  }
  let g1Alive = true;
  try {
    process.kill(first.pid, 0);
  } catch {
    g1Alive = false;
  }
  report.fence = { generation: readGeneration(stateDir).generation, g1Alive, write: fencedWrite, rowsUnchanged: fs.readFileSync(tasksFile, 'utf8') === rowsBefore };
  mark('generation_fence', { refused: fencedWrite.refused, g1Alive });

  // On a one-slot host the first card must release its slot. The watcher timestamps intake independently.
  await waitForDone('Stage the next Portal release');
  mark('row1_done');
  let row2ClaimAt = await waitFor(() => rows.firstClaimAt('Row added mid-handover'), { timeoutMs: 60_000, what: 'the mid-handover row to be claimed' });
  report.pickup = { afterRowAddedMs: row2ClaimAt - row2At, afterHandoverMs: row2ClaimAt - committedAt, pollIntervalMs: 1000, settleMs: 1500 };
  mark('row2_claimed', report.pickup);
  await waitForDone('Row added mid-handover');
  mark('row2_done');

  // Paused rows: the one added in Paused was never claimed; the paused one stayed parked across the handover.
  // Both continue only after the owner moves them to New.
  report.paused.parkedAcrossHandover = parked.stop();
  report.paused.intakeClaimsWhilePaused = rows.changes.filter(change => change.title === PAUSED_AT_INTAKE && change.claim).length;
  report.paused.beforeNew = await paused.sample(PAUSED_RUNNING);
  setStatus(PAUSED_AT_INTAKE, 'New');
  setStatus(PAUSED_RUNNING, 'New');
  let toNewAt = mark('paused_rows_to_new', { parkedSamples: report.paused.parkedAcrossHandover.samples, violations: report.paused.parkedAcrossHandover.violations.length });

  // Paused again while its agent runs the execute stage: the agent stops at its next checkpoint, and the row
  // stays parked for longer than one board tick until it moves to New.
  let session = await waitFor(() => paused.executeSession(pausedCardId, 2), { timeoutMs: 240_000, intervalMs: 200, what: 'the paused row to run its execute stage' });
  setStatus(PAUSED_RUNNING, 'Paused');
  let midPauseAt = mark('paused_mid_execute', { stepsBefore: paused.effectsOf([session]).length });
  let heldMid = await paused.held(PAUSED_RUNNING);
  let stopped = await waitFor(() => paused.agentEvent(session, 'suspended', midPauseAt), { timeoutMs: 5000, what: 'the paused agent to stop at its checkpoint' }).catch(() => null);
  mark('paused_agent_stopped', { atStep: stopped?.step ?? null, afterPauseMs: stopped ? stopped.at - midPauseAt : null });
  parked = paused.watchParked(PAUSED_RUNNING, { claimToken: heldMid.claimToken, sessions: [session], effects: (await paused.sample(PAUSED_RUNNING, [session])).effects });
  let parkedAt = Date.now();
  let claimAt = await waitFor(() => rows.firstClaimAt(PAUSED_AT_INTAKE), { timeoutMs: 60_000, what: 'the row added in Paused to be claimed after New' });
  mark('paused_at_intake_claimed', { afterNewMs: claimAt - toNewAt });
  await waitForDone(PAUSED_AT_INTAKE);
  mark('paused_at_intake_done');
  await new Promise(resolve => setTimeout(resolve, Math.max(0, parkedAt + PARKED_MS - Date.now())));
  report.paused.midExecute = { session, heldAfterMs: heldMid.at - midPauseAt, stopped, parked: parked.stop() };
  mark('parked_before_restart', { samples: report.paused.midExecute.parked.samples, violations: report.paused.midExecute.parked.violations.length });

  // The pause outlives a restart that lasts longer than the lease of the claim.
  let restart = await restartPastLease(PAUSED_RUNNING, session);
  parked = paused.watchParked(PAUSED_RUNNING, { claimToken: heldMid.claimToken, sessions: [session], effects: (await paused.sample(PAUSED_RUNNING, [session])).effects });
  await new Promise(resolve => setTimeout(resolve, PARKED_MS));
  report.paused.restart = { ...restart, parked: parked.stop(), after: await paused.kept(PAUSED_RUNNING, session) };

  // The managed restart: the paused row stays as it is, the working one resumes its session.
  parked = paused.watchParked(PAUSED_RUNNING, { claimToken: heldMid.claimToken, sessions: [session], effects: (await paused.sample(PAUSED_RUNNING, [session])).effects });
  let beforeManaged = await paused.kept(PAUSED_RUNNING, session);
  addRow({ title: RESTARTED, assignee: 'portal-rehearsal', status: 'To do', description: 'Works while the backend is restarted.' });
  mark('restarted_row_added');
  report.managed = await rehearseManagedRestart({
    api,
    supervisor,
    probe: paused,
    rowOf,
    readRecord: () => readManagedRestart(stateDir),
    mark,
    title: RESTARTED,
  });
  await waitForDone(RESTARTED);
  mark('restarted_row_done');
  Object.assign(report.managed, {
    steps: paused.effectsOf([report.managed.session]).map(effect => effect.step),
    claimTokens: [...new Set(rows.changes.filter(change => change.title === RESTARTED && change.claim).map(change => claimToken(change.claim)))],
    parked: parked.stop(),
    before: beforeManaged,
    after: await paused.kept(PAUSED_RUNNING, session),
  });
  setStatus(PAUSED_RUNNING, 'New');
  let supervisedLog = path.join(outDir, 'backend-supervised.log');
  let logged = fs.statSync(supervisedLog).size;
  let resumeAt = mark('paused_row_to_new_again', { parkedSamples: report.paused.restart.parked.samples, violations: report.paused.restart.parked.violations.length });
  await waitForDone(PAUSED_RUNNING);
  mark('paused_running_done');
  let resumedStart = paused.agentEvent(session, 'start', resumeAt, true);
  report.paused.resumed = {
    resumedSession: Boolean(resumedStart),
    afterNewMs: resumedStart ? resumedStart.at - resumeAt : null,
    refusedStarts: fs.readFileSync(supervisedLog).subarray(logged).toString('utf8').split('\n').filter(line => line.includes(`start of card ${pausedCardId} refused`)),
    steps: paused.effectsOf([session]).map(effect => effect.step),
    claimTokens: [...new Set(rows.changes.filter(change => change.title === PAUSED_RUNNING && change.claim).map(change => claimToken(change.claim)))],
  };
  await new Promise(resolve => setTimeout(resolve, 3000));

  // The activator replaces a backend without the desktop app: the supervisor hands B over first.
  await supervisor.stop();
  let supervised = readGeneration(stateDir);
  let alone = startRelease({ releaseDir: supervised.releaseDir, projectRoot: workspace, port, generation: supervised.generation + 1, activationId: null, logFile: path.join(outDir, 'backend-alone.log') });
  started.push(alone.identity);
  let aloneGate = await healthGate({ port, expect: { generation: supervised.generation + 1, commit: supervised.commit }, timeoutMs: 60_000 });
  if (!aloneGate.ok) throw new Error(`The backend without the supervisor is not healthy: ${aloneGate.reason}`);

  // 3. A broken release C is activated and rolled back to B.
  buildRelease(path.join(releases, 'a'), path.join(releases, 'c'), manifests.c);
  fs.writeFileSync(path.join(releases, 'c', 'src', 'node', 'server', 'backend.js'), hangingBackendSource({ marker: psFails, pidFile: hangingPid }));
  let created = await api('POST', '/api/workflow-board/cards', { id: 'release-c', title: 'Broken release', columnId: 'ideas', metadata: { runtimeCandidate: { commit: manifests.c.commit, releaseDir: path.join(releases, 'c') } } });
  if (!created.body?.ok) throw new Error(`Card for C not created: ${JSON.stringify(created.body)}`);
  report.ownerOnly = await ownerBindingChecks({ api, cardId: 'release-c', activations: () => listActivations(stateDir).length });
  mark('owner_binding_checked', report.ownerOnly);
  let broken = await activate('release-c');
  report.ownerOnly.repeatedApply = broken.repeated;
  let rolled = await waitPhase(broken.activationId, ['committed', 'rolled_back', 'failed', 'cancelled'], 120_000);
  started.push(rolled.result?.process);
  report.rollback = rolled;
  report.rollbackBackends = {
    hanging: Number(fs.readFileSync(hangingPid, 'utf8')),
    running: runningBackends(releases),
    serving: readGeneration(stateDir).process?.pid ?? null,
  };
  mark('broken_release_ended', { phase: rolled.phase, rollbackMs: rolled.result?.rollbackMs });

  // 4. Portal down: an offline rollback starts release A from a shell.
  let running = readGeneration(stateDir).process;
  await stopProcess(running);
  mark('portal_stopped', { pid: running?.pid });
  let offlineStart = Date.now();
  execFileSync(process.execPath, [path.join(releases, 'a', 'src', 'node', 'runtime-continuity', 'activator.js'), '--state-dir', stateDir, '--rollback', '--release-dir', path.join(releases, 'a'), '--port', String(port), '--project-root', workspace], { stdio: 'inherit' });
  let offline = listActivations(stateDir).find(record => record.id.startsWith('rollback-'));
  started.push(offline?.result?.process);
  report.offlineRollback = { ...offline, wallMs: Date.now() - offlineStart };
  mark('offline_rollback_ended', { phase: offline?.phase, rollbackMs: offline?.result?.rollbackMs });
  report.finalIdentity = (await api('GET', '/api/runtime/continuity')).body?.identity;
} catch (error) {
  process.exitCode = 1;
  report.error = error.stack ?? String(error);
  mark('error', { message: error.message });
  let cardIds = JSON.parse(fs.readFileSync(tasksFile, 'utf8')).map(row => row.session).filter(Boolean);
  report.diagnostics = {
    cards: await Promise.all(cardIds.map(id => api('GET', `/api/workflow-board/card?cardId=${encodeURIComponent(id)}`).then(answer => answer.body, failure => failure.message))),
    events: await api('GET', '/api/workflow-board/events').then(answer => answer.body, failure => failure.message),
  };
} finally {
  parked?.stop();
  await supervisor?.stop().catch(error => process.stderr.write(`supervisor: ${error.message}\n`));
  rows.stop();
  let effects = fs.existsSync(effectsFile) ? fs.readFileSync(effectsFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  let perStep = new Map();
  for (let effect of effects) perStep.set(`${effect.sessionId}:${effect.step}`, (perStep.get(`${effect.sessionId}:${effect.step}`) ?? 0) + 1);
  report.effects = { total: effects.length, duplicates: [...perStep.values()].filter(count => count > 1).length, sessions: [...new Set(effects.map(effect => effect.sessionId))].length };
  report.doneWrites = {
    row1: rows.doneWrites('Stage the next Portal release'),
    row2: rows.doneWrites('Row added mid-handover'),
    pausedAtIntake: rows.doneWrites(PAUSED_AT_INTAKE),
    pausedRunning: rows.doneWrites(PAUSED_RUNNING),
    restarted: rows.doneWrites(RESTARTED),
  };
  report.rowChanges = rows.changes;
  report.timeline = timeline;
  report.agentRuns = fs.existsSync(agentLog) ? fs.readFileSync(agentLog, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  report.activations = listActivations(stateDir);
  report.checks = report.error ? [] : rehearsalChecks(report);
  for (let check of report.checks) process.stdout.write(`${check.ok ? 'ok  ' : 'FAIL'} ${check.name}${check.ok ? '' : ` ${JSON.stringify(check.seen)}`}\n`);
  if (report.checks.some(check => !check.ok)) process.exitCode = 1;
  report.processes = started.filter(Boolean).map(identity => ({ pid: identity.pid, startedAt: identity.startedAt ?? null }));
  for (let identity of started.filter(Boolean)) await stopProcess(identity, { graceMs: 5000 });
  let logsDir = path.join(stateDir, 'runtime-continuity', 'logs');
  for (let name of fs.existsSync(logsDir) ? fs.readdirSync(logsDir).filter(file => file.endsWith('.log')) : []) {
    fs.copyFileSync(path.join(logsDir, name), path.join(outDir, name));
  }
  for (let name of fs.readdirSync(stateDir).filter(file => /^agent-portal-state\.(json|wal)$/.test(file))) {
    fs.copyFileSync(path.join(stateDir, name), path.join(outDir, name));
  }
  fs.writeFileSync(path.join(outDir, 'rehearsal-report.json'), JSON.stringify(report, null, 2));
  process.stdout.write(`report: ${path.join(outDir, 'rehearsal-report.json')}\n`);
  if (!values.keep) await run.registry.release?.(run.id);
}
