import { discoverAntigravityModels, getCachedAntigravityModels, getAntigravityDiscoveryStatus } from './antigravity-discovery.js';
export { discoverAntigravityModels, getCachedAntigravityModels, getAntigravityDiscoveryStatus, clearAntigravityDiscoveryCache } from './antigravity-discovery.js';
import { discoverCodexModels, getCachedCodexModels, getCodexDiscoveryStatus } from './codex-discovery.js';
export { discoverCodexModels, getCachedCodexModels, getCodexDiscoveryStatus } from './codex-discovery.js';
import { discoverKimiModels, getCachedKimiModels, getKimiDiscoveryStatus } from './kimi-discovery.js';
export { discoverKimiModels, getCachedKimiModels, getKimiDiscoveryStatus, clearKimiDiscoveryCache } from './kimi-discovery.js';
import { isIsolationMode } from '../../../packages/agent-pool-mcp/src/isolation/path-guard.js';
import { getAgentPortalConfig } from '../config-store.js';
import { getStateGraph } from '../state-graph.js';
import { listGroups } from '../../../packages/agent-pool-mcp/src/tools/groups.js';
import { getSkillsRoot, getTeamMemoryRoot } from '../../../packages/agent-pool-mcp/src/runtime/paths.js';
import { modelPoolModels } from '../../../packages/agent-pool-mcp/src/runner/model-pool-provider.js';
import { isProviderEnabled, readProviderSettings } from '../../../packages/agent-pool-mcp/src/runner/provider-policy.js';
import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { loadAgents, getAgentCatalog } from '../agents/agent-parser.js';
import { cloudTeamMemory } from '../team-memory/team-memory-agents.js';
import { CLAUDE_CODE_MODEL_NAMES, claudeModelCatalog, claudeServedModelIds } from './claude-model-catalog.js';

export { registerAdapter, resolveAdapter, unregisterAdapter } from './registry.js';

