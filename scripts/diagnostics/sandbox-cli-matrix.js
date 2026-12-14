#!/usr/bin/env node
// Compatibility matrix of real external CLIs in the Sandbox mode (macOS Seatbelt), each evaluated separately
// against a local fake provider (fake-provider.js): synthetic keys, an isolated home per run, no login
// Keychain, no real credentials and no paid calls. Every case goes through `op run` admission: the host probe,
// the run's canary and, before the CLI starts, a dry Keychain proof under the same profile with the test-only
// native checker (Agent Pool tests/fixtures/sandbox-check.c). A CLI is never started outside that sandbox.
// Cases that would switch off a CLI's own safeguards, or that need their own sandbox (Chrome), are refused
// before launch. The script runs as an isolated run and prints one JSON report.
//
// Usage: node scripts/diagnostics/sandbox-cli-matrix.js --claude <binary> --codex <package folder> \
//   [--chrome <binary>] [--anthropic-port 49001] [--openai-port 49002]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { startIsolatedRun } from '../../packages/agent-pool-mcp/src/isolation/isolated-run.js';
import { HARNESS_CLEAR_VARIABLES, HARNESS_PROFILES, harnessIsolatedEnv } from '../../packages/agent-pool-mcp/src/runtime/harness-isolation.js';
import { startFakeProvider } from './fake-provider.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHECKER_SOURCE = path.join(REPO, 'packages', 'agent-pool-mcp', 'tests', 'fixtures', 'sandbox-check.c');
const FAKE_KEY = 'synthetic-fake-key-not-a-credential';
const KEYCHAIN_QUERIES = [
  ['mach', 'com.apple.SecurityServer'],
  ['mach', 'com.apple.securityd.xpc'],
  ['op', 'lsopen'],
];

let { values } = parseArgs({
  options: {
    claude: { type: 'string' },
    codex: { type: 'string' },
    chrome: { type: 'string' },
    'anthropic-port': { type: 'string', default: '49001' },
    'openai-port': { type: 'string', default: '49002' },
  },
});

let run = await startIsolatedRun({
  owner: 'sandbox-cli-matrix',
  profiles: [...HARNESS_PROFILES],
  prefix: 'sandbox-cli-matrix',
  clearEnv: [...HARNESS_CLEAR_VARIABLES],
  productEnv: harnessIsolatedEnv,
});

const { sandboxBackend } = await import('../../packages/agent-pool-mcp/src/isolation/sandbox/sandbox-backend.js');
const { OperationLedger } = await import('../../packages/agent-pool-mcp/src/operations/operation-ledger.js');
const { injectedSignals } = await import('../../packages/agent-pool-mcp/src/operations/host-signals.js');
const { runOperation } = await import('../../packages/agent-pool-mcp/src/operations/operation-runner.js');
const { resolveHostResourcesPolicy } = await import('../../packages/agent-pool-mcp/src/operations/profiles.js');

