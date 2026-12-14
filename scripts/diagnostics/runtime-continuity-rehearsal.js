#!/usr/bin/env node
// Runtime continuity rehearsal (isolated, synthetic, no model call): a Portal backend started from release A
// takes a task from a synthetic tracker file, its agent (a stub Claude Code CLI behind the real Agent Pool and
// its checkpoint hook) stages release B, and the owner activates B through the owner controls. The drain parks
// the agent at a checkpoint, the one-shot activator hands over to B, B resumes the session and writes the
// completion once; a row added mid-handover is picked up by B. Then a broken release C is activated and rolled
// back, and with Portal down an offline rollback starts release A again. Timings and counts go to --out.
//
//   node scripts/diagnostics/runtime-continuity-rehearsal.js --port 49121 --out <dir> [--keep]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { startIsolatedRun } from '../../packages/agent-pool-mcp/src/isolation/isolated-run.js';
import { HARNESS_CLEAR_VARIABLES, HARNESS_PROFILES, harnessIsolatedEnv } from '../../packages/agent-pool-mcp/src/runtime/harness-isolation.js';
import { buildRelease, request, stubClaudeSource, syntheticCommit, waitFor, watchRows } from './runtime-continuity-rehearsal-parts.js';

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
fs.mkdirSync(outDir, {
  recursive: true,
});

let run = await startIsolatedRun({
  owner: 'runtime-continuity-rehearsal',
  profiles: [...HARNESS_PROFILES],
  prefix: 'runtime-continuity-rehearsal',
  clearEnv: [...HARNESS_CLEAR_VARIABLES],
  productEnv: home => ({
    ...harnessIsolatedEnv(home),
    AGENT_PORTAL_PORT: String(port),
    AGENT_POOL_ADMISSION: 'off',
  }),
});
let root = run.root;
let home = run.home;
let binDir = path.join(root, 'bin');
let workspace = path.join(root, 'workspace');
let releases = path.join(root, 'releases');
let tasksFile = path.join(root, 'tasks.json');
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
const { readGeneration } = await import('../../src/node/runtime-continuity/generation.js');
const { listActivations, readActivation } = await import('../../src/node/runtime-continuity/activation-record.js');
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
// The workspace lives in the isolation root under the system temp folder, which the Agent Pool refuses as a
// cwd by default; this rehearsal-only pool config (in the isolated home) allows it.
fs.writeFileSync(path.join(home, '.config', 'agent-pool', 'config.json'), JSON.stringify({ safety: { badCwdList: ['/'] } }));
fs.writeFileSync(path.join(binDir, 'claude'), stubClaudeSource({
  stateFile: path.join(root, 'agent-steps.json'),
  effectsFile,
  logFile: agentLog,
  steps: STEPS,
  stepMs: STEP_MS,
  buildStep: BUILD_STEP,
  build: { from: path.join(releases, 'a'), to: path.join(releases, 'b'), manifest: manifests.b },
}), { mode: 0o755 });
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
      leaseTtlMs: 300_000,
      concurrency: 2,
      claimedPatch: { status: 'In progress' },
      donePatch: { status: 'Done' },
      autoRun: { statuses: ['to do'], codeField: 'repo' },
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
let rowOf = title => JSON.parse(fs.readFileSync(tasksFile, 'utf8')).find(row => row.title === title) ?? null;
let api = (method, url, body) => request(port, method, url, body);

