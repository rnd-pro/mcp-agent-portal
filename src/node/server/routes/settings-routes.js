import fs from 'node:fs';
import os from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { validKey } from '../../../iso/portal-view.js';
import { execFileSync, spawn } from 'node:child_process';
import { isIsolationMode } from '../../../../packages/agent-pool-mcp/src/isolation/path-guard.js';
import {
  getAgentPortalConfig,
  getAnthropicGatewayConfig,
  setAgentPortalConfig,
  setAnthropicGatewayConfig,
  updateAnthropicGatewayConfig,
  updateConfig,
} from '../../config-store.js';
import { gatewayUpdater, gatewayView } from '../../anthropic-gateway-settings.js';
import { copyGroup, BUILTIN_GROUP_IDS } from '../../../../packages/agent-pool-mcp/src/tools/groups.js';
import { hostGroups, trackerGroup } from '../../resource-policy/execution-groups.js';
import { lowDiskSettingError } from '../../low-disk.js';
import { getStateGraph } from '../../state-graph.js';
import {
  discoverAntigravityModels,
  discoverCodexModels,
  discoverOpenCodeModels,
  getAntigravityDiscoveryStatus,
  getCachedAntigravityModels,
  getCachedCodexModels,
  getCLIModels,
  getCodexDiscoveryStatus,
  getDefaultProviderModels,
  prepareAntigravityMetadata,
  prepareCodexMetadata,
} from '../../adapters/index.js';
import { runCallerAction } from '../caller-audit.js';
import { json, parseBody } from './http.js';
import { validateProjectsRoot } from './project-root-routes.js';
import { CLAUDE_DIRECT_ENV_KEYS, createClaudeDirectEnv } from '../../../../packages/agent-pool-mcp/src/runner/provider-config.js';
import { modelPoolModels } from '../../../../packages/agent-pool-mcp/src/runner/model-pool-provider.js';
import { isProviderEnabled, readProviderSettings } from '../../../../packages/agent-pool-mcp/src/runner/provider-policy.js';
import { APPROVAL_MODES, MODEL_TIERS, OBSERVED_MODEL_ACTIONS, readModelRouting } from '../../../../packages/agent-pool-mcp/src/runner/model-routing.js';
import { VALID_PROVIDERS } from '../../../../packages/agent-pool-mcp/src/runner/provider-registry.js';
import { POLICY_LAYERS } from '../../resource-policy/resolve-route.js';
import { policyRevision, previewPolicy, readPolicyDocument, savePolicyDocument } from '../../resource-policy/policy-editor.js';

const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;
// A provider the policy disables is never discovered: its CLI is not started and no discovery error is shown.
const DISABLED_DISCOVERY = Object.freeze({
  status: 'disabled',
  error: null,
});

function readCommandVersion(command, args = ['--version']) {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
    }).trim().split(/\r?\n/).find(Boolean) || null;
  } catch {
    return null;
  }
}

function createCommandEnv(env = process.env) {
  let commandEnv = { ...process.env, ...env };
  for (let [key, value] of Object.entries(commandEnv)) {
    if (value === undefined || value === null) delete commandEnv[key];
  }
  return commandEnv;
}

function createClaudeCommandEnv(env = process.env) {
  let commandEnv = createClaudeDirectEnv({ ...process.env, ...env });
  for (let key of CLAUDE_DIRECT_ENV_KEYS) {
    commandEnv[key] = undefined;
  }
  return commandEnv;
}

function readCommandText(command, args = [], env = process.env) {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      env: createCommandEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
  } catch (error) {
    return String(error.stdout || error.stderr || '').trim();
  }
}

