// Operations of the isolation rollout preview (isolation-rollout-preview.js), all harmless sleepers under the
// host queue of the preview's isolated ledger: a finished test, Sandbox and risky runs that this host's OS
// sandbox probe admits (short, under the sandbox) or refuses before launch, running Standard and Isolated
// leases, a waiter behind an exclusive key, a retryable operation with a stable key and its suppressed
// duplicate, a retry without a key, and a holder that crashes while its tree still runs.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const OPERATION_CLI = fileURLToPath(new URL('../../packages/agent-pool-mcp/src/operations/cli.js', import.meta.url));
const SHORT_MS = 200;
const LONG_MS = 30 * 60_000;
const ORPHAN_MS = 90_000;

/** Metrics the preview's own admission sees: an idle host, so the queue shows exclusivity and isolation. */
export const IDLE_HOST = {
  cpuCount: 14,
  load1m: 0,
  totalMb: 24576,
  availableMb: 20000,
  pressureLevel: 1,
  swapTotalMb: 4096,
  swapUsedMb: 0,
  gpuUtilizationPct: 0,
  diskFreeMb: 100_000,
};

/**
 * Metrics Runtime Control shows: a smaller host with little load, so the leases reserve more CPU than its
 * admission budget while most of the CPU is idle (a budget deficit, not a busy host).
 */
export const DISPLAY_HOST = {
  cpuCount: 8,
  load1m: 1.5,
  totalMb: 16384,
  availableMb: 9000,
  pressureLevel: 1,
  swapTotalMb: 4096,
  swapUsedMb: 512,
  gpuUtilizationPct: 0,
  diskFreeMb: 100_000,
};

let sleeper = ms => [
  process.execPath,
  '-e',
  `setTimeout(() => {}, ${ms})`,
];

/**
 * @param {object} options
 * @param {typeof import('../../packages/agent-pool-mcp/src/operations/operation-runner.js').runOperation} options.runOperation
 * @param {object} options.operations the preview's OperationLedger
 * @param {string} options.home the isolated home
 * @param {(line: string) => void} options.say
 * @returns {Promise<{groups: Map<string, number>, crashedHolder: number|null}>} process groups started (by lease) and the crashed holder's PID
 */
export async function seedOperations({ runOperation, operations, home, say }) {
  let groups = new Map();
  let operation = options => runOperation({
    stdio: 'ignore',
    operations,
    onEvent: (event) => {
      if (event.type === 'started') groups.set(event.leaseId, event.pid);
      if (event.type === 'finished') groups.delete(event.leaseId);
      if (event.type === 'duplicate') say(`duplicate suppressed: ${options.label} waits for lease ${event.leaseId}`);
    },
    ...options,
  });

  await operation({
    argv: sleeper(SHORT_MS),
    profile: 'light-test',
    label: 'unit tests (fixture)',
    taskId: 'T-preview-done',
  });
  await operation({
    argv: sleeper(SHORT_MS),
    profile: 'cli-e2e',
    label: 'real CLI end-to-end (fixture)',
    taskId: 'T-preview-sandbox',
  });
  await operation({
    argv: sleeper(SHORT_MS),
    profile: 'heavy-test',
    isolation: {
      risky: true,
    },
    label: 'migration dry run marked risky (fixture)',
    taskId: 'T-preview-risky',
  });
  // An ordinary operation outside the test harness: no isolation markers in its environment.
  operation({
    argv: sleeper(LONG_MS),
    profile: 'browser',
    label: 'shared browser capture (fixture)',
    taskId: 'T-preview-browser',
    env: {
      PATH: process.env.PATH,
      HOME: home,
    },
  });
  operation({
    argv: sleeper(LONG_MS),
    profile: 'light-test',
    label: 'integration tests (fixture)',
    taskId: 'T-preview-tests',
  });
  let report = {
    argv: sleeper(LONG_MS),
    profile: 'build',
    label: 'nightly report build, retryable (fixture)',
    taskId: 'T-preview-report',
    key: 'preview:nightly-report:2026-12-14',
    retryable: true,
  };
  operation(report);
  await new Promise(resolve => setTimeout(resolve, 1500));
  // A retry of the same report: same stable key, so it waits for the first run instead of running twice.
  operation({
    ...report,
    label: 'nightly report build, retry (fixture)',
  });
  await operation({
    ...report,
    key: null,
    label: 'retry without a key (fixture)',
  }).catch(error => say(`refused: ${error.message}`));
  operation({
    argv: sleeper(LONG_MS),
    profile: 'browser',
    label: 'second browser capture waits (fixture)',
    taskId: 'T-preview-waits',
  });
  return {
    groups,
    crashedHolder: await crashHolder(say),
  };
}

/**
 * An `agent-pool op run` holder that is killed while its command still runs: the lease becomes orphaned
 * (holder lost, tree alive), then ends with its terminal time and reason once the command exits.
 * @param {(line: string) => void} say
 * @returns {Promise<number|null>}
 */
async function crashHolder(say) {
  let holder = spawn(process.execPath, [
    OPERATION_CLI,
    'op',
    'run',
    '--profile',
    'render',
    '--label',
    'render whose holder crashes (fixture)',
    '--task',
    'T-preview-crash',
    '--',
    ...sleeper(ORPHAN_MS),
  ], {
    stdio: [
      'ignore',
      'pipe',
      'pipe',
    ],
    env: {
      ...process.env,
      AGENT_POOL_INJECTED_SIGNALS: JSON.stringify(IDLE_HOST),
    },
  });
  let started = await new Promise((resolve) => {
    let output = '';
    let timer = setTimeout(() => resolve(false), 15_000);
    let onData = (chunk) => {
      output += chunk;
      if (/started|running|granted/i.test(output)) {
        clearTimeout(timer);
        resolve(true);
      }
    };
    holder.stdout.on('data', onData);
    holder.stderr.on('data', onData);
  });
  if (!started) {
    say('the crashing holder did not start; skipped');
    holder.kill('SIGTERM');
    return null;
  }
  await new Promise(resolve => setTimeout(resolve, 1000));
  holder.kill('SIGKILL');
  say(`holder ${holder.pid} killed; its command runs on for ${ORPHAN_MS / 1000} s as an orphaned lease`);
  return holder.pid;
}