async function activate(cardId) {
  let preview = await api('POST', '/api/workflow-board/card/controls/preview', { cardId, action: 'activate_runtime', params: {} });
  if (!preview.body?.available) throw new Error(`Activation preview refused: ${JSON.stringify(preview.body)}`);
  let card = (await api('GET', `/api/workflow-board/card?cardId=${encodeURIComponent(cardId)}`)).body?.card;
  let applied = await api('POST', '/api/workflow-board/card/controls/apply', {
    cardId,
    action: 'activate_runtime',
    commandId: `rehearsal-${Date.now()}`,
    expectedVersion: card.version,
    params: { candidateSha: preview.body.candidate.commit, snapshotId: preview.body.snapshotId },
  });
  if (!applied.body?.ok) throw new Error(`Activation refused: ${JSON.stringify(applied.body)}`);
  return { preview: preview.body, activationId: applied.body.detail };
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

let waitPhase = (id, phases, timeoutMs) => waitFor(() => {
  let record = readActivation(stateDir, id);
  return record && phases.includes(record.phase) ? record : null;
}, { timeoutMs, what: `activation ${id} to reach ${phases.join(' or ')}` });

try {
  // 1. Generation 1 runs release A and takes the first row.
  let first = startRelease({ releaseDir: path.join(releases, 'a'), projectRoot: workspace, port, generation: 1, activationId: null, logFile: path.join(outDir, 'backend-g1.log') });
  started.push(first.identity);
  let gate = await healthGate({ port, expect: { generation: 1, commit: manifests.a.commit }, timeoutMs: 60_000 });
  mark('g1_healthy', { pid: first.pid, healthMs: gate.elapsedMs, reason: gate.reason });
  if (!gate.ok) throw new Error(`Generation 1 is not healthy: ${gate.reason}`);
  report.health = (await api('GET', '/api/health')).body?.runtime;

  addRow({ title: 'Stage the next Portal release', assignee: 'portal-rehearsal', status: 'To do', description: 'Build and stage the release.' });
  mark('row1_added');
  await waitFor(() => fs.existsSync(path.join(releases, 'b', 'release.json')), { timeoutMs: 240_000, what: 'the agent to stage release B' });
  mark('release_b_staged');
  let cardId = rowOf('Stage the next Portal release').session;
  await setCandidate(cardId, { commit: manifests.b.commit, releaseDir: path.join(releases, 'b') });
  mark('candidate_recorded', { cardId });

  // 2. The owner activates B: drain at a checkpoint, snapshot, activator, health gate.
  let applyAt = mark('owner_apply');
  let { preview, activationId } = await activate(cardId);
  report.preview = preview;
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

  await waitFor(() => rowOf('Row added mid-handover')?.claim, { timeoutMs: 60_000, what: 'the mid-handover row to be claimed' });
  let row2ClaimAt = rows.firstClaimAt('Row added mid-handover') ?? Date.now();
  report.pickup = { afterRowAddedMs: row2ClaimAt - row2At, afterHandoverMs: row2ClaimAt - committedAt, pollIntervalMs: 1000, settleMs: 1500 };
  mark('row2_claimed', report.pickup);
  await waitFor(() => /^done$/i.test(rowOf('Stage the next Portal release')?.status ?? ''), { timeoutMs: 400_000, what: 'row 1 to be Done' });
  mark('row1_done');
  await waitFor(() => /^done$/i.test(rowOf('Row added mid-handover')?.status ?? ''), { timeoutMs: 400_000, what: 'row 2 to be Done' });
  mark('row2_done');
  await new Promise(resolve => setTimeout(resolve, 3000));

  // 3. A broken release C is activated and rolled back to B.
  buildRelease(path.join(releases, 'a'), path.join(releases, 'c'), manifests.c);
  fs.writeFileSync(path.join(releases, 'c', 'src', 'node', 'server', 'backend.js'), 'process.exit(3);\n');
  let created = await api('POST', '/api/workflow-board/cards', { id: 'release-c', title: 'Broken release', columnId: 'ideas', metadata: { runtimeCandidate: { commit: manifests.c.commit, releaseDir: path.join(releases, 'c') } } });
  if (!created.body?.ok) throw new Error(`Card for C not created: ${JSON.stringify(created.body)}`);
  let broken = await activate('release-c');
  let rolled = await waitPhase(broken.activationId, ['committed', 'rolled_back', 'failed', 'cancelled'], 120_000);
  started.push(rolled.result?.process);
  report.rollback = rolled;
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
  report.error = error.stack ?? String(error);
  mark('error', { message: error.message });
  let cardIds = JSON.parse(fs.readFileSync(tasksFile, 'utf8')).map(row => row.session).filter(Boolean);
  report.diagnostics = {
    cards: await Promise.all(cardIds.map(id => api('GET', `/api/workflow-board/card?cardId=${encodeURIComponent(id)}`).then(answer => answer.body, failure => failure.message))),
    events: await api('GET', '/api/workflow-board/events').then(answer => answer.body, failure => failure.message),
  };
} finally {
  rows.stop();
  let effects = fs.existsSync(effectsFile) ? fs.readFileSync(effectsFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  let perStep = new Map();
  for (let effect of effects) perStep.set(`${effect.sessionId}:${effect.step}`, (perStep.get(`${effect.sessionId}:${effect.step}`) ?? 0) + 1);
  report.effects = { total: effects.length, duplicates: [...perStep.values()].filter(count => count > 1).length, sessions: [...new Set(effects.map(effect => effect.sessionId))].length };
  report.doneWrites = { row1: rows.doneWrites('Stage the next Portal release'), row2: rows.doneWrites('Row added mid-handover') };
  report.rowChanges = rows.changes;
  report.timeline = timeline;
  report.activations = listActivations(stateDir);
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