const ANTIGRAVITY_DEFAULT_CATALOG = Object.freeze([
  { id: 'gemini-4-neon-low', name: 'Gemini Neon (Low)' },
  { id: 'gemini-4-neon-medium', name: 'Gemini Neon (Medium)' },
  { id: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
  { id: 'gemini-4-neon-xhigh', name: 'Gemini Neon (XHigh)' },
  { id: 'gemini-4-carbon-low', name: 'Gemini Carbon (Low)' },
  { id: 'gemini-4-carbon-medium', name: 'Gemini Carbon (Medium)' },
  { id: 'gemini-4-carbon-high', name: 'Gemini Carbon (High)' },
]);

// Default (fallback) models per provider — used only if no CLI / user config
const DEFAULT_MODELS = {
  antigravity: ['default', ...ANTIGRAVITY_DEFAULT_CATALOG.map(model => model.id)],
  codex: ['default'],
  kimi: ['default', 'kimi-code/k3'],
  opencode: ['default', 'deepseek/deepseek-v4-pro', 'deepseek/deepseek-v4-flash'],
};

// Cached CLI-discovered models (populated by discoverOpenCodeModels)
/** @type {any[]} */
let _cliModels = [];
let _openRouterMetadata = new Map();
let _lastMetadataFetch = 0;

async function fetchOpenRouterMetadata() {
  if (Date.now() - _lastMetadataFetch < 3600000 && _openRouterMetadata.size > 0) return;
  try {
    const res = await fetch('https://openrouter.ai/api/v1/models');
    const json = await res.json();
    for (const m of json.data) {
      const promptCost = parseFloat(m.pricing?.prompt || '0') * 1000000;
      const completionCost = parseFloat(m.pricing?.completion || '0') * 1000000;
      _openRouterMetadata.set(m.id, {
        name: m.name,
        context: m.context_length,
        maxOutput: m.top_provider?.max_completion_tokens || 0,
        isVision: m.architecture?.input_modalities?.includes('image') || false,
        isTools: m.supported_parameters?.includes('tools') || false,
        pricePrompt: promptCost.toFixed(2),
        priceCompletion: completionCost.toFixed(2),
        rawPrompt: promptCost,
        rawCompletion: completionCost,
        created: m.created || 0,
        isFree: promptCost === 0 && completionCost === 0
      });
    }
    _lastMetadataFetch = Date.now();
  } catch {}
}

// Discover models from OpenCode CLI (`opencode models`) and enrich with OpenRouter pricing.
// Caches result.
/**
 * @returns {Promise<Array<{id: string, name: string, context?: number, pricePrompt?: string, priceCompletion?: string, isFree?: boolean}>>}
 */
export async function discoverOpenCodeModels() {
  if (isIsolationMode()) return [];
  await fetchOpenRouterMetadata();
  return new Promise((resolve) => {
    execFile('opencode', ['models'], { timeout: 10000 }, (err, stdout) => {
      if (err) {
        resolve([]);
        return;
      }
      let models = stdout.split('\n')
        .map(l => l.trim())
        .filter(l => l && !l.startsWith('INFO') && !l.startsWith('WARN'));
        
      let richModels = models.map(id => {
        // Many OpenRouter models in opencode CLI start with openrouter/...
        let lookupId = id.startsWith('openrouter/') ? id.replace('openrouter/', '') : id;
        let meta = _openRouterMetadata.get(lookupId);
        if (meta) {
          return { id, ...meta };
        }
        return { id, name: id, isFree: id.includes('free') };
      });
      
      _cliModels = richModels;
      resolve(richModels);
    });
  });
}

/** Get cached Antigravity model IDs. */
export function getAntigravityModels() {
  return getCachedAntigravityModels().map(model => model.id);
}

// Get the cached CLI models (from last discovery).
/**
 * @returns {any[]}
 */
export function getCLIModels() {
  return _cliModels;
}

export function getDefaultProviderModels() {
  let discoveredAntigravity = getCachedAntigravityModels();
  let antigravityCatalog = discoveredAntigravity.length > 0
    ? discoveredAntigravity.map(model => ({ id: model.id, name: model.displayName || model.id }))
    : ANTIGRAVITY_DEFAULT_CATALOG.map(model => ({ ...model }));
  return {
    antigravity: antigravityCatalog,
    claude: claudeModelCatalog().map(model => ({ ...model })),
    opencode: modelPoolModels().map(model => ({
      id: model.id,
      name: model.name,
      description: model.toolCall ? 'Model pool, tool calling' : 'Model pool, no tool calling',
    })),
  };
}

// Build the effective model list for a provider.
// Priority: user-configured → CLI-discovered → defaults.
/**
 * @param {string} provider
 * @returns {Array<{val: string, text: string}>}
 */
function getEffectiveModels(provider) {
  let userModels = {};
  try { userModels = getStateGraph().getAllProviderModels(); } catch {}
  let models = [];
  
  if (provider === 'claude') {
    models = claudeServedModelIds(userModels.claude);
  } else if (provider === 'codex') {
    let discovered = getCachedCodexModels().map(model => model.id);
    models = ['default', ...(userModels.codex || []), ...discovered];
  } else if (provider === 'kimi') {
    let discovered = getCachedKimiModels().map(model => model.id);
    models = [...DEFAULT_MODELS.kimi, ...(userModels.kimi || []), ...discovered];
  } else if (provider === 'antigravity') {
    let discovered = getCachedAntigravityModels().map(model => model.id);
    let fallback = discovered.length > 0 || userModels.antigravity?.length > 0
      ? []
      : DEFAULT_MODELS.antigravity.filter(id => id !== 'default');
    models = ['default', ...(userModels.antigravity || []), ...discovered, ...fallback];
  } else if (userModels[provider]?.length > 0) {
    models = userModels[provider];
  } else if (provider === 'opencode' && _cliModels.length > 0) {
    models = _cliModels.map(m => m.id);
  } else {
    models = DEFAULT_MODELS[provider] || ['default'];
  }
  let poolModels = provider === 'opencode' ? modelPoolModels() : [];
  models = [...new Set([
    ...models,
    ...poolModels.map(model => model.id),
  ])];

  return models.map(id => {
    let text = id;
    let lookupId = id.replace('openrouter/', '');
    if (provider === 'claude' && CLAUDE_CODE_MODEL_NAMES.has(id)) {
      text = CLAUDE_CODE_MODEL_NAMES.get(id);
    } else if (provider === 'antigravity') {
      let found = getCachedAntigravityModels().find(m => m.id === id)
        || ANTIGRAVITY_DEFAULT_CATALOG.find(m => m.id === id);
      if (found) text = found.displayName || found.name || id;
    } else if (provider === 'codex') {
      let found = getCachedCodexModels().find(m => m.id === id);
      if (found) text = found.displayName || id;
    } else if (provider === 'kimi') {
      let found = getCachedKimiModels().find(m => m.id === id);
      if (found) text = found.displayName || id;
    } else if (poolModels.some(model => model.id === id)) {
      text = poolModels.find(model => model.id === id).name;
    } else if (_openRouterMetadata.has(lookupId)) {
      text = _openRouterMetadata.get(lookupId).name || id;
    }
    return { val: id, text };
  });
}

function getCodexCapabilityParameters(preferred = []) {
  let models = getCachedCodexModels();
  let defaultModel = models.find(model => model.isDefault) || null;
  let defaultReasoningOptions = defaultModel
    ? ['default', ...defaultModel.supportedReasoningEfforts.map(option => option.reasoningEffort)]
    : ['default'];
  let defaultServiceTierOptions = defaultModel
    ? ['default', ...defaultModel.serviceTiers.map(tier => tier.id)]
    : ['default'];
  let reasoningOptions = [...defaultReasoningOptions];
  let serviceTierOptions = [...defaultServiceTierOptions];
  let reasoningOptionsByModel = { default: [...new Set(defaultReasoningOptions)] };
  let serviceTierOptionsByModel = { default: [...new Set(defaultServiceTierOptions)] };

  for (let model of models) {
    let modelReasoning = ['default', ...model.supportedReasoningEfforts.map(option => option.reasoningEffort)];
    let modelServiceTiers = ['default', ...model.serviceTiers.map(tier => tier.id)];
    reasoningOptionsByModel[model.id] = [...new Set(modelReasoning)];
    serviceTierOptionsByModel[model.id] = [...new Set(modelServiceTiers)];
    reasoningOptions.push(...modelReasoning);
    serviceTierOptions.push(...modelServiceTiers);
  }

  return [
    {
      id: 'model',
      label: 'Model',
      type: 'select',
      options: getEffectiveModels('codex'),
      preferred,
    },
    {
      id: 'reasoningEffort',
      label: 'Reasoning',
      type: 'select',
      options: [...new Set(reasoningOptions)],
      optionsByModel: reasoningOptionsByModel,
    },
    {
      id: 'serviceTier',
      label: 'Service tier',
      type: 'select',
      options: [...new Set(serviceTierOptions)],
      optionsByModel: serviceTierOptionsByModel,
    },
  ];
}

function getKimiCapabilityParameters(preferred = []) {
  return [
    {
      id: 'model',
      label: 'Model',
      type: 'select',
      options: getEffectiveModels('kimi'),
      preferred,
    },
    {
      id: 'thinkingEffort',
      label: 'Thinking',
      type: 'select',
      options: ['default', 'low', 'high', 'max'],
    },
  ];
}

// ── Agent catalog ─────────────────────────────────────────
// Cached agent list from <team-memory>/agents/*.md (refreshes every 5s).
let _agentCache = null;
let _agentCacheTime = 0;
let _portalRoot = null;
let _agentCacheKey = '';

/**
 * Resolve the team-memory content directory. A `setPortalRoot()` override wins;
 * otherwise the unified resolver (env → config → null) decides. Returns null when
 * team memory is unconfigured.
 * @returns {string|null}
 */
function resolveAgentRoot() {
  if (_portalRoot) return resolve(_portalRoot);
  return getTeamMemoryRoot();
}

/** Pin the team-memory content root so agent-parser can find agents/. */
export function setPortalRoot(root) {
  _portalRoot = root;
  _agentCache = null;
  _agentCacheTime = 0;
  _agentCacheKey = '';
}

/**
 * Get agent catalog (slug, icon, color, description, role). Cached 5s.
 * Returns an empty list when team memory is unconfigured.
 * @returns {Array<object>}
 */
export function getAgentList() {
  let root = resolveAgentRoot();
  if (!root) return [];
  let skillsDir = getSkillsRoot() || join(root, 'skills');
  let cacheKey = `${root}:${skillsDir || ''}`;
  if (_agentCache && _agentCacheKey === cacheKey && (Date.now() - _agentCacheTime < 5000)) return _agentCache;
  let agentsDir = join(root, 'agents');
  let agents = loadAgents(agentsDir, skillsDir);
  _agentCache = getAgentCatalog(agents);
  _agentCacheTime = Date.now();
  _agentCacheKey = cacheKey;
  return _agentCache;
}

/**
 * Cloud Team Memory agent metadata for GroupManager. Resource-group assignments are local overrides.
 * @returns {Promise<Array<object>>}
 */
export async function getCloudAgentList() {
  let memory = cloudTeamMemory();
  if (!memory) return [];
  let agents = await memory.agentCards();
  let groups = listGroups(process.cwd());
  return agents.map(agent => {
    let assigned = groups.find(group => group.__agentAssignments?.includes(agent.slug));
    let columns = {};
    for (let group of groups) {
      if (Object.hasOwn(group.__agentColumns ?? {}, agent.slug)) {
        columns[group.name] = group.__agentColumns[agent.slug];
      }
    }
    return { ...agent, resourceGroup: assigned?.name ?? agent.resourceGroup, columns };
  });
}

export function invalidateAgentList() {
  _agentCache = null;
  _agentCacheTime = 0;
  _agentCacheKey = '';
}

// Adapter metadata — describes providers and their parameters.
// The UI uses this to build dynamic cascading selects:
//   pool → Agent (from team-memory agents/) → Provider → Model → ChatType

/**
 * Read resource-groups.json and extract preferred models per provider + full group list.
 * @returns {{ byProvider: Object<string, string[]>, defaultModel: string|null, groups: object[] }}
 */
function loadResourceGroupPreferences() {
  let result = { byProvider: {}, defaultModel: null, groups: [] };
  try {
    // Resource groups live in the global config home; listGroups uses its argument
    // only for the legacy in-project fallback, so fall back to cwd when team memory
    // is unconfigured.
    let groups = listGroups(resolveAgentRoot() || process.cwd());
    let seen = new Set();
    for (let group of groups) {
      let { name, ...config } = group;
      let provider = config.provider || 'codex';
      let roles = config.roles && typeof config.roles === 'object'
        ? Object.fromEntries(Object.entries(config.roles).flatMap(([roleKey, binding]) => {
          if (!binding || typeof binding !== 'object') return [];
          return [[roleKey, {
            provider: binding.provider || provider,
            model: binding.model || null,
            reasoningEffort: binding.reasoningEffort ?? null,
            profiles: Array.isArray(binding.profiles) ? binding.profiles.map(p => ({ ...p })) : [],
            approval_mode: binding.approval_mode || binding.approvalMode || null,
          }]];
        }))
        : null;
      // Full group entry for frontend
      result.groups.push({
        name,
        provider,
        model: config.model || null,
        reasoningEffort: config.reasoningEffort ?? null,
        profiles: Array.isArray(config.profiles) ? config.profiles.map(p => ({ ...p })) : [],
        roles,
        rotation_mode: config.rotation_mode || 'error_fallback',
        approval_mode: config.approval_mode || config.approvalMode || null,
        policy: config.policy || null,
        max_agents: config.max_agents || null,
        timeout: config.timeout || null,
        tolerances: config.tolerances || null,
      });
      // Preferred models by provider
      if (config.model && !seen.has(`${provider}:${config.model}`)) {
        if (!result.byProvider[provider]) result.byProvider[provider] = [];
        result.byProvider[provider].push(config.model);
        seen.add(`${provider}:${config.model}`);
        if (!result.defaultModel) result.defaultModel = config.model;
      }
      if (Array.isArray(config.profiles)) {
        for (let p of config.profiles) {
          let pProvider = p.provider || provider;
          if (p.model && !seen.has(`${pProvider}:${p.model}`)) {
            if (!result.byProvider[pProvider]) result.byProvider[pProvider] = [];
            result.byProvider[pProvider].push(p.model);
            seen.add(`${pProvider}:${p.model}`);
          }
        }
      }
    }
  } catch { /* resource groups may not exist */ }
  return result;
}

function buildAdapterMetadata() {
  let agentOptions = getAgentList().map(a => {
    let acronyms = new Set(['qa', 'ui', 'api', 'db', 'ci', 'cd', 'ml', 'ai', 'devops', 'sre']);
    let name = a.slug.split('-').map(w => acronyms.has(w) ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)).join(' ');
    return { val: a.slug, text: name, resourceGroup: a.resourceGroup || null };
  });
  let rgPrefs = loadResourceGroupPreferences();

  // Build resource_group selector options
  let groupOptions = [{ val: 'none', text: 'Manual (provider + model)' }];
  for (let g of rgPrefs.groups) {
    let profileCount = g.profiles.length;
    let subtitle = `${g.provider}${g.model ? ' / ' + g.model.split('/').pop() : ''}`;
    if (profileCount > 1) subtitle += ` · ${profileCount} profiles`;
    if (g.rotation_mode === 'round_robin') subtitle += ' · round-robin';
    groupOptions.push({ val: g.name, text: g.name, subtitle });
  }

  return enabledProvidersOnly(preferDefaultProvider({
    pool: {
      name: 'Agent Pool',
      parameters: [
        { id: 'agent', label: 'Agent', type: 'select', options: agentOptions },
        { id: 'resource_group', label: 'Resource Group', type: 'select', options: groupOptions },
        { id: 'chatType', label: 'Chat Type', type: 'select', options: ['standard', 'planning', 'review'] },
        {
          id: 'approval_mode',
          label: 'Access',
          type: 'select',
          options: [
            { val: 'yolo', text: 'Full access' },
            { val: 'auto_edit', text: 'Edit only' },
            { val: 'plan', text: 'Read only' },
          ],
        },
      ]
    },
    antigravity: {
      name: 'Antigravity CLI',
      supportsAudio: false,
      models: getCachedAntigravityModels(),
      discovery: getAntigravityDiscoveryStatus(),
      parameters: [
        { id: 'model', label: 'Model', type: 'select', options: getEffectiveModels('antigravity'), preferred: rgPrefs.byProvider['antigravity'] || [] }
      ]
    },
    claude: {
      name: 'Claude CLI',
      supportsAudio: false,
      parameters: [
        { id: 'model', label: 'Model', type: 'select', options: getEffectiveModels('claude'), preferred: rgPrefs.byProvider['claude'] || [] }
      ]
    },
    codex: {
      name: 'Codex CLI',
      supportsAudio: false,
      models: getCachedCodexModels(),
      discovery: getCodexDiscoveryStatus(),
      parameters: getCodexCapabilityParameters(rgPrefs.byProvider['codex'] || []),
    },
    kimi: {
      name: 'Kimi Code CLI',
      supportsAudio: false,
      models: getCachedKimiModels(),
      discovery: getKimiDiscoveryStatus(),
      parameters: getKimiCapabilityParameters(rgPrefs.byProvider['kimi'] || []),
    },
    opencode: {
      name: 'OpenCode',
      supportsAudio: true,
      parameters: [
        { id: 'model', label: 'Model', type: 'select', options: getEffectiveModels('opencode'), preferred: rgPrefs.byProvider['opencode'] || [] }
      ]
    },
    _resourceGroupDefaults: {
      activeGroup: getAgentPortalConfig().activeResourceGroup ?? null,
      defaultModel: rgPrefs.defaultModel,
      byProvider: rgPrefs.byProvider,
      groups: rgPrefs.groups,
      configUrl: '/#resource-groups',
    },
  }));
}

