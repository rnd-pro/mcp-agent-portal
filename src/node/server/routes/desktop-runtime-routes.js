import { randomUUID } from 'node:crypto';

import { portalStateDir } from '../../ops/portal-paths.js';
import { discoverDevelopment, stageDesktopCandidate } from '../../runtime-continuity/desktop-candidate.js';
import { readHandover } from '../../runtime-continuity/desktop-recovery.js';
import { createDesktopUpdateMonitor } from '../../runtime-continuity/desktop-update-monitor.js';
import { runtimeContinuity, runtimeIdentity } from '../../runtime-continuity/runtime-continuity.js';
import { localPageWriteRefusal } from '../network-auth.js';
import { CAP, derivePrincipal, evaluateIntent } from '../principal.js';
import { json, parseBody } from './http.js';

/**
 * @param {import('../../runtime-continuity/desktop-candidate.js').DevelopmentOffer} candidate
 * @returns {{digest: string, commit: string, version: string, notes: string}}
 */
function publicCandidate({ digest, commit, version, notes }) {
  return { digest, commit, version, notes };
}

/** @returns {Record<string, (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>>} */
export function createDesktopRuntimeRoutes() {
  let preview = null;
  let command = null;
  let planning = 0;
  let starting = false;
  let started = false;

  function route(action) {
    return async (req, res) => {
      let refusal = localPageWriteRefusal(req);
      let principal = derivePrincipal({ channel: 'loopback' });
      let permission = evaluateIntent({ type: 'runtime.activate' }, principal);
      if (refusal || !permission.ok || !principal.capabilities.includes(CAP.RUNTIME_ACTIVATE)) {
        json(res, { error: refusal || permission.reason || 'Owner permission required.' }, 403);
        return;
      }
      try {
        let body = await parseBody(req, 8192);
        if (!body || typeof body !== 'object') throw new Error('A JSON object is required.');
        let activation = runtimeContinuity()?.activation;
        if (action === 'discover' || action === 'stage-development') {
          if (starting || started) throw new Error('A desktop handover is already in progress.');
          let staging = action === 'stage-development';
          if (staging && (typeof body.version !== 'string' || !body.version ||
            typeof body.digest !== 'string' || !/^[a-f0-9]{64}$/.test(body.digest) ||
            typeof body.commit !== 'string' || !/^[a-f0-9]{40}$/.test(body.commit))) {
            throw new Error('A Development selection is required.');
          }
          preview = null;
          planning++;
          try {
            let monitor = !staging ? runtimeContinuity()?.desktopUpdates : null;
            let candidate = monitor
              ? await monitor.check({ force: true })
              : await discoverDevelopment(portalStateDir(), staging ? body : undefined);
            json(res, { candidate: candidate ? publicCandidate(candidate) : null });
          } catch {
            // Never return signed redirect URLs, local paths or untrusted metadata.
            json(res, { error: staging ? 'Development staging failed. Check for updates again.'
              : 'Development search incomplete. Check search limits, GitHub access and desktop trust settings.' }, 409);
          }
          return;
        }
        if (action === 'stage') {
          if (starting || started) throw new Error('A desktop handover is already in progress.');
          preview = null;
          planning++;
          let candidate = await stageDesktopCandidate({ stateDir: portalStateDir(), source: body.source });
          json(res, { candidate: publicCandidate(candidate) });
          return;
        }
        if (!activation?.desktopPlan || !activation?.desktopStart) {
          throw new Error('Desktop activation is unavailable in this runtime.');
        }
        if (action === 'defer') {
          if (typeof body.previewId !== 'string' || command?.previewId === body.previewId) {
            throw new Error('The preview is stale or already used.');
          }
          if (preview?.id === body.previewId) {
            preview = null;
            planning++;
          }
          json(res, { ok: true });
          return;
        }
        if (action === 'status') {
          if (command && command.id === body.commandId && command.previewId === body.previewId) {
            try {
              json(res, await command.result);
            } catch (error) {
              json(res, { ok: true, state: 'failed', reason: error.message });
            }
            return;
          }
          if (preview && preview.id === body.previewId) {
            preview = null;
            planning++;
            json(res, { ok: true, state: 'not_started' });
            return;
          }
          json(res, { ok: true, state: 'unknown' });
          return;
        }
        if (action === 'plan') {
          if (starting || started) throw new Error('A desktop handover is already in progress.');
          let request = ++planning;
          preview = null;
          let generation = runtimeIdentity().generation;
          let plan = await activation.desktopPlan({ digest: body.digest });
          if (request !== planning || starting || started || generation === null
            || generation !== runtimeIdentity().generation || plan.generation !== generation
            || plan.digest !== body.digest || plan.candidate?.digest !== plan.digest
            || plan.candidate.commit !== plan.commit || plan.candidate.version !== plan.version) {
            throw new Error('The desktop preview is stale.');
          }
          preview = {
            id: randomUUID(),
            digest: plan.digest,
            commit: plan.commit,
            version: plan.version,
            generation,
            snapshotId: plan.snapshotId ?? null,
          };
          json(res, {
            previewId: preview.id,
            candidate: publicCandidate(plan.candidate),
            plan: { generation, previousCommit: plan.previousCommit, snapshotId: preview.snapshotId },
          });
          return;
        }
        let { digest, commit, version, previewId, commandId, snapshotId = null } = body;
        if (typeof commandId !== 'string' || !/^[a-f0-9-]{36}$/.test(commandId)) {
          throw new Error('A command ID is required.');
        }
        let binding = JSON.stringify([digest, commit, version, previewId, snapshotId]);
        if (command?.id === commandId) {
          if (command.binding !== binding) throw new Error('Command ID was used for another request.');
          json(res, await command.result);
          return;
        }
        if (starting || started) throw new Error('A desktop handover is already in progress.');
        if (!preview || preview.id !== previewId || preview.digest !== digest || preview.commit !== commit
          || preview.version !== version || preview.snapshotId !== snapshotId
          || preview.generation !== runtimeIdentity().generation) throw new Error('The preview is stale.');
        preview = null;
        planning++;
        starting = true;
        let result = Promise.resolve().then(async () => {
          try {
            let record = await activation.desktopStart({ digest, commit, version, commandId });
            if (!record?.id || record.ok === false || record.phase !== 'stop_desktop') {
              throw new Error(record?.reason || 'Desktop handover was not started.');
            }
            started = true;
            return { ok: true, id: record.id, phase: record.phase };
          } finally {
            starting = false;
          }
        });
        command = { id: commandId, previewId, binding, result };
        json(res, await result);
      } catch (error) {
        json(res, { error: error.message }, 409);
      }
    };
  }

  async function desktopStatus(_req, res) {
    let service = runtimeContinuity();
    let identity = runtimeIdentity();
    let updates = service?.desktopUpdates
      ? service.desktopUpdates.status()
      : createDesktopUpdateMonitor({ stateDir: portalStateDir() }).status();
    let handover = null;
    if (service?.desktopHandover) {
      handover = service.desktopHandover();
    } else {
      try {
        let record = readHandover(portalStateDir());
        if (record) {
          let terminal = ['committed', 'rolled_back', 'cancelled'].includes(record.phase);
          let failure = record.detail || record.reason || record.phase === 'rolled_back';
          handover = {
            phase: record.phase,
            intakePausedAt: Number.isFinite(record.intakePausedAt) ? record.intakePausedAt : null,
            updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : null,
            intakePauseMs: Number.isFinite(record.intakePauseMs) ? record.intakePauseMs : null,
            outcome: terminal ? record.phase : null,
            failure: failure ? 'handover_failed' : null,
          };
        }
      } catch {
        handover = { phase: 'unavailable', outcome: null, failure: 'record_unavailable' };
      }
    }
    json(res, {
      identity: {
        commit: identity.commit,
        version: identity.version,
        stateSchema: identity.stateSchema,
        generation: identity.generation,
      },
      handover,
      ...updates,
    });
  }

  return {
    'GET /api/runtime/continuity/desktop': desktopStatus,
    'POST /api/runtime/continuity/desktop/discover': route('discover'),
    'POST /api/runtime/continuity/desktop/stage-development': route('stage-development'),
    'POST /api/runtime/continuity/desktop/stage': route('stage'),
    'POST /api/runtime/continuity/desktop/plan': route('plan'),
    'POST /api/runtime/continuity/desktop/defer': route('defer'),
    'POST /api/runtime/continuity/desktop/status': route('status'),
    'POST /api/runtime/continuity/desktop/start': route('start'),
  };
}
