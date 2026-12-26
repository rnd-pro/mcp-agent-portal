/**
 * mock-settings.js - Settings, model and runtime answers of the demo, shared by the static demo (demo-routes.js)
 * and the server demo mode (src/node/server/demo-mode.js).
 */
import { instances } from './mock-data.js';

export function demoNetworkAccess() {
  return {
    lanEnabled: false,
    bindHost: '127.0.0.1',
    localUrl: null,
    lanUrls: [],
    availableLanUrls: [],
    requiresApproval: false,
    demoMode: true,
  };
}

export function demoRuntimeServer() {
  return {
    uptime: 300,
    agents: 2,
    monitors: 0,
    shutdownAt: null,
    demoMode: true,
  };
}

function demoDevPlaneStatus() {
  return {
    ok: false,
    state: 'missing',
    configured: false,
    root: { source: 'demo', name: 'symbiote-dev-plane' },
    manifest: null,
    summary: {
      packageCount: 0,
      alternateSourceCount: 0,
      browserImportCount: 0,
      groups: {},
      packageIds: [],
    },
    mcp: {
      expectedServerCount: 0,
      configuredServerCount: 0,
      npmServerCount: 0,
      localServerCount: 0,
      customServerCount: 0,
      disabledServerCount: 0,
      missingServerCount: 0,
      entries: [],
      issues: [],
    },
    issues: [{
      level: 'info',
      code: 'dev-plane-demo-mode',
      message: 'Symbiote dev plane is disabled in public demo mode.',
    }],
  };
}

export function demoRuntimeSummary() {
  return {
    ok: true,
    demoMode: true,
    server: demoRuntimeServer(),
    health: {},
    runtimeStatuses: [],
    statuses: [],
    instances,
    devPlane: demoDevPlaneStatus(),
  };
}

function sanitizeDemoVoiceCommands(value) {
  if (!value || typeof value !== 'object') return {};
  let result = {};
  for (let locale of ['en', 'ru', 'es']) {
    let command = String(value[locale] || '').trim();
    if (command) result[locale] = command.slice(0, 80);
  }
  return result;
}

function sanitizeDemoVoiceCommandList(value) {
  let commands = Array.isArray(value)
    ? value
    : String(value || '').split(/[,/;=\n]+/u);
  return commands
    .map((command) => String(command || '').trim().slice(0, 80))
    .filter(Boolean)
    .slice(0, 8);
}

function sanitizeDemoVoiceActionCommands(value) {
  if (!value || typeof value !== 'object') return {};
  let result = {};
  for (let action of ['cancel', 'delete', 'off']) {
    let raw = value[action];
    if (!raw || typeof raw !== 'object') continue;
    let actionResult = {};
    for (let locale of ['en', 'ru', 'es']) {
      let commands = sanitizeDemoVoiceCommandList(raw[locale]);
      if (commands.length) actionResult[locale] = commands;
    }
    if (Object.keys(actionResult).length) result[action] = actionResult;
  }
  return result;
}

function sanitizeDemoVoiceInput(value = {}) {
  if (!value || typeof value !== 'object') return {};
  let result = {};
  if ('sendByCommandEnabled' in value) {
    result.sendByCommandEnabled = Boolean(value.sendByCommandEnabled);
  }
  if ('voiceResponseEnabled' in value) {
    result.voiceResponseEnabled = Boolean(value.voiceResponseEnabled);
  }
  let languageMode = String(value.languageMode || '').trim();
  if (['auto', 'ru', 'es', 'en'].includes(languageMode)) {
    result.languageMode = languageMode;
  }
  let sendCommands = sanitizeDemoVoiceCommands(value.sendCommands);
  if (Object.keys(sendCommands).length) result.sendCommands = sendCommands;
  let wakeCommands = sanitizeDemoVoiceCommands(value.wakeCommands);
  if (Object.keys(wakeCommands).length) result.wakeCommands = wakeCommands;
  let actionCommands = sanitizeDemoVoiceActionCommands(value.actionCommands);
  if (Object.keys(actionCommands).length) result.actionCommands = actionCommands;
  return result;
}

