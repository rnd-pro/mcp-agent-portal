// The owner's activation of the staged Portal release a card carries (runtime-continuity/activation.js). It
// goes through the owner controls like every card command: the server-side permission gate (only a person
// holds runtime:activate; an agent principal and a tracker row status never do), the card revision check and
// the command id dedup. The command is also bound to the candidate commit and the snapshot id of its preview,
// and the runtime refuses a second activation of the same candidate from the same generation.
import { candidateOf } from '../runtime-continuity/activation.js';
import { runtimeContinuity } from '../runtime-continuity/runtime-continuity.js';

export const RUNTIME_ACTIONS = Object.freeze([
  'activate_runtime',
]);

/**
 * @param {{activation?: () => ReturnType<typeof import('../runtime-continuity/activation.js').createRuntimeActivation>|null}} [options]
 *   the runtime activation (default: this backend's)
 */
export function createRuntimeActivationAction({ activation = () => runtimeContinuity()?.activation ?? null } = {}) {
  return {
    intent: 'runtime.activate',
    /**
     * @param {{card: object, terminal: boolean}} state
     * @param {{candidateSha?: string, snapshotId?: string}} params
     * @returns {{reason: string, detail?: string|null}|null}
     */
    check(state, params) {
      let runtime = activation();
      if (!runtime) return { reason: 'runtime_unavailable' };
      let candidate = candidateOf(state.card);
      let refused = runtime.refusal(candidate);
      if (refused) return refused;
      if (params.candidateSha !== undefined && params.candidateSha !== candidate.commit) {
        return { reason: 'candidate_changed', detail: candidate.commit };
      }
      return null;
    },
    /**
     * @param {{card: object}} state
     */
    preview(state) {
      let candidate = candidateOf(state.card);
      return {
        ...activation().plan(candidate, state.card.version),
        effect: 'drain_and_restart',
        extraRuns: 0,
      };
    },
    /**
     * @param {{card: object}} state
     * @param {{snapshotId?: string}} params
     * @param {{actor?: string, commandId?: string}} context
     */
    apply(state, params, context) {
      let candidate = candidateOf(state.card);
      let started = activation().start({
        candidate,
        cardId: state.card.id,
        cardVersion: state.card.version,
        commandId: context.commandId ?? null,
        actor: context.actor ?? null,
        snapshotId: params.snapshotId ?? '',
      });
      return started.ok
        ? { outcome: 'activation_started', detail: started.activationId }
        : { ok: false, outcome: started.reason, detail: started.detail ?? null };
    },
  };
}