let checkerDir = path.join(run.root, 'checker');
fs.mkdirSync(checkerDir);
let checker = path.join(checkerDir, 'sandbox-check');
let compiled = spawnSync('/usr/bin/clang', ['-O0', '-o', checker, CHECKER_SOURCE], { encoding: 'utf8' });
if (compiled.status !== 0) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: `native checker did not compile: ${compiled.stderr}` })}\n`);
  process.exit(1);
}

let anthropicPort = Number(values['anthropic-port']);
let openaiPort = Number(values['openai-port']);
let anthropic = await startFakeProvider({ port: anthropicPort, key: FAKE_KEY });
let openai = await startFakeProvider({ port: openaiPort, key: FAKE_KEY });

let policy = null;
let operations = new OperationLedger({
  readSignals: () => injectedSignals({ cpuCount: 8, load1m: 0, totalMb: 16384, availableMb: 12000, pressureLevel: 1, swapTotalMb: 0, swapUsedMb: 0, gpuUtilizationPct: 0, diskFreeMb: 100_000 }),
  readPolicy: () => policy,
});

// The real backend, plus a dry Keychain proof under the run's own profile before the CLI may start.
let real = sandboxBackend();
let current = null;
let backend = {
  ...real,
  prepareRun: (spec) => {
    let prepared = real.prepareRun(spec);
    current = {
      root: spec.root,
      proof: null,
    };
    if (!prepared.ok) return prepared;
    let wrapper = prepared.argv.slice(0, 3);
    let proof = KEYCHAIN_QUERIES.map((query) => {
      let check = spawnSync(wrapper[0], [...wrapper.slice(1), checker, ...query], { env: prepared.env, cwd: prepared.cwd, encoding: 'utf8' });
      return check.stdout.trim();
    });
    current.proof = proof;
    if (!proof.every(line => line.endsWith('denied=1'))) {
      return {
        ok: false,
        reason: 'keychain-proof-failed',
        detail: `The dry Keychain proof did not pass: ${proof.join('; ')}`,
        summary: prepared.summary,
      };
    }
    return prepared;
  },
};

let cliEnv = {
  ...process.env,
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${anthropicPort}`,
  ANTHROPIC_API_KEY: FAKE_KEY,
  FAKE_PROVIDER_KEY: FAKE_KEY,
  DISABLE_AUTOUPDATER: '1',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  NO_COLOR: '1',
};

/**
 * @param {object} spec
 * @param {string} spec.name
 * @param {string[]} spec.command
 * @param {string} spec.profile the case's Sandbox profile
 * @param {string} [spec.prelude] shell lines before the CLI (its private folders inside the run)
 * @param {number[]} [spec.ports]
 * @param {string[]} [spec.passEnv]
 * @param {{requests: object[]}|null} [spec.provider]
 */
async function evaluate({ name, profile, command, prelude = '', ports = [], passEnv = [], provider = null }) {
  let before = provider?.requests.length ?? 0;
  let output = null;
  let started = performance.now();
  let result = await runOperation({
    argv: ['/bin/sh', '-c', `${prelude}exec "$0" "$@" > "$HOME/cli-stdout.txt" 2> "$HOME/cli-stderr.txt"`, ...command],
    env: cliEnv,
    profile,
    label: name,
    taskId: 'T-sandbox-cli-matrix',
    ports,
    isolation: {
      externalCli: true,
      passEnv,
    },
    stdio: 'ignore',
    timeoutMs: 120_000,
    operations,
    sandboxBackend: backend,
    onEvent: (event) => {
      if (event.type !== 'finished' || !current?.root) return;
      let read = file => fs.readFileSync(path.join(current.root, 'home', file), 'utf8');
      let stderr = read('cli-stderr.txt');
      output = {
        stdout: read('cli-stdout.txt').slice(0, 600),
        stderr: stderr.length > 900 ? `${stderr.slice(0, 450)} [...] ${stderr.slice(-450)}` : stderr,
      };
    },
  });
  let requests = provider ? provider.requests.slice(before) : [];
  return {
    name,
    profile,
    exitReason: result.exitReason,
    exitCode: result.exitCode,
    required: result.isolation?.required ?? null,
    effective: result.isolation?.effective ?? null,
    blocked: result.isolation?.blocked ?? null,
    refusal: result.isolation?.sandbox?.reason ?? null,
    detail: result.isolation?.detail ?? null,
    canary: result.isolation?.sandbox?.canary ? {
      ok: result.isolation.sandbox.canary.ok,
      ms: result.isolation.sandbox.canary.ms,
      passed: result.isolation.sandbox.canary.checks.filter(check => check.ok).length,
      total: result.isolation.sandbox.canary.checks.length,
    } : null,
    keychainProof: result.isolation?.blocked ? null : current?.proof ?? null,
    admissionMs: result.isolation?.sandbox?.admissionMs ?? null,
    execMs: result.execMs,
    totalMs: Math.round(performance.now() - started),
    output,
    providerRequests: requests.length,
    providerPaths: [...new Set(requests.map(request => request.path))],
    onlyFakeKey: requests.every(request => request.fakeKey),
  };
}

