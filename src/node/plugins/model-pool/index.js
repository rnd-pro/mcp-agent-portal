import path from 'node:path';

import { registerAdapter, unregisterAdapter } from '../../adapters/registry.js';
import { settingsDir } from '../../config-store.js';
import { createGatewayClient } from './gateway-client.js';
import { createGatewayService } from './gateway-service.js';

export const ADAPTER_TYPE = 'model-pool';
const DEFAULTS = {
  url: 'http://127.0.0.1:4120',
  model: 'workspace/free-auto',
  tokenEnv: 'MPG_TENANT_HARNESS_TOKEN',
  timeoutMs: 120_000,
};

/** @type {{ config: typeof DEFAULTS & { service?: object|null }, client: any, service: any }|null} */
let active = null;

/**
 * Adapter over the gateway: one prompt in, one chat completion out. It has no tools and no session, so it
 * suits summaries, classification and replies, not agentic work.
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
 * @param {{ adapterPool?: object }} portalAPI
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
  };
  let plugin = active;
  registerAdapter(ADAPTER_TYPE, () => createModelPoolAdapter(plugin));
  let up = await service.ensureRunning();
  console.error(up
    ? `[model-pool] gateway ${service.status().mode} at ${client.url}`
    : `[model-pool] gateway not available yet: ${service.status().lastError}`);
}

export async function destroy() {
  unregisterAdapter(ADAPTER_TYPE);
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
  let { config, client, service } = active;
  let running = await service.ensureRunning();
  let pool = null;
  let poolError = null;
  if (running) {
    try {
      pool = await client.poolStatus();
    } catch (error) {
      poolError = `${error.code}: ${error.message}`;
    }
  }
  return {
    enabled: true,
    adapterType: ADAPTER_TYPE,
    url: client.url,
    model: config.model,
    service: service.status(),
    pool,
    poolError,
  };
}

export default {
  init,
  destroy,
};