/**
 * Only enabled providers are offered (provider-policy.js): a disabled one would be refused on send, so
 * the composer never lists it. `_providers` tells the UI which are enabled and which is the default.
 * @param {Record<string, any>} metadata
 * @returns {Record<string, any>}
 */
function enabledProvidersOnly(metadata) {
  let settings = readProviderSettings();
  let offered = Object.fromEntries(Object.entries(metadata)
    .filter(([key]) => key === 'pool' || key.startsWith('_') || isProviderEnabled(key, settings)));
  return {
    ...offered,
    _providers: {
      enabled: settings.enabled,
      default: settings.default,
    },
  };
}

/**
 * The composer preselects the first provider key; an installation can name its own
 * (the desktop harness sets claude).
 * @param {Record<string, any>} metadata
 * @returns {Record<string, any>}
 */
function preferDefaultProvider(metadata) {
  let preferred = metadata._providers?.default ?? process.env.AGENT_PORTAL_DEFAULT_PROVIDER;
  if (!preferred || preferred === 'pool' || !metadata[preferred]) return metadata;
  let {
    pool,
    [preferred]: first,
    ...rest
  } = metadata;
  return {
    pool,
    [preferred]: first,
    ...rest,
  };
}

/** @returns {string[]} Available adapter type names. */
export function listAdapterTypes() {
  let metadata = buildAdapterMetadata();
  let types = Object.keys(metadata).filter(k => !k.startsWith('_'));
  return { types, metadata };
}

/**
 * Serve passive reads from the current cache in isolation. A normal cold read waits for discovery,
 * which records its own errors for the metadata response. Explicit refresh has a separate route.
 * @param {ReturnType<typeof readProviderSettings>} [providers]
 * @returns {Promise<void>}
 */
export async function prepareCodexMetadata(providers) {
  if (isIsolationMode() || !isProviderEnabled('codex', providers)) return;
  await discoverCodexModels().catch(() => {});
}

export async function prepareAntigravityMetadata(providers) {
  if (isIsolationMode() || !isProviderEnabled('antigravity', providers)) return;
  await discoverAntigravityModels().catch(() => {});
}

// An import must not launch provider CLIs or contact model catalogs in an isolated run.
if (!isIsolationMode()) {
  let providers = readProviderSettings();
  if (isProviderEnabled('opencode', providers)) discoverOpenCodeModels().catch(() => {});
  prepareAntigravityMetadata(providers);
  prepareCodexMetadata(providers);
  if (isProviderEnabled('kimi', providers)) discoverKimiModels().catch(() => {});
}
