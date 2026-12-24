// The managed restart part of the runtime continuity rehearsal (runtime-continuity-rehearsal.js), with a stand-in for
// the supervisor of the desktop app: it starts the backend as the app does (`index.js --web` in its own process group,
// the address on the first line), carries out the restart record in a 250 ms poll, and starts a backend that ended by
// itself again after a second, as the supervisor does. One row is paused, another one works while the backend restarts.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { waitFor } from './runtime-continuity-rehearsal-parts.js';

const POLL_MS = 250;
const STOP_GRACE_MS = 3000;
const ENDED_PHASES = new Set([
  'done',
  'cancelled',
  'failed',
]);

/**
 * @param {object} options
 * @param {string} options.releaseDir
 * @param {string} options.projectRoot
 * @param {number} options.port
 * @param {string} options.logFile
 * @param {() => any} options.readRecord the restart record
 * @param {() => Promise<{status: number}>} options.health
 */
export function createSupervisor({ releaseDir, projectRoot, port, logFile, readRecord, health }) {
  let child = null;
  let busy = false;
  let stopping = false;
  let timer = null;
  let seen = {
    starts: [],
    ended: [],
    carriedOut: [],
  };

  async function launch() {
    let log = fs.openSync(logFile, 'a');
    let started = spawn(process.execPath, [path.join(releaseDir, 'index.js'), '--web'], {
      cwd: projectRoot,
      detached: true,
      stdio: ['ignore', 'pipe', log],
      env: {
        ...process.env,
        PORTAL_BACKEND: '1',
        PORTAL_DESKTOP_RESTART: '1',
        PORTAL_LOCAL_GATEWAY: 'off',
        AGENT_PORTAL_PORT: String(port),
        SYMBIOTE_DESKTOP_PARENT_PID: String(process.pid),
      },
    });
    fs.closeSync(log);
    child = started;
    seen.starts.push({ at: Date.now(), pid: started.pid });
    await Promise.race([
      once(started.stdout, 'data'),
      once(started, 'exit').then(() => { throw new Error('The supervised backend ended before it was up.'); }),
    ]);
    await waitFor(() => health().then(answer => answer.status === 200, () => false), { timeoutMs: 60_000, intervalMs: 200, what: 'the supervised backend to answer' });
  }

  let signal = (pid, name) => {
    try {
      process.kill(-pid, name);
      return true;
    } catch {
      return false;
    }
  };

  async function end() {
    let { pid } = child;
    let deadline = Date.now() + STOP_GRACE_MS;
    signal(pid, 'SIGTERM');
    while (Date.now() < deadline && signal(pid, 0)) await new Promise(resolve => setTimeout(resolve, 50));
    signal(pid, 'SIGKILL');
  }

  async function poll() {
    if (busy || stopping) return;
    busy = true;
    try {
      let record = readRecord();
      if (child.exitCode !== null || child.signalCode !== null) {
        seen.ended.push({ at: Date.now(), pid: child.pid });
        await new Promise(resolve => setTimeout(resolve, 1000));
        await launch();
      } else if (!supervisor.deaf && record?.phase === 'stop_backend' && record.backend.pid === child.pid) {
        seen.carriedOut.push(record.id);
        await end();
        await launch();
      }
    } finally {
      busy = false;
    }
  }

  let supervisor = {
    /** Leaves the record unread, as an app that hangs. */
    deaf: false,
    seen,
    async start() {
      await launch();
      timer = setInterval(() => poll().catch(error => { seen.error = error.message; }), POLL_MS);
    },
    async stop() {
      stopping = true;
      clearInterval(timer);
      await waitFor(() => !busy, { timeoutMs: 70_000, what: 'the supervisor to be idle' });
      if (child) await end();
    },
  };
  return supervisor;
}

