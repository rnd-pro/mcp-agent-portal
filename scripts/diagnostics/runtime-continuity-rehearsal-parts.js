// Parts of the runtime continuity rehearsal (runtime-continuity-rehearsal.js): the stub Claude Code CLI the
// Portal-launched agent runs as, the release folders, the synthetic tracker file watcher and HTTP calls.
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

/**
 * What every stub `claude` shares: the stream-json frame of a run, the PreToolUse hook the Agent Pool installed, the
 * step it stopped before, and the Portal hub with the task credential of the run.
 * @param {{logFile: string, stateFile: string, callTimeoutMs?: number}} config the other fields are for `work`
 * @param {string} work the code of the run
 * @returns {string}
 */
export function stubAgentSource(config, work) {
  return `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const CONFIG = ${JSON.stringify(config)};
const argv = process.argv.slice(2);
const arg = name => {
  let index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : null;
};
const model = arg('--model') || 'claude-haiku-5-5';
const sessionId = arg('--resume') || arg('--session-id') || 'stub-' + process.pid + '-' + Date.now();
const guard = JSON.parse(process.env.AGENT_POOL_RUN_GUARD || '{}');
const stage = guard.stage || 'unknown';
const log = event => fs.appendFileSync(CONFIG.logFile, JSON.stringify({ at: Date.now(), pid: process.pid, stage, sessionId, controlFile: guard.controlFile || null, ...event }) + '\\n');
const emit = event => process.stdout.write(JSON.stringify(event) + '\\n');
const PASS = 'Plan: do the work in one step.\\nWork complete.\\nWORKFLOW_RESULT: completed\\nCOMPLETION_PROOF: PASS';
log({ event: 'start', model, resume: Boolean(arg('--resume')) });
emit({ type: 'system', subtype: 'init', apiKeySource: 'none', model, session_id: sessionId, permissionMode: 'bypassPermissions' });
function finish(text, extra = {}) {
  emit({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm', model, content: [{ type: 'text', text }] } });
  emit({ type: 'result', subtype: 'success', result: text, session_id: sessionId, num_turns: 1, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: { [model]: { inputTokens: 1, outputTokens: 1, costUSD: 0 } }, total_cost_usd: 0, ...extra });
  log({ event: 'end', text: text.split('\\n')[0] });
  setTimeout(() => process.exit(0), 50);
}
const settings = arg('--settings');
const hook = settings ? JSON.parse(settings).hooks?.PreToolUse?.[0]?.hooks?.[0]?.command : null;
function toolCall(step) {
  if (!hook) return null;
  let out = cp.execSync(hook, { input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'step-' + step + '.md' }, session_id: sessionId }) }).toString();
  return out.trim() ? JSON.parse(out) : null;
}
function readState() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG.stateFile, 'utf8'));
  } catch {
    return {};
  }
}
function saveStep(step) {
  let state = readState();
  state[sessionId] = step;
  fs.writeFileSync(CONFIG.stateFile, JSON.stringify(state));
}
// The hub Agent Pool configured for this run: its address and the task credential the server identifies the run by.
async function hubCall(name, args) {
  let hub = JSON.parse(fs.readFileSync(arg('--mcp-config'), 'utf8')).mcpServers['agent-portal'];
  let session = {};
  let send = async (id, method, params) => {
    let response = await fetch(hub.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...hub.headers, ...session },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: AbortSignal.timeout(CONFIG.callTimeoutMs || 10000),
    });
    session = { 'Mcp-Session-Id': response.headers.get('mcp-session-id') };
    let answer = await response.json();
    if (answer.error || answer.result?.isError) throw new Error(method + ' refused: ' + JSON.stringify(answer.error ?? answer.result.content));
    return answer.result;
  };
  await send(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'rehearsal-agent', version: '1' } });
  return send(2, 'tools/call', { name, arguments: args });
}
${work}`;
}

