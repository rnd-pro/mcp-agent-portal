/**
 * The providers a selector may offer: the known ids this installation enables (`providers` from
 * /api/settings/models, the agentPortal.providers policy). A disabled provider is refused on every
 * launch path, so it is never offered. Without policy data the known list is kept.
 * @param {string[]} known
 * @param {{enabled?: string[]}|null|undefined} providers
 * @returns {string[]}
 */
export function offeredProviders(known, providers) {
  let enabled = Array.isArray(providers?.enabled) ? providers.enabled : null;
  if (!enabled) return known;
  return known.filter(id => enabled.includes(id));
}