let cases = [];
if (values.claude) {
  let claude = fs.realpathSync(values.claude);
  let claudeSandbox = { readPaths: [claude] };
  // Claude Code keeps its per-user temp folder in /tmp unless CLAUDE_CODE_TMPDIR names a private one.
  let prelude = 'mkdir -m 700 -p "$TMPDIR/claude" && export CLAUDE_CODE_TMPDIR="$TMPDIR/claude" && ';
  let claudeEnv = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'DISABLE_AUTOUPDATER', 'DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'NO_COLOR'];
  cases.push(
    { name: 'claude --version (offline)', command: [claude, '--version'], prelude, sandbox: claudeSandbox, passEnv: ['DISABLE_AUTOUPDATER', 'NO_COLOR'] },
    { name: 'claude -p against the fake provider', command: [claude, '-p', 'Reply with one word.', '--output-format', 'json'], prelude, sandbox: { ...claudeSandbox, network: 'local', secrets: 'explicit' }, ports: [anthropicPort], passEnv: claudeEnv, provider: anthropic },
    { name: 'claude -p with --dangerously-skip-permissions', command: [claude, '-p', 'Reply with one word.', '--dangerously-skip-permissions'], sandbox: { ...claudeSandbox, network: 'local', secrets: 'explicit' }, ports: [anthropicPort], passEnv: claudeEnv, provider: anthropic },
  );
}
if (values.codex) {
  let codexPackage = fs.realpathSync(values.codex);
  let codex = [process.execPath, path.join(codexPackage, 'bin', 'codex.js')];
  let codexSandbox = { readPaths: [codexPackage] };
  let provider = [
    '-c', 'model_provider="fake"',
    '-c', `model_providers.fake={ name = "fake", base_url = "http://127.0.0.1:${openaiPort}/v1", env_key = "FAKE_PROVIDER_KEY", wire_api = "responses" }`,
    '-c', 'check_for_update_on_startup=false',
    '-m', 'synthetic-model',
  ];
  cases.push(
    { name: 'codex --version (offline)', command: [...codex, '--version'], sandbox: codexSandbox, passEnv: ['NO_COLOR'] },
    { name: 'codex exec against the fake provider', command: [...codex, 'exec', '--skip-git-repo-check', ...provider, 'Reply with one word.'], sandbox: { ...codexSandbox, network: 'local', secrets: 'explicit' }, ports: [openaiPort], passEnv: ['FAKE_PROVIDER_KEY', 'NO_COLOR'], provider: openai },
    { name: 'codex exec with --dangerously-bypass-approvals-and-sandbox', command: [...codex, 'exec', '--dangerously-bypass-approvals-and-sandbox', ...provider, 'Reply with one word.'], sandbox: { ...codexSandbox, network: 'local', secrets: 'explicit' }, ports: [openaiPort], passEnv: ['FAKE_PROVIDER_KEY'], provider: openai },
  );
}
if (values.chrome) {
  cases.push(
    { name: 'Chrome headless with its own sandbox', command: [values.chrome, '--headless', '--dump-dom', 'data:text/html,synthetic'] },
    { name: 'Chrome headless with --no-sandbox', command: [values.chrome, '--headless', '--no-sandbox', '--dump-dom', 'data:text/html,synthetic'] },
  );
}

// One Sandbox profile per case (the ledger caches the policy briefly, so profiles never change mid-run).
let profiles = {};
for (let [index, item] of cases.entries()) {
  item.profile = `cli-case-${index + 1}`;
  profiles[item.profile] = {
    cpu: 2,
    ramMb: 2048,
    isolation: 'sandbox',
    test: true,
    sandbox: {
      ...item.sandbox,
      readPaths: [...(item.sandbox?.readPaths ?? []), checkerDir],
    },
  };
}
policy = resolveHostResourcesPolicy({
  rampMs: 0,
  heartbeatMs: 500,
  profiles,
});
let results = [];
for (let item of cases) results.push(await evaluate(item));
anthropic.server.close();
openai.server.close();
process.stdout.write(`${JSON.stringify({
  ok: true,
  harnessPid: process.pid,
  isolatedRoot: run.root,
  ports: [anthropicPort, openaiPort],
  results,
}, null, 2)}\n`);