/**
 * The stub `claude` (no model is called). It replays a stream-json run. In the execute stage it works in
 * steps; before each step it makes a tool call through the PreToolUse hook the Agent Pool installed, as Claude
 * Code does, so a suspension stops it at that checkpoint and a resume (`--resume <session>`) goes on from the
 * step it stopped before. Each step that ran is one line in the effects log: a step that appears twice is a
 * duplicate effect. At `buildStep` the agent stages a Portal release (a copy of the running one with its own
 * commit id). The orchestrator requests the next stage with its own task credential over the Portal MCP endpoint,
 * as a real turn does, and the auditor returns the proof marker.
 * @param {{port: number, stateFile: string, effectsFile: string, logFile: string, steps: number, stepMs: number, buildStep: number, build: {from: string, to: string, manifest: object}}} config
 * @returns {string}
 */
export function stubClaudeSource(config) {
  return stubAgentSource(config, `// The release appears complete or not at all: it is built beside its place and renamed into it.
function buildRelease() {
  let partial = CONFIG.build.to + '.partial';
  cp.execFileSync('cp', ['-Rc', CONFIG.build.from, partial]);
  for (let gitFile of cp.execFileSync('find', [partial, '-name', '.git', '-maxdepth', '3']).toString().split('\\n').filter(Boolean)) fs.rmSync(gitFile, { recursive: true, force: true });
  fs.writeFileSync(path.join(partial, 'release.json'), JSON.stringify(CONFIG.build.manifest));
  fs.renameSync(partial, CONFIG.build.to);
  log({ event: 'built', releaseDir: CONFIG.build.to });
}
async function decideStage() {
  let url = 'http://127.0.0.1:' + CONFIG.port;
  let read = async route => (await fetch(url + route, { signal: AbortSignal.timeout(3000) })).json();
  let { runtime } = await read('/api/health');
  if (path.dirname(runtime.releaseDir) !== path.dirname(CONFIG.build.from)) throw new Error('Unexpected rehearsal release');
  // Orchestrator turns share a session. Only the task id identifies the current card.
  let taskId = path.basename(guard.controlFile, '.json');
  let runs = Object.values((await read('/api/state?path=workflowRuns')).value);
  let own = runs.find(run => run.taskIds?.includes(taskId));
  let cardId = own?.cardId;
  if (!cardId) throw new Error('No card for task ' + taskId);
  let { card } = await read('/api/workflow-board/card?cardId=' + encodeURIComponent(cardId));
  log({ event: 'turn', cardId, column: card.columnId, version: runtime.version, generation: runtime.generation });
  if (card.metadata?.commitDecisionPending || card.metadata?.commitDecision) return finish(PASS);
  let executed = runs.some(run => run.cardId === cardId && run.routing?.stage === 'execute' && run.status === 'completed');
  let next = executed ? 'audit' : 'execute';
  let answer = await hubCall('workflow_board', { action: 'request_stage', cardId, runId: own.id, stage: next, plan: 'Plan: do the synthetic work and verify its result.' });
  log({ event: 'stage_requested', cardId, requested: next, answer: answer.content?.[0]?.text?.slice(0, 300) });
  finish('Requested the ' + next + ' stage.\\nWORKFLOW_RESULT: completed');
}
if (stage === 'orchestrate') {
  setTimeout(() => decideStage().catch(error => {
    log({ event: 'error', message: error.message });
    process.exit(1);
  }), 200);
} else if (stage !== 'execute') {
  setTimeout(() => finish(PASS), 200);
} else {
  let step = readState()[sessionId] ?? 0;
  let next = () => {
    if (step >= CONFIG.steps) return finish(PASS);
    let answer = toolCall(step);
    if (answer && answer.continue === false) {
      saveStep(step);
      log({ event: 'suspended', step });
      return finish(answer.stopReason || 'suspended');
    }
    fs.appendFileSync(CONFIG.effectsFile, JSON.stringify({ at: Date.now(), sessionId, step }) + '\\n');
    if (step === CONFIG.buildStep && !fs.existsSync(CONFIG.build.to + '.partial') && !fs.existsSync(CONFIG.build.to)) buildRelease();
    step += 1;
    saveStep(step);
    setTimeout(next, CONFIG.stepMs);
  };
  setTimeout(next, CONFIG.stepMs);
}
`);
}