function sanitizeDemoSettings(updates = {}) {
  let safe = {};
  if (updates.localization && typeof updates.localization === 'object') {
    let mode = String(updates.localization.mode || '').trim();
    if (['auto', 'en', 'ru', 'es'].includes(mode)) safe.localization = { mode };
  }
  if (updates.voiceInput && typeof updates.voiceInput === 'object') {
    safe.voiceInput = sanitizeDemoVoiceInput(updates.voiceInput);
  }
  return safe;
}

export function mergeDemoSettings(current = {}, updates = {}) {
  let safe = sanitizeDemoSettings(updates);
  return {
    ...current,
    ...safe,
    localization: safe.localization || current.localization,
    voiceInput: safe.voiceInput
      ? {
          ...(current.voiceInput || {}),
          ...safe.voiceInput,
          sendCommands: safe.voiceInput.sendCommands || current.voiceInput?.sendCommands,
          wakeCommands: safe.voiceInput.wakeCommands || current.voiceInput?.wakeCommands,
          actionCommands: safe.voiceInput.actionCommands || current.voiceInput?.actionCommands,
        }
      : current.voiceInput,
  };
}

export function demoSettings(overrides = {}) {
  return {
    telegramToken: '',
    telegramChatId: '',
    mcpServers: {
      'project-graph': { command: 'npx', args: ['-y', 'project-graph-mcp'] },
      'agent-pool': { command: 'npx', args: ['-y', 'agent-pool-mcp'] },
    },
    agentPortal: {
      openLibraryPath: '/demo/open-agent-portal-library',
      teamLibraryRepo: '',
      teamLibraryBranch: 'main',
      networkAccess: { lanEnabled: false },
    },
    anthropicGateway: {
      enabled: false,
      provider: 'deepseek',
      providers: {
        deepseek: {
          type: 'anthropic-compatible',
          baseUrl: 'https://api.deepseek.com/anthropic',
          apiKeyEnv: 'DEEPSEEK_API_KEY',
          defaultModel: 'deepseek-v4-flash',
          plannerModel: 'deepseek-v4-pro',
        },
      },
    },
    ...overrides,
  };
}

