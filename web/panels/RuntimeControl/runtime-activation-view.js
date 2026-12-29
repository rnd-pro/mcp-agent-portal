import { tPortal } from '../../common/localization.js';
import {
  displayVersion as formatVersion,
  displayCommit as formatCommit,
} from '../../services/runtime-continuity.js';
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
function formatDisplayCommit(commit) {
  return formatCommit(commit, tPortal('runtimeActivation.unknown'));
}

/**
 * @param {string|null|undefined} version
 * @returns {string}
 */
function displayVersion(version) {
  return formatVersion(version, tPortal('runtimeActivation.unknown'));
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
  let agentPool = identity.agentPool ?? {};
  let failing = (payload?.health?.checks ?? []).filter(check => check.state !== 'ok' && check.state !== 'skipped');
  let activations = (payload?.activations ?? []).map(record => ({
    id: record.id,
    phase: phaseText(record.phase),
    commit: formatDisplayCommit(record.candidate?.commit),
    note: Number.isFinite(record.result?.handoverMs) ? tPortal('runtimeActivation.handover', {
      seconds: (record.result.handoverMs / 1000).toFixed(1),
    }) : (record.history?.at(-1)?.detail?.reason ?? ''),
  }));
  return {
    runningText: tPortal('runtimeActivation.runningValue', {
      commit: formatDisplayCommit(identity.commit),
      version: displayVersion(identity.version),
      generation: identity.generation ?? '-',
    }),
    agentPoolText: agentPool.source === 'configured'
      ? tPortal('runtimeActivation.agentPoolConfigured')
      : tPortal('runtimeActivation.agentPoolValue', {
        version: displayVersion(agentPool.version),
        commit: formatDisplayCommit(agentPool.commit),
      }),
    healthText: payload?.health?.ok ? tPortal('runtimeActivation.healthOk') : tPortal('runtimeActivation.healthFailing', {
      checks: failing.map(check => check.name).join(', ') || '-',
    }),
    candidates: (payload?.candidates ?? []).map(candidate => ({
      cardId: candidate.cardId,
      title: candidate.title,
      version: Number.isSafeInteger(candidate.version) && candidate.version >= 0
        ? candidate.version
        : null,
      commit: candidate.commit,
      commitLabel: formatDisplayCommit(candidate.commit),
      refusalText: candidate.refusal ? reasonText(candidate.refusal.reason) : '',
    })),
    activations,
    inProgress: (payload?.activations ?? []).some(record => !TERMINAL_PHASES.has(record.phase)),
  };
}