/**
 * A release folder: a clone-on-write copy of a Portal tree without its Git links, with its manifest. A build whose
 * package.json names another version than its manifest has no identity, so the copy gets the version of the manifest.
 * @param {string} from
 * @param {string} to
 * @param {{commit: string, version: string, stateSchema: number}} manifest
 */
export function buildRelease(from, to, manifest) {
  execFileSync('cp', ['-Rc', from, to]);
  for (let gitFile of execFileSync('find', [to, '-name', '.git', '-maxdepth', '3'], { encoding: 'utf8' }).split('\n').filter(Boolean)) {
    fs.rmSync(gitFile, {
      recursive: true,
      force: true,
    });
  }
  let packageFile = path.join(to, 'package.json');
  let packageJson = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
  packageJson.version = manifest.version;
  fs.writeFileSync(packageFile, `${JSON.stringify(packageJson, null, 2)}\n`);
  fs.writeFileSync(path.join(to, 'release.json'), JSON.stringify(manifest));
}

/**
 * A `ps` that fails while `marker` exists, as on a host where it hangs until its timeout.
 * @param {string} marker
 * @returns {string}
 */
export function unreliablePsSource(marker) {
  return `#!/bin/sh\n[ -e '${marker}' ] && exit 1\nexec /bin/ps "$@"\n`;
}

/**
 * The backend of a broken release: it never answers, ignores SIGTERM, and the process table is unreadable until then.
 * @param {{marker: string, pidFile: string}} files
 * @returns {string}
 */
export function hangingBackendSource({ marker, pidFile }) {
  return `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(marker)}, '');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.on('SIGTERM', () => fs.rmSync(${JSON.stringify(marker)}, { force: true }));
setInterval(() => {}, 1000);
`;
}

/**
 * The backends that run from a folder of releases.
 * @param {string} releases
 * @returns {number[]} their PIDs
 */
export function runningBackends(releases) {
  return execFileSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n')
    .filter(line => /^\/[^/]+\/(src\/node\/server\/backend|index)\.js( |$)/.test(line.split(releases)[1] ?? ''))
    .map(line => Number.parseInt(line, 10));
}

/**
 * A commit-shaped id for a staged build of the same tree (no Git object is written): the rehearsal's
 * candidates differ from the running build by this id only, unless the rehearsal breaks one on purpose.
 * @param {string} head
 * @param {string} label
 * @returns {string}
 */
export function syntheticCommit(head, label) {
  return crypto.createHash('sha1').update(`rehearsal-candidate:${label}:${head}`).digest('hex');
}

/**
 * Watches the synthetic tracker file and records every status and claim change of each row, with its time.
 * @param {string} file
 * @param {number} [intervalMs]
 */
export function watchRows(file, intervalMs = 25) {
  let last = new Map();
  let changes = [];
  let timer = setInterval(() => {
    let rows;
    try {
      rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return;
    }
    rows.forEach((row, index) => {
      let key = row.title ?? String(index);
      let seen = `${row.status ?? ''}|${row.claim ?? ''}|${row.session ?? ''}`;
      if (last.get(key) === seen) return;
      last.set(key, seen);
      changes.push({
        at: Date.now(),
        title: key,
        status: row.status ?? '',
        claim: row.claim ?? '',
        session: row.session ?? '',
      });
    });
  }, intervalMs);
  return {
    changes,
    stop: () => clearInterval(timer),
    /** @param {string} title */
    doneWrites: title => changes.filter((change, index) => change.title === title && /^done$/i.test(change.status)
      && !/^done$/i.test(changes.slice(0, index).filter(item => item.title === title).at(-1)?.status ?? '')).length,
    /** @param {string} title */
    firstClaimAt: title => changes.find(change => change.title === title && change.claim)?.at ?? null,
  };
}

