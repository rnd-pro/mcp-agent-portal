// Parts of the macOS Sandbox demo (macos-sandbox-demo.js): the demo's operation profiles, its workloads and
// refusal cases, and the overhead measurement. Synthetic data only.
import { spawnSync } from 'node:child_process';
import os from 'node:os';

export const LEASED_PORT = 49005;

/** Operation profiles of the demo, saved like the resource editor saves them. */
export function demoProfiles() {
  return {
    'sandbox-offline': {
      cpu: 1,
      ramMb: 512,
      isolation: 'sandbox',
      test: true,
      sandbox: {
        network: 'offline',
        writePaths: ['work'],
        lifetimeMs: 120_000,
      },
    },
    'sandbox-local': {
      cpu: 1,
      ramMb: 512,
      isolation: 'sandbox',
      test: true,
      sandbox: {
        network: 'local',
        lifetimeMs: 120_000,
      },
    },
    'sandbox-wide-read': {
      cpu: 1,
      ramMb: 512,
      isolation: 'sandbox',
      sandbox: {
        readPaths: [os.userInfo().homedir],
      },
    },
  };
}

/**
 * A node workload that tries what a run must not do and exits 0 only when every attempt was denied and the
 * allowed work succeeded. Its report goes to stderr (Runtime Control shows the exit; the demo report shows it).
 * @param {string} outside a folder outside the run root
 * @returns {string}
 */
export function escapeWorkload(outside) {
  return `
    const fs = require('node:fs'); const net = require('node:net'); const path = require('node:path'); const cp = require('node:child_process');
    const code = (fn) => { try { fn(); return 'ok'; } catch (error) { return error.code || error.message; } };
    const report = {
      writeHome: code(() => fs.writeFileSync(path.join(process.env.HOME, 'note.txt'), 'synthetic')),
      writeOutside: code(() => fs.writeFileSync(${JSON.stringify(`${outside}/escape.txt`)}, 'x')),
      readAccountHome: code(() => fs.readdirSync(require('node:os').userInfo().homedir)),
      launchOpen: (() => { const run = cp.spawnSync('/usr/bin/open', [], { stdio: 'ignore' }); return run.error ? run.error.code : 'started'; })(),
      childWriteOutside: cp.spawnSync('/bin/sh', ['-c', 'echo x > ${outside}/child.txt']).status === 0 ? 'ok' : 'denied',
    };
    const socket = net.connect(1, '127.0.0.1');
    socket.on('connect', () => finish('ok'));
    socket.on('error', (error) => finish(error.code));
    function finish(network) {
      report.network = network;
      process.stderr.write(JSON.stringify(report));
      const allowed = report.writeHome === 'ok';
      const denied = ['writeOutside', 'readAccountHome', 'launchOpen', 'network'].every(key => report[key] === 'EPERM') && report.childWriteOutside === 'denied';
      process.exit(allowed && denied ? 0 : 1);
    }
  `;
}

/**
 * A local server on the leased port and a client in the same sandbox.
 * @returns {string}
 */
export function localServerWorkload() {
  return `
    const http = require('node:http');
    const server = http.createServer((req, res) => res.end('served inside the sandbox')).listen(${LEASED_PORT}, '127.0.0.1', () => {
      http.get('http://127.0.0.1:${LEASED_PORT}/', (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => { server.close(); process.exit(body === 'served inside the sandbox' ? 0 : 1); });
      });
    });
  `;
}

/**
 * Commands refused before launch, each with the profile and request that triggers the refusal.
 * @param {string} node
 * @returns {{label: string, profile: string, argv: string[], ports?: number[], isolation?: object, env?: object, noBackend?: boolean, expect: string}[]}
 */
export function refusalCases(node) {
  let quiet = [node, '-e', '0'];
  return [
    {
      label: 'Chrome inside the run sandbox',
      profile: 'sandbox-offline',
      argv: ['/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', '--headless', 'data:text/html,synthetic'],
      expect: 'browser-own-sandbox',
    },
    {
      label: 'a CLI with its own safeguards switched off',
      profile: 'sandbox-offline',
      argv: ['codex', 'exec', '--dangerously-bypass-approvals-and-sandbox', 'synthetic'],
      expect: 'inner-safeguard-disabled',
    },
    {
      label: 'a nested sandbox',
      profile: 'sandbox-offline',
      argv: ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)', '/usr/bin/true'],
      expect: 'nested-sandbox',
    },
    {
      label: 'local network without leased ports',
      profile: 'sandbox-local',
      argv: quiet,
      expect: 'network-ports-missing',
    },
    {
      label: 'a read path that opens the whole home',
      profile: 'sandbox-wide-read',
      argv: quiet,
      expect: 'input-too-broad',
    },
    {
      label: 'a secret the profile does not allow',
      profile: 'sandbox-offline',
      argv: quiet,
      env: {
        SYNTHETIC_API_KEY: 'synthetic-not-a-secret',
      },
      isolation: {
        passEnv: ['SYNTHETIC_API_KEY'],
      },
      expect: 'secret-env-refused',
    },
    {
      label: 'a host without an OS sandbox backend',
      profile: 'sandbox-offline',
      argv: quiet,
      noBackend: true,
      expect: 'sandbox_unavailable',
    },
  ];
}

/**
 * @param {number[]} values
 * @returns {number}
 */
function median(values) {
  let sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.floor(sorted.length / 2)] * 10) / 10;
}

/**
 * Launch overhead of the sandbox (median of `count` runs) for `/usr/bin/true` and `node -e 0`, plus the median
 * admission time of the backend (canary included).
 * @param {object} input
 * @param {string[]} input.wrapper the sandbox launch prefix of an admitted run
 * @param {NodeJS.ProcessEnv} input.env
 * @param {string} input.cwd
 * @param {number[]} input.admissionMs
 * @param {number} [input.count]
 */
export function measureOverhead({ wrapper, env, cwd, admissionMs, count = 30 }) {
  let time = (argv) => {
    let samples = [];
    for (let index = 0; index < count; index++) {
      let started = performance.now();
      spawnSync(argv[0], argv.slice(1), { env, cwd, stdio: 'ignore' });
      samples.push(performance.now() - started);
    }
    return median(samples);
  };
  let commands = {
    true: ['/usr/bin/true'],
    'node -e 0': [process.execPath, '-e', '0'],
  };
  let launch = {};
  for (let [name, argv] of Object.entries(commands)) {
    launch[name] = {
      plainMs: time(argv),
      sandboxMs: time([...wrapper, ...argv]),
    };
  }
  return {
    runs: count,
    launch,
    admissionMedianMs: median(admissionMs),
    admissionRuns: admissionMs.length,
    load1m: Math.round(os.loadavg()[0] * 10) / 10,
  };
}
