const UNIDENTIFIED = 'unidentified';

/**
 * Server-owned record of who made a board write. Read from the request caller only, never from the payload.
 * @param {{type?: string, name?: string, taskId?: string|null, runId?: string|null}|null|undefined} caller
 * @param {number} at
 * @returns {{type: string, name: string, taskId: string|null, runId: string|null, at: number}}
 */
export function callerStamp(caller, at) {
  if (!caller?.type) return { type: UNIDENTIFIED, name: UNIDENTIFIED, taskId: null, runId: null, at };
  return {
    type: caller.type,
    name: caller.name ?? UNIDENTIFIED,
    taskId: caller.taskId ?? null,
    runId: caller.runId ?? null,
    at,
  };
}

/**
 * Stamp of the caller on the role choice of each stage in the patch. Untouched stages keep their stamp.
 * @param {{createdBy?: object, roleChoice?: Record<string, object>}|null|undefined} previous
 * @param {Record<string, unknown>|null|undefined} rolePatch stage keys written by this call
 * @param {object} stamp callerStamp of the writer
 * @returns {{createdBy?: object, roleChoice: Record<string, object>}}
 */
export function withRoleChoiceStamps(previous, rolePatch, stamp) {
  let roleChoice = { ...(previous?.roleChoice ?? {}) };
  for (let stage of Object.keys(rolePatch ?? {})) roleChoice[stage] = stamp;
  return { ...previous, roleChoice };
}

const MODEL_AUTHORIZATION_KEYS = ['modelAuthorization', 'model_authorization'];

/**
 * Only the owner page may supply a model authorization. Any other caller's claim is removed from the input and
 * returned as a claim record without its text.
 * @param {{type?: string, name?: string}|null|undefined} caller
 * @param {Record<string, unknown>} input
 * @returns {{input: Record<string, unknown>, claim: {type: string, name: string}|null}}
 */
export function screenModelAuthorization(caller, input = {}) {
  let claimed = MODEL_AUTHORIZATION_KEYS.some(key => input[key] !== undefined && input[key] !== null);
  let rest = { ...input };
  for (let key of MODEL_AUTHORIZATION_KEYS) delete rest[key];
  if (!claimed) return { input, claim: null };
  if (caller?.type === 'owner_page') {
    let value = input.modelAuthorization ?? input.model_authorization;
    return { input: { ...rest, modelAuthorization: value }, claim: null };
  }
  return { input: rest, claim: { type: caller?.type ?? UNIDENTIFIED, name: caller?.name ?? UNIDENTIFIED } };
}

/**
 * Card-level stamps after a write: the role choice of each stage in the patch, the owner's model authorization when
 * one was set, and the record of an ignored claim. Previous stamps are kept.
 * @param {object|null|undefined} previous
 * @param {{caller: object|null|undefined, at: number, rolePatch?: Record<string, unknown>|null, ownerAuthorized?: boolean, claim?: object|null}} input
 * @returns {Record<string, unknown>}
 */
export function nextCallerStamps(previous, { caller, at, rolePatch = null, ownerAuthorized = false, claim = null }) {
  let stamp = callerStamp(caller, at);
  let stamps = withRoleChoiceStamps(previous, rolePatch, stamp);
  if (ownerAuthorized) stamps.modelAuthorization = stamp;
  if (claim) stamps.modelAuthorizationClaim = callerStamp(claim, at);
  return stamps;
}

const ROUTE_AUTHORIZATION_KEYS = ['authorization'];

/**
 * Screen a delegation's arguments. The owner page's top-level model authorization is kept. An authorization carried
 * by a route or by a resource-group route is removed for every caller, and reported as a claim of that caller. The
 * input object is not modified.
 * @param {{type?: string, name?: string}|null|undefined} caller
 * @param {Record<string, any>|null|undefined} args
 * @returns {{args: Record<string, any>|null|undefined, claim: {type: string, name: string}|null}}
 */
export function screenDelegationArguments(caller, args) {
  if (!args || typeof args !== 'object') return { args, claim: null };
  let screened = screenModelAuthorization(caller, args);
  let claim = screened.claim;
  let next = { ...screened.input };
  if (next.route && typeof next.route === 'object') {
    let routed = stripRouteAuthorization(next.route, caller);
    next.route = routed.value;
    claim = claim ?? routed.claim;
  }
  if (Array.isArray(next.resource_group_routes)) {
    let stripped = next.resource_group_routes.map(item => stripRouteAuthorization(item, caller));
    next.resource_group_routes = stripped.map(item => item.value);
    claim = claim ?? stripped.find(item => item.claim)?.claim ?? null;
  }
  if (caller?.type === 'owner_page') return { args: { ...next, ...pickAuthorization(args) }, claim: null };
  return { args: next, claim };
}

function pickAuthorization(args) {
  return MODEL_AUTHORIZATION_KEYS.reduce((acc, key) => (args[key] === undefined ? acc : { ...acc, [key]: args[key] }), {});
}

function stripRouteAuthorization(route, caller) {
  if (!route || typeof route !== 'object') return { value: route, claim: null };
  if (!ROUTE_AUTHORIZATION_KEYS.some(key => route[key] !== undefined)) return { value: route, claim: null };
  let value = { ...route };
  for (let key of ROUTE_AUTHORIZATION_KEYS) delete value[key];
  return { value, claim: { type: caller?.type ?? UNIDENTIFIED, name: caller?.name ?? UNIDENTIFIED } };
}
