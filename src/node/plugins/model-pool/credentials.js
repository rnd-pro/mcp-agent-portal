import { KeychainError } from '../../ops/keychain.js';

/**
 * @typedef {object} CredentialView
 * @property {string|null} keychain the Keychain service name the registry references, null for env-only
 * @property {string[]} env env names the gateway reads first
 * @property {Array<{ id: string, label: string|null }>} providers providers that use this credential
 * @property {Array<{ id: string, label: string }>} pools pools served by those providers
 * @property {boolean|null} stored whether the Keychain item exists, null when not checkable
 * @property {boolean} loaded whether the running gateway holds a value for it
 * @property {boolean} envOverride whether an env value in the portal's environment takes precedence
 */

/**
 * The gateway's provider registry grouped by credential: one Keychain item can serve several providers and,
 * through them, several pools. Built from the gateway's pool status, which carries references, never values.
 * @param {object} input
 * @param {{ providers?: any[], pools?: any[] }} input.status `/v1/pool/status` of the gateway
 * @param {{ supported: boolean, has: (service: string) => boolean }} input.keychain
 * @param {NodeJS.ProcessEnv} [input.env]
 * @returns {CredentialView[]}
 */
export function describeCredentials({ status, keychain, env = process.env }) {
  let poolsByProvider = new Map();
  for (let pool of status.pools ?? []) {
    for (let route of pool.routes ?? []) {
      let pools = poolsByProvider.get(route.provider) ?? new Map();
      pools.set(pool.id, {
        id: pool.id,
        label: pool.label ?? pool.id,
      });
      poolsByProvider.set(route.provider, pools);
    }
  }

  /** @type {Map<string, CredentialView>} */
  let credentials = new Map();
  for (let provider of status.providers ?? []) {
    let reference = provider.credential ?? {};
    let groupKey = reference.keychain ? `keychain:${reference.keychain}` : `env:${reference.env}`;
    let view = credentials.get(groupKey) ?? {
      keychain: reference.keychain ?? null,
      env: [],
      providers: [],
      pools: [],
      stored: null,
      loaded: false,
      envOverride: false,
    };
    if (reference.env && !view.env.includes(reference.env)) view.env.push(reference.env);
    view.providers.push({
      id: provider.id,
      label: provider.label ?? null,
    });
    for (let pool of poolsByProvider.get(provider.id)?.values() ?? []) {
      if (!view.pools.some((item) => item.id === pool.id)) view.pools.push(pool);
    }
    view.loaded ||= reference.present === true;
    credentials.set(groupKey, view);
  }

  for (let view of credentials.values()) {
    view.stored = view.keychain && keychain.supported ? keychain.has(view.keychain) : null;
    view.envOverride = view.env.some((name) => Boolean(env[name]));
  }
  return [...credentials.values()];
}

/**
 * Store a provider key in the Keychain item the registry references. Only referenced items can be written,
 * so the Settings form cannot create or overwrite unrelated Keychain entries.
 * @param {object} input
 * @param {{ providers?: any[] }} input.status `/v1/pool/status` of the gateway
 * @param {{ write: (service: string, value: string) => void }} input.keychain
 * @param {string} input.service
 * @param {string} input.key
 */
export function storeReferencedKey({ status, keychain, service, key }) {
  let referenced = (status.providers ?? []).some((provider) => provider.credential?.keychain === service);
  if (!referenced) {
    throw new KeychainError('unknown_reference', 'No provider in the registry references this Keychain item.');
  }
  keychain.write(service, key);
}
