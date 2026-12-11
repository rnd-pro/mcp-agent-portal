import path from 'node:path';

import { registerAdapter, unregisterAdapter } from '../../adapters/registry.js';
import { settingsDir } from '../../config-store.js';
import { createKeychain } from '../../ops/keychain.js';
import { describeCredentials, storeReferencedKey } from './credentials.js';
import { createGatewayClient } from './gateway-client.js';
import { createGatewayService } from './gateway-service.js';
import { buildProviderDescriptor, removeProviderDescriptor, writeProviderDescriptor } from './provider-descriptor.js';

export const ADAPTER_TYPE = 'model-pool';
const DEFAULTS = {
  url: 'http://127.0.0.1:4120',
  model: 'workspace/free-auto',
  tokenEnv: 'MPG_TENANT_HARNESS_TOKEN',
  timeoutMs: 120_000,
};

/** @type {{ config: typeof DEFAULTS & { service?: object|null }, client: any, service: any, dataDir: string, keychain: ReturnType<typeof createKeychain> }|null} */
let active = null;

/**
 * Publish the gateway's virtual models to agent runners, so agentic chats can pick `model-pool/<id>`.
 * @param {NonNullable<typeof active>} plugin
 * @returns {Promise<string|null>} error message, null when written
 */
async function publishProviderDescriptor(plugin) {
  try {
    writeProviderDescriptor(plugin.dataDir, buildProviderDescriptor({
      url: plugin.client.url,
      tokenEnv: plugin.config.tokenEnv,
      models: await plugin.client.models(),
    }));
    return null;
  } catch (error) {
    return `${error.code || 'error'}: ${error.message}`;
  }
}

/**
 * Adapter over the gateway: one prompt in, one chat completion out. It has no tools and no session, so it
 * suits summaries, classification and replies. Agentic work reaches the same pools through the agent
 * runner's `model-pool/<virtual model>` models, which the provider descriptor publishes.
 * @param {NonNullable<typeof active>} plugin
 * @returns {import('../../adapters/base.js').AdapterInstance}
 */
function createModelPoolAdapter(plugin) {
  let busy = false;
  return {
    type: ADAPTER_TYPE,
    get busy() {
      return busy;
    },
    async run({ prompt, model, timeout }) {
      busy = true;
      try {
        if (!await plugin.service.ensureRunning()) throw new Error(plugin.service.status().lastError);
        let result = await plugin.client.chat({
          model: !model || model === 'default' ? plugin.config.model : model,
          messages: [
            {
              role: 'user',
              content: prompt,
            },
          ],
          timeoutMs: timeout ? timeout * 1000 : plugin.config.timeoutMs,
        });
        return {
          response: result.text,
          exitCode: 0,
          errors: [],
          totalEvents: 1,
          events: [
            {
              type: 'text',
              content: result.text,
            },
          ],
          usage: result.usage,
          provenance: result.provenance,
        };
      } catch (error) {
        return {
          response: '',
          exitCode: 1,
          errors: [`[model-pool:${error.code || 'error'}] ${error.message}`],
          totalEvents: 0,
          provenance: error.provenance ?? null,
        };
      } finally {
        busy = false;
      }
    },
    destroy() {},
  };
}

/**
 * Model pool provider plugin. Config (`plugins["model-pool"]` in the portal config): `url` (gateway root,
 * default http://127.0.0.1:4120), `model` (virtual model, default workspace/free-auto), `tokenEnv` (tenant
 * token env name, default MPG_TENANT_HARNESS_TOKEN), `timeoutMs`, and optional `service`
 * ({ entry, config, state?, ledger? }) to start the gateway when none answers at `url`.
 * @param {{ adapterPool?: object, keychain?: ReturnType<typeof createKeychain> }} portalAPI
 * @param {Record<string, any>} config
 */
