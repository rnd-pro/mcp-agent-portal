// Parts of the update rehearsal (runtime-update-rehearsal.js): a synthetic app bundle whose program stands in for the
// desktop app, the agent that runs MAIN's turn, and the modules of the release copies that would need the network or a
// signature. The product has no switch for any of this: the copies differ from it, as the broken release C does.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { buildRelease, stubAgentSource } from './runtime-continuity-rehearsal-parts.js';
import { buildFixtureApp } from './desktop-release-fixture.js';

/** In place of the signed candidate from the Development channel. */
export function candidateSource(candidate) {
  return `const CANDIDATE = ${JSON.stringify(candidate)};
export async function discoverDevelopmentWithMeta() {
  return { candidate: CANDIDATE, etag: null, notModified: false };
}
export async function discoverDevelopment(stateDir, expected) {
  if (expected && ['commit', 'version', 'digest'].some(key => expected[key] !== CANDIDATE[key])) {
    throw new Error('Different rehearsal candidate requested.');
  }
  return CANDIDATE;
}
export function verifyCandidateSignature() {
  throw new Error('The update rehearsal must not publish a candidate.');
}
export async function verifyDesktopCandidate({ digest }) {
  if (digest !== CANDIDATE.digest) throw new Error('Unknown rehearsal candidate.');
  return CANDIDATE;
}
export async function stageDesktopCandidate() {
  throw new Error('Not part of the rehearsal.');
}
export function desktopTrustFingerprint() {
  return 'rehearsal';
}
`;
}

/** In place of GitHub: the main branch contains the candidate. */
export function releasesSource(candidate) {
  return `export class DevelopmentRateLimitError extends Error {}
export async function developmentReleases() {
  throw new Error('Not part of the rehearsal.');
}
export async function commitOnMain(commit) {
  return commit === ${JSON.stringify(candidate.commit)};
}
export function containedInMain() {
  throw new Error('The update rehearsal must not query GitHub.');
}
`;
}

/**
 * The program of the synthetic app. It does what the desktop app does with these records: it holds the supervisor lock,
 * passes the identity of a handover to the backend, starts a backend that ended by itself again, and at `stop_desktop`
 * stops its backend and exits, so that the update helper can replace the bundle and start it again.
 */