/**
 * A request of the owner's own page: the server identifies the owner by the headers a browser adds.
 * @param {number} port
 * @param {string} method
 * @param {string} urlPath
 * @param {object} [body]
 * @param {number} [timeoutMs]
 * @returns {Promise<{status: number, body: any}>}
 */
export function request(port, method, urlPath, body, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    let payload = body ? JSON.stringify(body) : null;
    let req = http.request({
      host: '127.0.0.1',
      // A synchronous release copy can outlast the server's idle socket. Never replay a POST.
      agent: false,
      port,
      method,
      path: urlPath,
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Accept: 'application/json',
        Origin: `http://127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'same-origin',
        ...(payload ? {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        } : {}),
      },
    }, response => {
      let chunks = [];
      response.once('error', reject);
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        let text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
        resolve({
          status: response.statusCode ?? 0,
          body: parsed,
        });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * @param {() => any} check
 * @param {{timeoutMs: number, intervalMs?: number, what: string}} options
 * @returns {Promise<any>} the first truthy value of check
 */
export async function waitFor(check, { timeoutMs, intervalMs = 50, what }) {
  let deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

/**
 * @param {(method: string, url: string, body?: object) => Promise<{status: number, body: any}>} api
 * @param {string} cardId
 * @param {{commit: string, releaseDir: string}} candidate
 */
export async function setCandidate(api, cardId, candidate) {
  let card = (await api('GET', `/api/workflow-board/card?cardId=${encodeURIComponent(cardId)}`)).body?.card;
  let updated = await api('POST', '/api/workflow-board/cards/update', {
    cardId,
    expectedVersion: card.version,
    patch: { metadata: { ...card.metadata, runtimeCandidate: candidate } },
  });
  if (!updated.body?.ok) throw new Error(`Candidate not recorded: ${JSON.stringify(updated.body)}`);
}

/**
 * Owner-only activation: a card carrying a release and edits of that card start nothing, and an apply that is
 * not bound to the preview (another snapshot, an older card revision) is refused and records nothing.
 * @param {object} context
 * @param {(method: string, url: string, body?: object) => Promise<{status: number, body: any}>} context.api
 * @param {string} context.cardId
 * @param {() => number} context.activations how many activations are recorded
 */
export async function ownerBindingChecks({ api, cardId, activations }) {
  let before = activations();
  let card = (await api('GET', `/api/workflow-board/card?cardId=${encodeURIComponent(cardId)}`)).body?.card;
  let edited = (await api('POST', '/api/workflow-board/cards/update', { cardId, expectedVersion: card.version, patch: { title: `${card.title} (edited)` } })).body?.ok ?? false;
  await new Promise(resolve => setTimeout(resolve, 3000));
  let afterEdit = activations();
  let preview = (await api('POST', '/api/workflow-board/card/controls/preview', { cardId, action: 'activate_runtime', params: {} })).body;
  card = (await api('GET', `/api/workflow-board/card?cardId=${encodeURIComponent(cardId)}`)).body?.card;
  let attempt = async (params, expectedVersion) => (await api('POST', '/api/workflow-board/card/controls/apply', {
    cardId,
    action: 'activate_runtime',
    commandId: `rehearsal-refused-${Date.now()}`,
    expectedVersion,
    params,
  })).body;
  let otherSnapshot = await attempt({ candidateSha: preview.candidate.commit, snapshotId: `${preview.snapshotId}-other` }, card.version);
  let olderRevision = await attempt({ candidateSha: preview.candidate.commit, snapshotId: preview.snapshotId }, card.version - 1);
  return {
    activationsBefore: before,
    cardEdited: edited,
    afterCardEdit: afterEdit,
    otherSnapshot: { ok: otherSnapshot?.ok ?? null, status: otherSnapshot?.status ?? null, reason: otherSnapshot?.reason ?? null },
    olderRevision: { ok: olderRevision?.ok ?? null, status: olderRevision?.status ?? null, reason: olderRevision?.reason ?? null },
    afterRefusals: activations(),
  };
}