export async function init(portalAPI, config = {}) {
  let settings = {
    ...DEFAULTS,
    ...config,
  };
  let dataDir = path.join(settingsDir(), 'model-pool');
  let tokenFile = path.join(dataDir, 'tenant-token');
  let service = null;
  let client = createGatewayClient({
    url: settings.url,
    getToken: () => service.getToken(),
  });
  service = createGatewayService({
    client,
    tokenEnv: settings.tokenEnv,
    tokenFile,
    service: settings.service ?? null,
    dataDir,
    log: (line) => console.error(line),
  });
  active = {
    config: settings,
    client,
    service,
    dataDir,
    keychain: portalAPI.keychain ?? createKeychain(),
  };
  let plugin = active;
  registerAdapter(ADAPTER_TYPE, () => createModelPoolAdapter(plugin));
  let up = await service.ensureRunning();
  console.error(up
    ? `[model-pool] gateway ${service.status().mode} at ${client.url}`
    : `[model-pool] gateway not available yet: ${service.status().lastError}`);
  let descriptorError = up ? await publishProviderDescriptor(plugin) : null;
  if (descriptorError) console.error(`[model-pool] provider descriptor not written: ${descriptorError}`);
}

export async function destroy() {
  unregisterAdapter(ADAPTER_TYPE);
  if (active) removeProviderDescriptor(active.dataDir);
  let stopping = active?.service.stop();
  active = null;
  await stopping;
}

/**
 * Plugin, gateway and pool state for the status route. Never includes a token value.
 * @returns {Promise<Record<string, any>>}
 */
export async function getStatus() {
  if (!active) {
    return {
      enabled: false,
    };
  }
  let plugin = active;
  let { config, client, service } = plugin;
  let running = await service.ensureRunning();
  let pool = null;
  let poolError = null;
  let descriptorError = null;
  if (running) {
    try {
      pool = await client.poolStatus();
    } catch (error) {
      poolError = `${error.code}: ${error.message}`;
    }
    descriptorError = await publishProviderDescriptor(plugin);
  }
  return {
    enabled: true,
    adapterType: ADAPTER_TYPE,
    url: client.url,
    model: config.model,
    service: service.status(),
    pool,
    poolError,
    descriptorError,
  };
}

/**
 * Provider credentials of the gateway's registry: references, Keychain presence and the pools they serve.
 * Never reads or returns a key value.
 * @returns {Promise<Record<string, any>>}
 */
export async function getCredentials() {
  if (!active) {
    return {
      enabled: false,
    };
  }
  let { client, service, keychain } = active;
  let base = {
    enabled: true,
    keychainSupported: keychain.supported,
    gateway: service.status().mode,
  };
  if (!await service.ensureRunning()) {
    return {
      ...base,
      gateway: service.status().mode,
      error: service.status().lastError,
      credentials: [],
    };
  }
  let status = await client.poolStatus();
  return {
    ...base,
    gateway: service.status().mode,
    credentials: describeCredentials({
      status,
      keychain,
    }),
  };
}

/**
 * Store a provider key in the Keychain item the registry references, then restart an owned gateway so it
 * loads the key. The key is not kept, logged or returned.
 * @param {{ keychain: string, key: string }} input
 * @returns {Promise<{ keychain: string, restarted: boolean, restartRequired: boolean }>}
 */
export async function storeCredential({ keychain: itemService, key }) {
  if (!active) throw Object.assign(new Error('the model pool plugin is not enabled'), { code: 'disabled' });
  let { client, service, keychain } = active;
  if (!await service.ensureRunning()) {
    throw Object.assign(new Error(service.status().lastError || 'the model pool gateway is not running'), { code: 'gateway_unavailable' });
  }
  storeReferencedKey({
    status: await client.poolStatus(),
    keychain,
    service: itemService,
    key,
  });
  let restarted = await service.restart();
  return {
    keychain: itemService,
    restarted,
    restartRequired: !restarted,
  };
}

export default {
  init,
  destroy,
};