/**
 * One restart nobody carries out and one the supervisor does, both while the agent of `title` works.
 * @param {object} context
 * @param {(method: string, url: string, body?: object) => Promise<{status: number, body: any}>} context.api
 * @param {ReturnType<typeof createSupervisor>} context.supervisor
 * @param {ReturnType<typeof import('./runtime-continuity-rehearsal-paused.js').createPausedProbe>} context.probe
 * @param {(title: string) => any} context.rowOf
 * @param {() => any} context.readRecord
 * @param {(event: string, detail?: object) => number} context.mark
 * @param {string} context.title the row whose agent works
 */
export async function rehearseManagedRestart({ api, supervisor, probe, rowOf, readRecord, mark, title }) {
  let cardId = await waitFor(() => rowOf(title)?.session, { timeoutMs: 60_000, what: `${title} to be claimed` });
  let session = await waitFor(() => probe.executeSession(cardId, 2), { timeoutMs: 240_000, intervalMs: 100, what: `${title} to run its execute stage` });
  let effects = () => probe.effectsOf([session]).length;
  let ended = id => waitFor(() => {
    let record = readRecord();
    return record?.id === id && ENDED_PHASES.has(record.phase) ? record : null;
  }, { timeoutMs: 120_000, what: 'the managed restart to end' });
  let identity = async () => (await api('GET', '/api/runtime/continuity')).body.identity;

  supervisor.deaf = true;
  let first = await identity();
  let refused = await api('POST', '/api/restart');
  let cancelled = await ended(refused.body.restartId);
  let effectsAtCancel = effects();
  mark('restart_without_answer', { phase: cancelled.phase, drain: cancelled.drain, afterMs: cancelled.updatedAt - cancelled.requestedAt });
  await waitFor(() => effects() >= effectsAtCancel + 2, { timeoutMs: 90_000, what: `${title} to go on after the cancelled restart` });
  let afterCancel = await identity();

  supervisor.deaf = false;
  let startsBefore = supervisor.seen.starts.length;
  let answer = await api('POST', '/api/restart');
  let repeated = await api('POST', '/api/restart');
  let done = await ended(answer.body.restartId);
  let next = await identity();
  mark('managed_restart_ended', { phase: done.phase, drain: done.drain, restartMs: done.result?.restartMs, generation: done.result?.generation });
  return {
    session,
    cancelled,
    keptBackend: afterCancel.process.pid === first.process.pid && afterCancel.generation === first.generation,
    done,
    repeated: {
      status: repeated.status,
      reason: repeated.body?.reason ?? null,
    },
    starts: supervisor.seen.starts.length - startsBefore,
    generations: [first.generation, next.generation],
    supervisor: supervisor.seen,
  };
}

/**
 * Two restarts of a backend that starts its successor itself. An offline rollback started it as one certain generation,
 * and its release loses the manifest, so the successors have no commit identity.
 * @param {object} context
 * @param {(method: string, url: string, body?: object) => Promise<{status: number, body: any}>} context.api
 * @param {() => any} context.readRecord
 * @param {() => any} context.readOwner the generation file
 * @param {string} context.releaseDir
 * @param {() => number[]} context.running the PIDs of all backends
 */
export async function rehearseTerminalRestarts({ api, readRecord, readOwner, releaseDir, running }) {
  fs.rmSync(path.join(releaseDir, 'release.json'));
  let results = [];
  for (let pass = 1; pass <= 2; pass += 1) {
    let before = readOwner();
    let answer = await api('POST', '/api/restart');
    if (!answer.body?.restartId) throw new Error(`Restart ${pass} without a supervisor refused: ${JSON.stringify(answer.body)}`);
    let record = await waitFor(() => {
      let current = readRecord();
      return current?.id === answer.body.restartId && ENDED_PHASES.has(current.phase) ? current : null;
    }, { timeoutMs: 90_000, what: `restart ${pass} without a supervisor to end` });
    let after = readOwner();
    results.push({
      phase: record.phase,
      reason: record.reason,
      generations: after.generation - before.generation,
      commit: after.commit,
      running: running().length,
    });
  }
  return results;
}