export function appSource({ stateDir, workspace, port, logDir, failTrial, managed = true, webRoot = null }) {
  return `import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
let bundle = process.argv[2];
let dir = path.join(${JSON.stringify(stateDir)}, 'runtime-continuity');
let log = (event, detail = {}) => fs.appendFileSync(${JSON.stringify(path.join(logDir, 'app.jsonl'))}, JSON.stringify({ at: Date.now(), pid: process.pid, event, ...detail }) + '\\n');
let handover = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'desktop-handover.json'), 'utf8'));
  } catch {
    return null;
  }
};
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(dir, 'desktop-supervisor.lock'), String(process.pid));
log('app_started');
let child;
let quitting = false;
let trial = process.env.PORTAL_DESKTOP_TRIAL;
function launch() {
  let env = {
    ...process.env,
    PORTAL_DESKTOP_RESTART: '1',
    PORTAL_DESKTOP_BUNDLE: bundle,
    PORTAL_DESKTOP_PID: String(process.pid),
    SYMBIOTE_DESKTOP_PARENT_PID: String(process.pid),
    AGENT_PORTAL_PORT: ${JSON.stringify(String(port))},
  };
  for (let name of ['PORTAL_DESKTOP_TRIAL', 'PORTAL_RUNTIME_GENERATION', 'PORTAL_RUNTIME_ACTIVATION', 'PORTAL_DESKTOP_MANAGED', 'AGENT_PORTAL_WEB_ROOT']) delete env[name];
  if (${JSON.stringify(managed)}) env.PORTAL_DESKTOP_MANAGED = '1';
  if (${JSON.stringify(webRoot)}) env.AGENT_PORTAL_WEB_ROOT = ${JSON.stringify(webRoot)};
  let record = handover();
  if (['candidate_starting', 'restoring'].includes(record?.phase)) {
    env.PORTAL_DESKTOP_TRIAL = record.id;
    env.PORTAL_RUNTIME_GENERATION = String(record.generation);
    env.PORTAL_RUNTIME_ACTIVATION = record.id;
  }
  let out = fs.openSync(${JSON.stringify(path.join(logDir, 'backend.log'))}, 'a');
  child = spawn(process.execPath, [path.join(bundle, 'Contents/Resources/runtime/agent-portal/index.js'), '--web'], {
    cwd: ${JSON.stringify(workspace)},
    detached: true,
    stdio: ['ignore', out, out],
    env,
  });
  fs.closeSync(out);
  log('backend_started', { backend: child.pid, phase: record?.phase ?? null });
}
let signal = name => {
  if (!child) return false;
  try {
    process.kill(-child.pid, name);
    return true;
  } catch {
    return false;
  }
};
let sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function quit(reason) {
  quitting = true;
  signal('SIGTERM');
  for (let i = 0; i < 60 && signal(0); i += 1) await sleep(50);
  signal('SIGKILL');
  log('app_ended', { reason });
  process.exit(0);
}
process.on('SIGTERM', () => quit('signal'));
// In this candidate only, the supervisor opens but cannot start a backend.
if (${Boolean(failTrial)} && trial) log('trial_failed', { trial });
else launch();
while (true) {
  await sleep(250);
  if (quitting) continue;
  let record = handover();
  if (record?.phase === 'stop_desktop' && record.desktopProcess.pid === process.pid) await quit('handover');
  if (record?.phase === 'stop_for_restore' && record.id === trial) await quit('rollback');
  if (!child) continue;
  if (child.exitCode !== null || child.signalCode !== null) {
    log('backend_ended', { backend: child.pid });
    await sleep(1000);
    if (!quitting && handover()?.phase !== 'stop_for_restore') launch();
  }
}
`;
}

/**
 * @param {object} options
 * @param {string} options.repo
 * @param {string} options.app the bundle to create
 * @param {{commit: string, version: string, stateSchema: number}} options.manifest
 * @param {object} options.candidate
 * @param {{stateDir: string, workspace: string, port: number, logDir: string, failTrial?: boolean}} options.program
 */
