import path from 'node:path';

import { createGoogleAccount } from './google-account.js';
import { createMcpClient, WorkspaceMcpError } from './mcp-client.js';
import { PERSONAL_MODE_SETUP_URL } from './oauth-client-config.js';
import { CONSUMERS, normalizePermissions, PRODUCTS, requiredScopes, scopesCover, toolAllowed } from './permissions.js';
import { createUsageMeter } from './usage-meter.js';

/** @typedef {import('./permissions.js').WorkspaceProduct} WorkspaceProduct */
/** @typedef {import('./permissions.js').WorkspaceConsumer} WorkspaceConsumer */

const SERVER_HOSTS = {
  sheets: 'sheetsmcp.googleapis.com',
  docs: 'docsmcp.googleapis.com',
  drive: 'drivemcp.googleapis.com',
};

/**
 * Official Google Workspace MCP server URL. `v1self` serves hosts without form elicitation (a programmatic
 * client cannot answer approval prompts); `v1` adds the tools that may ask for approval.
 * @param {WorkspaceProduct} product
 * @param {'v1' | 'v1self'} endpoint
 */
export function workspaceServerUrl(product, endpoint = 'v1self') {
  return `https://${SERVER_HOSTS[product]}/mcp/${endpoint}`;
}

/**
 * Agent-facing tool name of a Workspace tool; server tool names are short (`get_values`), so the portal's
 * shared tool index gets them per product.
 * @param {WorkspaceProduct} product
 * @param {string} toolName
 */
export function agentToolName(product, toolName) {
  return `google_${product}_${toolName}`;
}

/**
 * The Google Workspace integration of one installation: one account, the official Workspace MCP servers, and
 * per-consumer permissions. The task queue and agents both reach Google only through `client(consumer,
 * product)`, which allows the tools the consumer's level permits and meters every request.
 * @param {object} options
 * @param {string} options.dir app-owned folder (`<portal state>/google-workspace`)
 * @param {object} [options.permissions] `{ queue: { sheets: 'write' }, agents: { docs: 'read' } }`
 * @param {'v1' | 'v1self'} [options.endpoint]
 * @param {number} [options.dailyLimit]
 * @param {ReturnType<typeof createGoogleAccount>} [options.account]
 * @param {import('../ops/secret-store.js').SecretStore} [options.secrets] for the account (default: Keychain)
 * @param {typeof fetch} [options.fetch]
 * @param {(alert: { type: string, reason: string, message: string }) => void} [options.onAlert]
 * @param {() => number} [options.now]
 */
export function createWorkspaceService(options) {
  let { dir, endpoint = 'v1self', onAlert = () => {}, now = Date.now } = options;
  let account = options.account ?? createGoogleAccount({
    dir,
    secrets: options.secrets,
    fetch: options.fetch,
    now,
  });
  let permissions = normalizePermissions(options.permissions);
  let usage = createUsageMeter({
    filePath: path.join(dir, 'usage.json'),
    dailyLimit: options.dailyLimit,
    now,
    onAlert: ({ reason, product, used, limit }) => onAlert({
      type: 'google-workspace',
      reason,
      message: `Google ${product} MCP requests today: ${used} of ${limit}.`,
    }),
  });
  let remotes = new Map();
  let toolLists = new Map();
  let lastError = null;

  function remote(product, consumer) {
    let key = `${product}:${consumer}`;
    if (!remotes.has(key)) {
      remotes.set(key, createMcpClient({
        url: workspaceServerUrl(product, endpoint),
        fetch: options.fetch,
        getAccessToken: tokenOptions => account.getAccessToken(tokenOptions),
        onRequest: () => usage.record(product, consumer),
      }));
    }
    return remotes.get(key);
  }

  function noteError(error) {
    if (error?.code === 'google_auth_required' || error?.code === 'scope_missing') {
      lastError = {
        code: error.code,
        reason: error.reason ?? null,
        message: error.message,
        at: now(),
      };
    }
    throw error;
  }

  async function tools(product, consumer) {
    if (!toolLists.has(product)) {
      let list = await remote(product, consumer).listTools().catch(noteError);
      toolLists.set(product, list);
    }
    return toolLists.get(product);
  }

  function missingScopes() {
    let { scopes } = account.status();
    let missing = [];
    for (let consumer of CONSUMERS) {
      for (let product of PRODUCTS) {
        if (!scopesCover(scopes, product, permissions[consumer][product])) missing.push(`${consumer}:${product}`);
      }
    }
    return missing;
  }

  return {
    account,
    usage,
    /** The HTTP client for Google APIs the integration calls directly (the queue's REST access). */
    fetch: options.fetch ?? globalThis.fetch,

    get permissions() {
      return permissions;
    },

    /** @param {object} next */
    setPermissions(next) {
      permissions = normalizePermissions(next);
    },

    /** Scopes a sign-in must request for the current permissions. */
    requiredScopes() {
      return requiredScopes(permissions);
    },

    status() {
      let accountStatus = account.status();
      let missing = accountStatus.signedIn ? missingScopes() : [];
      return {
        ...accountStatus,
        permissions,
        missingScopes: missing,
        needsSignIn: accountStatus.clientConfigured && (!accountStatus.signedIn || missing.length > 0 || lastError?.reason === 'token_refused'),
        lastError,
        usage: usage.snapshot(),
        setupUrl: PERSONAL_MODE_SETUP_URL,
      };
    },

    /** A sign-in finished: earlier refusals no longer describe the account. */
    signedIn() {
      lastError = null;
      toolLists.clear();
    },

    /**
     * MCP access to one product for one consumer, limited to the tools the consumer's level allows.
     * @param {WorkspaceConsumer} consumer
     * @param {WorkspaceProduct} product
     */
    client(consumer, product) {
      let level = () => permissions[consumer][product];
      return {
        product,
        async listTools() {
          if (level() === 'none') return [];
          return (await tools(product, consumer)).filter(tool => toolAllowed(tool, level()));
        },
        async allows(toolName) {
          let tool = (await tools(product, consumer)).find(item => item.name === toolName);
          return Boolean(tool) && toolAllowed(tool, level());
        },
        async callToolRaw(name, args) {
          if (!await this.allows(name)) {
            throw new WorkspaceMcpError('permission_denied', `The ${consumer} permission for Google ${product} (${level()}) does not allow ${name}.`);
          }
          return remote(product, consumer).callToolRaw(name, args).catch(noteError);
        },
        async callTool(name, args) {
          if (!await this.allows(name)) {
            throw new WorkspaceMcpError('permission_denied', `The ${consumer} permission for Google ${product} (${level()}) does not allow ${name}.`);
          }
          return remote(product, consumer).callTool(name, args).catch(noteError);
        },
      };
    },
  };
}