export function demoModels() {
  return {
    userModels: {
      opencode: ['deepseek/deepseek-v4-pro', 'deepseek/deepseek-v4-flash'],
      antigravity: ['Gemini 3.5 Flash (Medium)', 'Gemini 3.5 Flash (High)', 'Gemini 3.1 Pro (Low)', 'Gemini 3.1 Pro (High)'],
      claude: ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
      codex: ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4-mini', 'gpt-5.3-codex-spark'],
    },
    codexModels: [
      {
        id: 'gpt-5.6-sol',
        model: 'gpt-5.6-sol',
        displayName: 'GPT-5.6-Sol',
        description: 'Latest frontier agentic coding model.',
        hidden: false,
        isDefault: true,
        supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: 'Fast responses with lighter reasoning' },
          { reasoningEffort: 'medium', description: 'Balances speed and reasoning depth for everyday tasks' },
          { reasoningEffort: 'high', description: 'Greater reasoning depth for complex problems' },
          { reasoningEffort: 'xhigh', description: 'Extra high reasoning depth for complex problems' },
          { reasoningEffort: 'max', description: 'Maximum reasoning depth for the hardest problems' },
          { reasoningEffort: 'ultra', description: 'Maximum reasoning with automatic task delegation' }
        ],
        defaultReasoningEffort: 'low',
        serviceTiers: [
          { id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' }
        ],
        defaultServiceTier: null
      },
      {
        id: 'gpt-5.6-terra',
        model: 'gpt-5.6-terra',
        displayName: 'GPT-5.6-Terra',
        description: 'Balanced agentic coding model for everyday work.',
        hidden: false,
        isDefault: false,
        supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: 'Fast responses with lighter reasoning' },
          { reasoningEffort: 'medium', description: 'Balances speed and reasoning depth for everyday tasks' },
          { reasoningEffort: 'high', description: 'Greater reasoning depth for complex problems' },
          { reasoningEffort: 'xhigh', description: 'Extra high reasoning depth for complex problems' },
          { reasoningEffort: 'max', description: 'Maximum reasoning depth for the hardest problems' },
          { reasoningEffort: 'ultra', description: 'Maximum reasoning with automatic task delegation' }
        ],
        defaultReasoningEffort: 'medium',
        serviceTiers: [
          { id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' }
        ],
        defaultServiceTier: null
      },
      {
        id: 'gpt-5.6-luna',
        model: 'gpt-5.6-luna',
        displayName: 'GPT-5.6-Luna',
        description: 'Fast and affordable agentic coding model.',
        hidden: false,
        isDefault: false,
        supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: 'Fast responses with lighter reasoning' },
          { reasoningEffort: 'medium', description: 'Balances speed and reasoning depth for everyday tasks' },
          { reasoningEffort: 'high', description: 'Greater reasoning depth for complex problems' },
          { reasoningEffort: 'xhigh', description: 'Extra high reasoning depth for complex problems' },
          { reasoningEffort: 'max', description: 'Maximum reasoning depth for the hardest problems' }
        ],
        defaultReasoningEffort: 'medium',
        serviceTiers: [
          { id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' }
        ],
        defaultServiceTier: null
      },
      {
        id: 'gpt-5.5',
        model: 'gpt-5.5',
        displayName: 'GPT-5.5',
        description: 'Frontier model for complex coding, research, and real-world work.',
        hidden: false,
        isDefault: false,
        supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: 'Fast responses with lighter reasoning' },
          { reasoningEffort: 'medium', description: 'Balances speed and reasoning depth for everyday tasks' },
          { reasoningEffort: 'high', description: 'Greater reasoning depth for complex problems' },
          { reasoningEffort: 'xhigh', description: 'Extra high reasoning depth for complex problems' }
        ],
        defaultReasoningEffort: 'medium',
        serviceTiers: [
          { id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' }
        ],
        defaultServiceTier: null
      },
      {
        id: 'gpt-5.4-mini',
        model: 'gpt-5.4-mini',
        displayName: 'GPT-5.4-Mini',
        description: 'Small, fast, and cost-efficient model for simpler coding tasks.',
        hidden: false,
        isDefault: false,
        supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: 'Fast responses with lighter reasoning' },
          { reasoningEffort: 'medium', description: 'Balances speed and reasoning depth for everyday tasks' },
          { reasoningEffort: 'high', description: 'Greater reasoning depth for complex problems' },
          { reasoningEffort: 'xhigh', description: 'Extra high reasoning depth for complex problems' }
        ],
        defaultReasoningEffort: 'medium',
        serviceTiers: [],
        defaultServiceTier: null
      },
      {
        id: 'gpt-5.3-codex-spark',
        model: 'gpt-5.3-codex-spark',
        displayName: 'GPT-5.3-Codex-Spark',
        description: 'Ultra-fast coding model.',
        hidden: false,
        isDefault: false,
        supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: 'Fast responses with lighter reasoning' },
          { reasoningEffort: 'medium', description: 'Balances speed and reasoning depth for everyday tasks' },
          { reasoningEffort: 'high', description: 'Greater reasoning depth for complex problems' },
          { reasoningEffort: 'xhigh', description: 'Extra high reasoning depth for complex problems' }
        ],
        defaultReasoningEffort: 'high',
        serviceTiers: [],
        defaultServiceTier: null
      },
      {
        id: 'codex-auto-review',
        model: 'codex-auto-review',
        displayName: 'Codex Auto Review',
        description: 'Automatic approval review model for Codex.',
        hidden: true,
        isDefault: false,
        supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: 'Fast responses with lighter reasoning' },
          { reasoningEffort: 'medium', description: 'Balances speed and reasoning depth for everyday tasks' },
          { reasoningEffort: 'high', description: 'Greater reasoning depth for complex problems' },
          { reasoningEffort: 'xhigh', description: 'Extra high reasoning depth for complex problems' }
        ],
        defaultReasoningEffort: 'medium',
        serviceTiers: [],
        defaultServiceTier: null
      }
    ].filter(m => !m.hidden),
    codexDiscovery: { status: 'ready', error: null, timestamp: Date.now() },
    defaultModels: {
      claude: [
        { id: 'default', name: 'Default', description: 'Claude Code tier default' },
        { id: 'fable', name: 'Fable alias', description: 'Claude Code alias for Claude Fable' },
        { id: 'opus', name: 'Opus alias', description: 'Claude Code alias for Claude Opus' },
        { id: 'sonnet', name: 'Sonnet alias', description: 'Claude Code alias for Claude Sonnet' },
        { id: 'haiku', name: 'Haiku alias', description: 'Claude Code alias for Claude Haiku' },
        { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', description: 'Most capable widely released Claude model' },
        { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', description: 'Opus-tier model for complex reasoning and agentic coding' },
        { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', description: 'Balanced model for coding, agents, and enterprise workflows' },
        { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', description: 'Fastest current Claude model' },
      ],
    },
    providerAuth: {
      providers: {
        opencode: {
          installed: true,
          version: '1.17.8',
          authenticated: true,
          credentialStorePresent: true,
          credentialStoreUnreadable: false,
          credentialProviders: ['deepseek'],
          environmentProviders: [],
          deepseekConfigured: true,
        },
        claude: {
          installed: true,
          version: 'Claude Code',
          authenticated: true,
          authSource: 'local-store',
          ignoredProxyEnvPresent: false,
          ignoredEnvKeys: [],
        },
      },
    },
    cliModels: [
      {
        id: 'deepseek/deepseek-v4-pro',
        name: 'DeepSeek V4 Pro',
        context: 128000,
        maxOutput: 8192,
        pricePrompt: '0.27',
        priceCompletion: '1.10',
        rawPrompt: 0.27,
        rawCompletion: 1.10,
        isTools: true,
        created: 1764547200,
      },
      {
        id: 'deepseek/deepseek-v4-flash',
        name: 'DeepSeek V4 Flash',
        context: 128000,
        maxOutput: 8192,
        pricePrompt: '0.55',
        priceCompletion: '2.19',
        rawPrompt: 0.55,
        rawCompletion: 2.19,
        isTools: true,
        created: 1764547200,
      },
      {
        id: 'Gemini 3.1 Pro (High)',
        name: 'Gemini 3.1 Pro (High)',
        context: 1000000,
        maxOutput: 65536,
        pricePrompt: '1.25',
        priceCompletion: '10.00',
        rawPrompt: 1.25,
        rawCompletion: 10,
        isVision: true,
        isTools: true,
        created: 1764547200,
      },
    ],
  };
}

/**
 * An idle machine with the given share allowed for agents.
 * @param {number} percent
 */
export function demoHost(percent) {
  let signal = (value, unit) => ({
    value,
    unit,
    source: 'demo',
    missing: null,
  });
  let slots = Math.round(8 * percent / 100);
  return {
    ok: true,
    sampledAt: Date.now(),
    host: 'demo-host',
    signals: {
      sampledAt: Date.now(),
      platform: 'linux',
      cpu: {
        count: 8,
        load1m: signal(1.6, 'load'),
        loadRatio1m: signal(0.2, 'per CPU'),
      },
      memory: {
        totalMb: signal(16384, 'MB'),
        availableMb: signal(10240, 'MB'),
        pressureLevel: signal(1, 'level'),
      },
      swap: {
        totalMb: signal(2048, 'MB'),
        usedMb: signal(0, 'MB'),
        usedRatio: signal(0, 'ratio'),
      },
      gpu: { utilizationPct: signal(4, '%') },
      disk: {
        freeMb: signal(262144, 'MB'),
        totalMb: signal(524288, 'MB'),
      },
      missing: [],
    },
    budget: {
      percent,
      mode: percent === 100 ? 'full' : 'scaled',
      limit: slots,
      available: slots,
      running: 0,
      draining: false,
    },
    capacity: {
      budget: {
        cpu: 6,
        ramMb: 12288,
        gpu: 1,
        diskMb: 252000,
      },
      free: {
        cpu: 4.4,
        ramMb: 6144,
        gpu: 1,
        diskMb: 252000,
      },
      externalCpu: 1.6,
      unknown: [],
      exclusiveHeld: {},
    },
    modes: {},
    leases: [],
    waiting: [],
    history: [],
    agents: {
      slots: 0,
      byProject: {},
      waiters: 0,
    },
  };
}

/** The demo has no installed interface themes, so the standard interface is the only one. */
export function demoInterfaceThemes() {
  return {
    themes: [],
    selection: {
      selected: null,
      selectedStatus: null,
      attempt: null,
      notice: null,
    },
    startupError: null,
  };
}
