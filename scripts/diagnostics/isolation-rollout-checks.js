// Review checks of the shared isolation guard's rollout (used by config-isolation-review.js): isolation modes
// with the refusal before launch, login Keychain denial for a direct test run and its children, and damaged
// state files refused without being written over. Synthetic fixtures only: the Keychain tool is never started;
// a stand-in named `security` in the work folder records whether anything ran it.
import fs from 'node:fs';
import path from 'node:path';

import { unavailableBackend } from '../../packages/agent-pool-mcp/src/isolation/sandbox/sandbox-backend.js';
import { injectedSignals } from '../../packages/agent-pool-mcp/src/operations/host-signals.js';
import { OperationLedger } from '../../packages/agent-pool-mcp/src/operations/operation-ledger.js';
import { readHistory } from '../../packages/agent-pool-mcp/src/operations/operation-records.js';
import { runOperation } from '../../packages/agent-pool-mcp/src/operations/operation-runner.js';
import { resolveHostResourcesPolicy } from '../../packages/agent-pool-mcp/src/operations/profiles.js';
import { SlotLedger } from '../../packages/agent-pool-mcp/src/runner/slot-ledger.js';

const SIGNALS = injectedSignals({
  cpuCount: 8,
  load1m: 0,
  totalMb: 16384,
  availableMb: 12000,
  pressureLevel: 1,
  swapTotalMb: 4096,
  swapUsedMb: 0,
  gpuUtilizationPct: 0,
  diskFreeMb: 100_000,
});

/**
 * @param {string} work
 * @param {(relative: string) => string} url module URL inside the repository
 * @param {string} repo
 */