export function buildApp({ repo, deps, app, manifest, candidate, program }) {
  let contents = path.join(app, 'Contents');
  let runtime = path.join(contents, 'Resources', 'runtime');
  let portal = path.join(runtime, 'agent-portal');
  if (deps) {
    buildFixtureApp({ repo, deps, app, commit: manifest.commit, version: manifest.version });
  } else {
    for (let dir of [path.join(contents, 'MacOS'), path.join(runtime, 'node', 'bin')]) fs.mkdirSync(dir, { recursive: true });
    execFileSync('cp', ['-c', process.execPath, path.join(runtime, 'node', 'bin', 'node')]);
    buildRelease(repo, portal, manifest);
  }
  let modules = path.join(portal, 'src', 'node', 'runtime-continuity');
  fs.writeFileSync(path.join(modules, 'desktop-candidate.js'), candidateSource(candidate));
  fs.writeFileSync(path.join(modules, 'development-releases.js'), releasesSource(candidate));
  fs.writeFileSync(path.join(contents, 'Resources', 'app.mjs'), appSource(program));
  fs.writeFileSync(path.join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>rehearsal-app</string></dict></plist>
`);
  fs.writeFileSync(path.join(contents, 'MacOS', 'rehearsal-app'), `#!/bin/sh
contents="$(cd "$(dirname "$0")/.." && pwd -P)"
exec "$contents/Resources/runtime/node/bin/node" "$contents/Resources/app.mjs" "$(dirname "$contents")"
`, { mode: 0o755 });
}

/**
 * The stub `claude` of MAIN's turn. On its first turn it makes two refused calls (a card without an audit, and a call without
 * the task credential), then previews and applies the update with its own task credential, and then works on until a tool call
 * is refused at a checkpoint. A race applies a little later so that the owner can start first; a drain-timeout run takes no
 * checkpoint. A resumed session and a later turn only finish.
 * @param {{logFile: string, stateFile: string, startedFile: string, handoverFile: string, steps: number, stepMs: number,
 *   callTimeoutMs: number, raceDelayMs: number, ignoreCheckpoint: boolean}} config
 * @returns {string}
 */
export function stubMainSource(config) {
  return stubAgentSource(config, `
let input = '';
try {
  input = fs.readFileSync(0, 'utf8');
} catch { /* no prompt on stdin */ }
let signals = (argv.join('\\n') + input).match(/Desktop handover [^\\n]*/g) || [];
log({ event: 'prompt', signals });
let sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let rights = async args => {
  let sentAt = Date.now();
  let answer = JSON.parse((await hubCall('main_rights', args)).content[0].text);
  log({ event: args.action, tookMs: Date.now() - sentAt, answer });
  return answer;
};
// The same call as hubCall, but without the task credential of the run and without its session.
async function bareCall(name, args) {
  let hub = JSON.parse(fs.readFileSync(arg('--mcp-config'), 'utf8')).mcpServers['agent-portal'];
  let session = {};
  let post = async (requestId, method, params) => {
    let response = await fetch(hub.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...session },
      body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }),
      signal: AbortSignal.timeout(CONFIG.callTimeoutMs || 10000),
    });
    let sessionId = response.headers.get('mcp-session-id');
    if (sessionId) session = { 'Mcp-Session-Id': sessionId };
    return response;
  };
  await post(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'rehearsal-agent', version: '1' } });
  let response = await post(2, 'tools/call', { name, arguments: args });
  return { status: response.status, body: (await response.text()).slice(0, 500) };
}
async function refusals() {
  let unaudited = await rights({ action: 'preview', right: 'update', cardId: 'unaudited' }).then(() => null, error => error.message);
  if (unaudited === null) throw new Error('The unaudited card was previewed.');
  log({ event: 'refused_unaudited', message: unaudited });
  let bare = await bareCall('main_rights', { action: 'preview', right: 'update', cardId: 'release' });
  log({ event: 'refused_bare', status: bare.status, body: bare.body });
  log({ event: 'refusals_checked', handoverExists: fs.existsSync(CONFIG.handoverFile) });
}
async function turn() {
  if (!fs.existsSync(CONFIG.startedFile)) {
    fs.writeFileSync(CONFIG.startedFile, '');
    await refusals();
    let { previewId, change } = await rights({ action: 'preview', right: 'update', cardId: 'release' });
    if (!previewId || !change || change.publish || change.actions) throw new Error('Expected a local update only.');
    if (CONFIG.raceDelayMs) {
      await sleep(CONFIG.raceDelayMs);
      log({ event: 'apply_sent' });
      let applied = await rights({ action: 'apply', previewId }).catch(error => {
        log({ event: 'apply_refused', message: error.message });
        return null;
      });
      if (!applied) return finish('The owner handover came first.\\nWORKFLOW_RESULT: completed');
      if (!applied.pending) throw new Error('Expected a pending update.');
    } else {
      let applied = await rights({ action: 'apply', previewId });
      if (!applied.pending) throw new Error('Expected a pending update.');
    }
    for (let step = 0; step < CONFIG.steps; step += 1) {
      await sleep(CONFIG.stepMs);
      let answer = CONFIG.ignoreCheckpoint ? null : toolCall(step);
      log({ event: 'step', step, hook: Boolean(hook) });
      if (answer && answer.continue === false) {
        log({ event: 'suspended', step });
        return finish(answer.stopReason || 'suspended');
      }
    }
  }
  finish('Nothing else to do.\\nWORKFLOW_RESULT: completed');
}
setTimeout(() => turn().catch(error => {
  log({ event: 'error', message: error.message });
  process.exit(1);
}), 200);
`);
}
