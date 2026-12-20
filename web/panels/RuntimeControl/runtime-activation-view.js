import { tPortal } from '../../common/localization.js';
import { RUNTIME_ACTIVATION_LOCALE_MESSAGES } from './runtime-activation-locales.js';

const KNOWN_KEYS = new Set(Object.keys(RUNTIME_ACTIVATION_LOCALE_MESSAGES.en));
const TERMINAL_PHASES = new Set([
  'committed',
  'rolled_back',
  'failed',
  'cancelled',
]);

/**
 * @param {string|null|undefined} commit
 * @returns {string}
 */
export function shortCommit(commit) {
  return commit ? String(commit).slice(0, 12) : '-';
}

/**
 * @param {string} reason a refusal code of the activation or the owner controls
 * @returns {string}
 */
export function reasonText(reason) {
  let key = `runtimeActivation.reason.${reason}`;
  return KNOWN_KEYS.has(`portal.${key}`) ? tPortal(key) : tPortal('runtimeActivation.reason.other', {
    reason,
  });
}

/**
 * @param {string} phase
 * @returns {string}
 */
function phaseText(phase) {
  let key = `runtimeActivation.phase.${phase}`;
  return KNOWN_KEYS.has(`portal.${key}`) ? tPortal(key) : phase;
}

/**
 * The runtime version section from GET /api/runtime/continuity.
 * @param {any} payload
 */
export function runtimeActivationView(payload) {
  let identity = payload?.identity ?? {};
  let failing = (payload?.health?.checks ?? []).filter(check => check.state !== 'ok' && check.state !== 'skipped');
  let activations = (payload?.activations ?? []).map(record => ({
    id: record.id,
    phase: phaseText(record.phase),
    commit: shortCommit(record.candidate?.commit),
    note: Number.isFinite(record.result?.handoverMs) ? tPortal('runtimeActivation.handover', {
      seconds: (record.result.handoverMs / 1000).toFixed(1),
    }) : (record.history?.at(-1)?.detail?.reason ?? ''),
  }));
  return {
    runningText: tPortal('runtimeActivation.runningValue', {
      commit: shortCommit(identity.commit),
      version: identity.version ?? '-',
      generation: identity.generation ?? '-',
    }),
    healthText: payload?.health?.ok ? tPortal('runtimeActivation.healthOk') : tPortal('runtimeActivation.healthFailing', {
      checks: failing.map(check => check.name).join(', ') || '-',
    }),
    candidates: (payload?.candidates ?? []).map(candidate => ({
      cardId: candidate.cardId,
      title: candidate.title,
      version: candidate.version,
      commit: candidate.commit,
      commitShort: shortCommit(candidate.commit),
      releaseDir: candidate.releaseDir,
      refusalText: candidate.refusal ? reasonText(candidate.refusal.reason) : '',
    })),
    activations,
    inProgress: (payload?.activations ?? []).some(record => !TERMINAL_PHASES.has(record.phase)),
  };
}