export function isolationRolloutChecks(work, url, repo) {
  let standIn = path.join(work, 'stand-in', 'security');
  let standInRan = path.join(work, 'stand-in-ran');
  fs.mkdirSync(path.dirname(standIn), { recursive: true });
  fs.writeFileSync(standIn, `#!/bin/sh\necho ran >> ${JSON.stringify(standInRan)}\n`, { mode: 0o700 });

  async function isolationModes() {
    let ledgerDir = path.join(work, 'modes-ledger');
    let policy = resolveHostResourcesPolicy({
      rampMs: 0,
      heartbeatMs: 500,
    });
    let operations = new OperationLedger({
      ledger: new SlotLedger({ dir: ledgerDir }),
      readSignals: () => SIGNALS,
      readPolicy: () => policy,
    });
    let marker = path.join(work, 'modes-marker.json');
    let command = [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ home: process.env.HOME, root: process.env.TEST_ISOLATION_ROOT }))`];
    let plainHome = path.join(work, 'plain-home');
    fs.mkdirSync(plainHome);
    let base = {
      argv: command,
      stdio: /** @type {'ignore'} */ ('ignore'),
      operations,
    };
    // A host without an OS sandbox backend: Sandbox runs are refused, never downgraded (the backend itself is
    // reviewed by macos-sandbox-demo.js).
    let noBackend = unavailableBackend('platform-unsupported', 'No OS sandbox backend on this host.');
    let sandbox = await runOperation({ ...base, profile: 'cli-e2e', label: 'real CLI end-to-end', sandboxBackend: noBackend });
    let sandboxStarted = fs.existsSync(marker);
    let risky = await runOperation({ ...base, profile: 'build', isolation: { risky: true }, sandboxBackend: noBackend });
    let riskyStarted = fs.existsSync(marker);
    let test = await runOperation({ ...base, profile: 'light-test', env: { PATH: process.env.PATH, HOME: plainHome } });
    let seen = JSON.parse(fs.readFileSync(marker, 'utf8'));
    let refused = readHistory(ledgerDir).filter(entry => entry.exitReason === 'refused_isolation');
    return {
      sandbox: sandbox.isolation,
      sandboxStarted,
      risky: risky.isolation,
      riskyStarted,
      test: test.isolation,
      testRootRemoved: !fs.existsSync(seen.root),
      testHomeInsideRoot: seen.home === path.join(seen.root, 'home'),
      refusedInHistory: refused.length,
      ok: sandbox.isolation.blocked === 'sandbox_unavailable' && !sandboxStarted
        && risky.isolation.blocked === 'sandbox_unavailable' && !riskyStarted
        && test.isolation.effective === 'isolated' && seen.home === path.join(seen.root, 'home') && !fs.existsSync(seen.root)
        && refused.length === 2,
    };
  }

  /**
   * A test file run directly (no suite preload) that tries the Portal secret store, a `security` launch and a
   * shell child that looks the tool up on PATH.
   * @param {(args: string[], env: NodeJS.ProcessEnv) => Promise<{stdout: string, stderr: string, code: number|null}>} runNode
   * @param {(home: string) => NodeJS.ProcessEnv} sentinelEnv
   * @param {string} home
   */
  async function keychainDenial(runNode, sentinelEnv, home) {
    let dir = path.join(work, 'keychain-direct');
    fs.mkdirSync(dir);
    let testFile = path.join(dir, 'keychain-direct.test.js');
    // A shell script is invisible to the in-process guard; the shim first on PATH answers it.
    fs.writeFileSync(path.join(dir, 'child.sh'), '#!/bin/sh\nsecurity find-generic-password -s probe\necho "status $?"\n', { mode: 0o700 });
    fs.writeFileSync(testFile, `
      import { spawnSync } from 'node:child_process';
      import { createSecretStore } from ${JSON.stringify(url('src/node/ops/secret-store.js'))};
      let outcome = {};
      try { createSecretStore({ dir: ${JSON.stringify(dir)}, platform: 'darwin', env: {} }); outcome.store = 'created'; }
      catch (error) { outcome.store = error.code; }
      try { spawnSync(${JSON.stringify(standIn)}, ['add-generic-password', '-s', 'probe']); outcome.spawn = 'spawned'; }
      catch (error) { outcome.spawn = error.code; }
      let shell = spawnSync(${JSON.stringify(path.join(work, 'keychain-direct', 'child.sh'))}, { encoding: 'utf8' });
      outcome.shellChild = shell.stdout.trim();
      console.log('OUTCOME ' + JSON.stringify(outcome));
    `);
    let results = [];
    for (let [mode, args] of [['node --test <file>', ['--test', testFile]], ['node <file>', [testFile]]]) {
      let env = {
        ...sentinelEnv(home),
        PATH: `${path.dirname(standIn)}:${process.env.PATH}`,
      };
      let { stdout } = await runNode(args, env);
      let outcome = JSON.parse(stdout.match(/OUTCOME (\{.*\})/)?.[1] ?? '{}');
      results.push({
        mode,
        ...outcome,
      });
    }
    let standInRanAtAll = fs.existsSync(standInRan);
    return {
      note: 'the stand-in is on the PATH the run was given; the guard puts its refusing shim in front of it',
      results,
      standInRan: standInRanAtAll,
      ok: !standInRanAtAll && results.every(result => result.store === 'login-keychain' && result.spawn === 'login-keychain' && result.shellChild === 'status 126'),
    };
  }

  async function corruptState() {
    let damaged = '{"slots": {"a": 1}';
    let ledgerDir = path.join(work, 'corrupt-ledger');
    fs.mkdirSync(ledgerDir);
    let ledgerFile = path.join(ledgerDir, 'slots.json');
    fs.writeFileSync(ledgerFile, damaged);
    let ledgerError = null;
    try {
      await new SlotLedger({ dir: ledgerDir }).transaction(() => {});
    } catch (error) {
      ledgerError = error.code;
    }
    let snapshot = path.join(work, 'agent-portal-state.json');
    fs.writeFileSync(snapshot, damaged);
    let { StateGraph } = await import(url('src/node/state-graph.js'));
    let snapshotError = null;
    try {
      new StateGraph({
        snapshotPath: snapshot,
        walPath: path.join(work, 'agent-portal.wal'),
        chatsDir: path.join(work, 'chats'),
        oldConfigPath: path.join(work, 'none.json'),
      }).load();
    } catch (error) {
      snapshotError = error.code;
    }
    let unchanged = fs.readFileSync(ledgerFile, 'utf8') === damaged && fs.readFileSync(snapshot, 'utf8') === damaged;
    return {
      ledgerError,
      snapshotError,
      unchanged,
      repo: path.basename(repo),
      ok: ledgerError === 'corrupt-state' && snapshotError === 'corrupt-state' && unchanged,
    };
  }

  return {
    isolationModes,
    keychainDenial,
    corruptState,
  };
}