function readCommandJson(command, args = [], env = process.env) {
  let stdout = '';
  try {
    stdout = execFileSync(command, args, {
      encoding: 'utf8',
      env: createCommandEnv(env),
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
  } catch (error) {
    stdout = String(error.stdout || '');
  }
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

function readOpenCodeCredentialProviders(homeDir) {
  let authPath = path.join(homeDir, '.local', 'share', 'opencode', 'auth.json');
  if (!fs.existsSync(authPath)) return { credentialStorePresent: false, credentialProviders: [] };
  try {
    let auth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    let credentialProviders = auth && typeof auth === 'object' && !Array.isArray(auth)
      ? Object.keys(auth).filter((key) => PROVIDER_ID_RE.test(key)).sort()
      : [];
    return { credentialStorePresent: true, credentialProviders };
  } catch {
    return { credentialStorePresent: true, credentialProviders: [], credentialStoreUnreadable: true };
  }
}

/**
 * Start Claude Code's browser auth flow without returning credentials.
 * @param {{ cwd?: string, env?: object, spawnFn?: Function }} [options]
 * @returns {{ pid: number | null }}
 */
export function startClaudeAuthLogin(options = {}) {
  let spawnFn = options.spawnFn || spawn;
  let child = spawnFn('claude', ['auth', 'login', '--claudeai'], {
    cwd: options.cwd || os.homedir(),
    env: createClaudeDirectEnv({
      ...process.env,
      ...(options.env || {}),
    }),
    stdio: 'ignore',
    detached: true,
  });
  if (typeof child?.unref === 'function') child.unref();
  return { pid: Number.isInteger(child?.pid) ? child.pid : null };
}

/**
 * Returns provider auth diagnostics without returning tokens or credential file paths.
 * @param {{ env?: object, homeDir?: string, commandVersion?: Function, commandJson?: Function, probeCli?: boolean }} [options]
 * @returns {object}
 */
export function getProviderAuthStatus(options = {}) {
  let env = options.env || process.env;
  let homeDir = options.homeDir || os.homedir();
  let versionReader = options.commandVersion || readCommandVersion;
  let jsonReader = options.commandJson || readCommandJson;

  let probeCli = options.probeCli !== false;
  let openCodeVersion = probeCli ? versionReader('opencode') : null;
  let openCodeCredentials = readOpenCodeCredentialProviders(homeDir);
  let poolModels = modelPoolModels(options.homeDir
    ? {
      AGENT_PORTAL_CONFIG_DIR: path.join(homeDir, '.agent-portal'),
      ...env,
    }
    : env);
  let openCodeEnvProviders = [];
  if (env.DEEPSEEK_API_KEY) openCodeEnvProviders.push('deepseek');
  if (env.OPENROUTER_API_KEY) openCodeEnvProviders.push('openrouter');

  let claudeVersion = probeCli ? versionReader('claude') : null;
  let shouldReadClaudeAuthStatus = Boolean(claudeVersion) && (!options.commandVersion || options.commandJson);
  let claudeAuthStatus = shouldReadClaudeAuthStatus
    ? jsonReader('claude', ['auth', 'status'], createClaudeCommandEnv(env))
    : null;
  let claudeAuthStatusAvailable = Boolean(claudeAuthStatus && typeof claudeAuthStatus === 'object');
  let claudeLoggedIn = claudeAuthStatusAvailable ? claudeAuthStatus.loggedIn === true : null;
  let claudeAuthMethod = typeof claudeAuthStatus?.authMethod === 'string'
    ? claudeAuthStatus.authMethod
    : null;
  let claudeApiProvider = typeof claudeAuthStatus?.apiProvider === 'string'
    ? claudeAuthStatus.apiProvider
    : null;
  let claudeLocalCredentialsPresent = [
    path.join(homeDir, '.claude', '.credentials.json'),
    path.join(homeDir, '.claude.json'),
  ].some((candidate) => fs.existsSync(candidate));
  let ignoredEnvKeys = CLAUDE_DIRECT_ENV_KEYS.filter((key) => Boolean(env[key]));
  let claudeAuthenticated = Boolean(env.CLAUDE_CODE_OAUTH_TOKEN)
    || claudeLoggedIn === true;

  let textReader = options.commandText || readCommandText;
  let antigravityVersion = probeCli ? versionReader('agy') : null;
  let shouldReadAntigravityAuth = Boolean(antigravityVersion) && (!options.commandVersion || options.commandText);
  let antigravityLoginText = shouldReadAntigravityAuth
    ? textReader('agy', ['login', '--status'], env)
    : '';
  let antigravitySignedIn = shouldReadAntigravityAuth
    ? /^signed in\b/i.test(antigravityLoginText)
    : null;

  return {
    providers: {
      antigravity: {
        installed: probeCli ? Boolean(antigravityVersion) : null,
        version: antigravityVersion,
        authenticated: antigravitySignedIn,
        loggedIn: antigravitySignedIn,
        authSource: antigravitySignedIn ? 'google-oauth' : null,
      },
      opencode: {
        installed: probeCli ? Boolean(openCodeVersion) : null,
        version: openCodeVersion,
        authenticated: openCodeCredentials.credentialProviders.length > 0 || openCodeEnvProviders.length > 0,
        credentialStorePresent: openCodeCredentials.credentialStorePresent,
        credentialStoreUnreadable: Boolean(openCodeCredentials.credentialStoreUnreadable),
        credentialProviders: openCodeCredentials.credentialProviders,
        environmentProviders: openCodeEnvProviders,
        deepseekConfigured: openCodeCredentials.credentialProviders.includes('deepseek')
          || openCodeEnvProviders.includes('deepseek'),
        modelPool: {
          configured: poolModels.length > 0,
          models: poolModels,
        },
      },
      claude: {
        installed: probeCli ? Boolean(claudeVersion) : null,
        version: claudeVersion,
        authenticated: claudeAuthenticated,
        authSource: env.CLAUDE_CODE_OAUTH_TOKEN
          ? 'oauth-env'
          : claudeLoggedIn === true
            ? (claudeAuthMethod || 'claude-auth')
            : null,
        authStatusAvailable: claudeAuthStatusAvailable,
        loggedIn: claudeLoggedIn,
        authMethod: claudeAuthMethod,
        apiProvider: claudeApiProvider,
        localCredentialsPresent: claudeLocalCredentialsPresent,
        ignoredProxyEnvPresent: ignoredEnvKeys.length > 0,
        ignoredEnvKeys,
      },
    },
  };
}

/**
 * The model ids the routing policy assigns to each provider's tiers, so model pickers offer the models the
 * board actually routes to instead of a hardcoded list.
 * @param {{ models?: Record<string, Record<string, string>> }} policy
 * @returns {Record<string, string[]>}
 */
export function policyModelIds(policy) {
  return Object.fromEntries(Object.entries(policy?.models ?? {}).map(([provider, byTier]) => [
    provider,
    [...new Set(Object.values(byTier ?? {}).filter(model => typeof model === 'string' && model))],
  ]));
}

// Keep local auth hints in model responses without invoking version or login checks in isolation.
function readModelAuthStatus() {
  return getProviderAuthStatus({ probeCli: !isIsolationMode() });
}

// Settings that decide an agent run's own limits: refused to identified agent runs.
const LIMIT_SETTINGS_KEYS = ['agentPortal', 'anthropicGateway'];

function applySettings(settings, res) {
  if (Object.prototype.hasOwnProperty.call(settings, 'projectsRoot')) {
    settings.projectsRoot = validateProjectsRoot(settings.projectsRoot);
  }
  let diskError = lowDiskSettingError(settings.agentPortal?.hostResources);
  if (diskError) throw new Error(diskError);
  let sg = getStateGraph();
  sg.setSettings(settings, 'http');
  if (Object.prototype.hasOwnProperty.call(settings, 'anthropicGateway')) {
    setAnthropicGatewayConfig(settings.anthropicGateway);
  }
  if (Object.prototype.hasOwnProperty.call(settings, 'agentPortal')) {
    setAgentPortalConfig(settings.agentPortal);
  }
  json(res, { ok: true });
}

export function createSettingsRoutes(ctx = {}) {
  let providerAuthStatusReader = ctx.getProviderAuthStatus || getProviderAuthStatus;
  let modelAuthStatusReader = ctx.getProviderAuthStatus || readModelAuthStatus;
  let claudeAuthLoginStarter = ctx.startClaudeAuthLogin || startClaudeAuthLogin;

  return {
    'GET /api/settings/groups': (req, res) => {
      try {
        let bindings = new URL(req.url, 'http://localhost').searchParams.get('bindings') === '1';
        json(res, hostGroups(bindings));
      } catch (error) {
        json(res, { error: error.message }, 500);
      }
    },
    'POST /api/settings/groups': async (req, res) => {
      try {
        let { action, name, target } = await parseBody(req);
        let config = getAgentPortalConfig();
        if (!name || typeof name !== 'string') throw new Error('A group name is required.');
        if (action === 'activate') {
          let activeResourceGroup = trackerGroup(name);
          updateConfig(current => {
            current.agentPortal = { ...current.agentPortal, activeResourceGroup };
          });
          getStateGraph().set('settings/agentPortal/activeResourceGroup', activeResourceGroup, 'http');
        } else if (action === 'clone' || action === 'rename') {
          if (action !== 'clone' && (config.activeResourceGroup === name || BUILTIN_GROUP_IDS.includes(name))) {
            throw new Error('Built-in and active groups must be kept. Switch the host group first.');
          }
          copyGroup(process.cwd(), name, target, action === 'rename');
        } else {
          throw new Error('Unknown group action.');
        }
        json(res, hostGroups());
      } catch (error) {
        json(res, { error: error.message }, 400);
      }
    },

    'GET /api/settings': (_req, res) => {
      let sg = getStateGraph();
      json(res, {
        ...sg.getSettings(),
        agentPortal: getAgentPortalConfig(),
        anthropicGateway: getAnthropicGatewayConfig(),
      });
    },

    'GET /api/ui': (_req, res) => {
      let sg = getStateGraph();
      json(res, sg.get('ui') || {});
    },

    'POST /api/ui': async (req, res) => {
      try {
        let { path, value } = await parseBody(req);
        if (typeof path !== 'string' || !path.split('/').every(validKey) || (!path.startsWith('ui/') && !path.startsWith('layouts/'))) {
          throw new Error('Invalid UI state path');
        }
        let sg = getStateGraph();
        if (!isDeepStrictEqual(sg.get(path), value)) sg.set(path, value, 'http');
        json(res, { ok: true });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/settings': async (req, res) => {
      try {
        let settings = await parseBody(req);
        let limitKeys = LIMIT_SETTINGS_KEYS.filter(key => Object.prototype.hasOwnProperty.call(settings, key));
        await runCallerAction({
          stateGraph: getStateGraph(),
          req,
          res,
          action: limitKeys.length ? 'settings.limits' : 'settings.write',
          target: limitKeys.length ? `settings.${limitKeys.join(',settings.')}` : 'settings',
        }, () => applySettings(settings, res));
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/settings/anthropic-gateway': async (req, res) => {
      try {
        let { action, provider = 'deepseek' } = await parseBody(req);
        let config = updateAnthropicGatewayConfig(gatewayUpdater(action, provider));
        json(res, { ok: true, gateway: gatewayView(config) });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'GET /api/settings/models': async (_req, res) => {
      let providers = readProviderSettings();
      let codexEnabled = isProviderEnabled('codex', providers);
      let antigravityEnabled = isProviderEnabled('antigravity', providers);
      await Promise.all([
        prepareCodexMetadata(providers),
        prepareAntigravityMetadata(providers),
      ]);
      let sg = getStateGraph();
      let userModels = sg.getAllProviderModels();
      let cliModels = getCLIModels();
      let codexModels = getCachedCodexModels();
      let antigravityModels = getCachedAntigravityModels();
      json(res, {
        userModels,
        cliModels,
        codexModels,
        codexDiscovery: codexEnabled ? getCodexDiscoveryStatus() : DISABLED_DISCOVERY,
        antigravityModels,
        antigravityDiscovery: antigravityEnabled ? getAntigravityDiscoveryStatus() : DISABLED_DISCOVERY,
        defaultModels: getDefaultProviderModels(),
        policyModels: policyModelIds(readModelRouting()),
        providerAuth: modelAuthStatusReader(),
        providers,
      });
    },

    // Resource policy (the resource editor): enabled providers and the layered model, ceiling and limit
    // policy in agent-portal.json, with the effective route of every stage and the layer of each value.
    'GET /api/settings/resource-policy': (_req, res) => {
      try {
        let document = readPolicyDocument();
        let projects = Object.entries(getStateGraph().get('projects') || {})
          .filter(([, project]) => project && typeof project === 'object')
          .map(([id, project]) => ({
            id,
            name: project.name || id,
          }));
        json(res, {
          revision: policyRevision(document),
          document,
          preview: previewPolicy({}, document),
          projects,
          catalog: {
            providers: [...VALID_PROVIDERS],
            tiers: MODEL_TIERS,
            approvalModes: APPROVAL_MODES,
            observedModelActions: OBSERVED_MODEL_ACTIONS,
            layers: POLICY_LAYERS,
          },
        });
      } catch (err) {
        json(res, { error: err.message }, 500);
      }
    },

    'POST /api/settings/resource-policy/preview': async (req, res) => {
      try {
        let { context = {}, document = null } = await parseBody(req);
        json(res, previewPolicy(context, document ?? readPolicyDocument()));
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/settings/resource-policy': async (req, res) => {
      try {
        let body = await parseBody(req);
        let saved = savePolicyDocument(body);
        if (!saved.ok) {
          json(res, { errors: saved.errors, revision: saved.revision ?? null }, saved.status);
          return;
        }
        json(res, { ok: true, revision: saved.revision });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'GET /api/settings/provider-auth': (_req, res) => {
      json(res, {
        providerAuth: providerAuthStatusReader(),
      });
    },

    'POST /api/settings/provider-auth/claude/login': (_req, res) => {
      try {
        let providerAuth = providerAuthStatusReader();
        let claude = providerAuth?.providers?.claude || {};
        if (!claude.installed) {
          json(res, { error: 'Claude Code CLI is not installed' }, 404);
          return;
        }
        let result = claudeAuthLoginStarter({
          cwd: ctx.projectRoot || process.cwd(),
          env: process.env,
        });
        json(res, {
          ok: true,
          provider: 'claude',
          authFlow: 'claudeai',
          pid: result.pid,
        });
      } catch (err) {
        json(res, { error: err.message }, 500);
      }
    },

    'POST /api/settings/models': async (req, res) => {
      try {
        let { provider, models } = await parseBody(req);
        if (!provider || !Array.isArray(models)) {
          json(res, { error: 'Missing provider or models array' }, 400);
          return;
        }
        let sg = getStateGraph();
        sg.setProviderModels(provider, models, 'http');
        json(res, { ok: true });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/settings/models/refresh': async (_req, res) => {
      let providers = readProviderSettings();
      let codexEnabled = isProviderEnabled('codex', providers);
      let antigravityEnabled = isProviderEnabled('antigravity', providers);
      let [openCodeResult, codexResult, antigravityResult] = await Promise.allSettled([
        isProviderEnabled('opencode', providers) ? discoverOpenCodeModels() : getCLIModels(),
        codexEnabled ? discoverCodexModels({ force: true }) : getCachedCodexModels(),
        antigravityEnabled ? discoverAntigravityModels({ force: true }) : getCachedAntigravityModels(),
      ]);
      let errors = {};
      let openCodeModels = getCLIModels();
      let codexModels = getCachedCodexModels();
      let antigravityModels = getCachedAntigravityModels();
      if (openCodeResult.status === 'fulfilled') openCodeModels = openCodeResult.value;
      else errors.opencode = openCodeResult.reason?.message || 'OpenCode discovery failed';
      if (codexResult.status === 'fulfilled') codexModels = codexResult.value;
      else errors.codex = codexResult.reason?.message || 'Codex discovery failed';
      if (antigravityResult.status === 'fulfilled') antigravityModels = antigravityResult.value;
      else errors.antigravity = antigravityResult.reason?.message || 'Antigravity discovery failed';
      json(res, {
        ok: Object.keys(errors).length === 0,
        count: openCodeModels.length,
        models: openCodeModels,
        codexCount: codexModels.length,
        codexModels,
        codexDiscovery: codexEnabled ? getCodexDiscoveryStatus() : DISABLED_DISCOVERY,
        antigravityCount: antigravityModels.length,
        antigravityModels,
        antigravityDiscovery: antigravityEnabled ? getAntigravityDiscoveryStatus() : DISABLED_DISCOVERY,
        errors,
        defaultModels: getDefaultProviderModels(),
        policyModels: policyModelIds(readModelRouting()),
        providerAuth: modelAuthStatusReader(),
        providers,
      });
    },
  };
}
