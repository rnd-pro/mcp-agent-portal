/**
 * Whether this process owns the state: the generation file names its generation, build and process.
 * @param {object} options
 * @param {{commit: string|null, stateSchema: number, generation: number|null, activationId: string|null, process: any}} options.identity
 * @param {import('./generation.js').GenerationRecord|null} options.owner the generation file
 * @param {boolean} options.fenceCurrent
 * @param {boolean} [options.needsCommit] false for work that no build decides, as the end of a restart: a copy without
 *   a manifest and without Git has no commit
 * @returns {Array<{name: string, state: string, detail: null}>}
 */
export function identityChecks({ identity, owner, fenceCurrent, needsCommit = true }) {
  let own = identity.process;
  let validProcess = Number.isSafeInteger(own?.pid) && own.pid === process.pid
    && Number.isFinite(own.startedAt) && typeof own.name === 'string' && own.name.length > 0;
  let current = Boolean(validProcess && (identity.commit || !needsCommit) && Number.isSafeInteger(identity.generation)
    && identity.generation > 0 && owner?.generation === identity.generation && owner.commit === identity.commit
    && owner.activationId === identity.activationId && owner.process?.pid === own.pid
    && owner.process.startedAt === own.startedAt && owner.process.name === own.name && fenceCurrent);
  let schema = Number.isSafeInteger(identity.stateSchema) && identity.stateSchema > 0
    && Number.isSafeInteger(owner?.stateSchema) && owner.stateSchema > 0
    && identity.stateSchema >= owner.stateSchema;
  return [
    {
      name: 'generation',
      state: current ? 'ok' : 'failed',
      detail: null,
    },
    {
      name: 'schema',
      state: schema ? 'ok' : 'failed',
      detail: null,
    },
  ];
}
