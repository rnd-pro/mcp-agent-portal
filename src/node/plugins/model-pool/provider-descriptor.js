import fs from 'node:fs';
import path from 'node:path';

export const DESCRIPTOR_FILE = 'provider.json';

/**
 * The provider descriptor agent runners read to reach the gateway's virtual models
 * (`packages/agent-pool-mcp/src/runner/model-pool-provider.js`). It names the token env var, never a token.
 * @param {object} options
 * @param {string} options.url gateway root
 * @param {string} options.tokenEnv
 * @param {Array<{ id: string, pool?: { policy?: string, tools?: boolean|null, contextLength?: number|null, maxOutputTokens?: number|null } }>} options.models
 */
export function buildProviderDescriptor({ url, tokenEnv, models }) {
  let entries = models.map((model) => {
    let pool = model.pool ?? null;
    let entry = {
      name: pool?.policy ? `${model.id} (${pool.policy})` : model.id,
      tool_call: pool?.tools === true,
    };
    if (pool?.contextLength && pool?.maxOutputTokens) {
      entry.limit = {
        context: pool.contextLength,
        output: pool.maxOutputTokens,
      };
    }
    return [
      model.id,
      entry,
    ];
  });
  return {
    version: 1,
    baseURL: `${url.replace(/\/+$/, '')}/v1`,
    tokenEnv,
    models: Object.fromEntries(entries),
  };
}

/**
 * Replace the descriptor atomically.
 * @param {string} dir
 * @param {object} descriptor
 */
export function writeProviderDescriptor(dir, descriptor) {
  fs.mkdirSync(dir, {
    recursive: true,
    mode: 0o700,
  });
  let file = path.join(dir, DESCRIPTOR_FILE);
  let staging = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(staging, `${JSON.stringify(descriptor, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(staging, file);
}

/**
 * @param {string} dir
 */
export function removeProviderDescriptor(dir) {
  fs.rmSync(path.join(dir, DESCRIPTOR_FILE), { force: true });
}
