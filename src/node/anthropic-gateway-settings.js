import { randomBytes } from 'node:crypto';

const DEFAULT_DEEPSEEK_GATEWAY = {
  type: 'anthropic-compatible',
  baseUrl: 'https://api.deepseek.com/anthropic',
  apiKeyEnv: 'DEEPSEEK_API_KEY',
  models: ['deepseek-v4-flash', 'deepseek-v4-pro'],
};

const SUPPORTED_PROVIDERS = ['deepseek'];

function makeGatewayAuthToken() {
  return `portal-${randomBytes(24).toString('base64url')}`;
}

function withoutInlineApiKey(provider = {}) {
  let safeProvider = { ...provider };
  delete safeProvider.apiKey;
  return safeProvider;
}

function enableGateway(current) {
  return {
    ...current,
    enabled: true,
    authToken: current.authToken || process.env.ANTHROPIC_GATEWAY_AUTH_TOKEN || makeGatewayAuthToken(),
    defaultModel: current.defaultModel || 'deepseek-v4-flash',
    plannerModel: current.plannerModel || 'deepseek-v4-pro',
    providers: {
      ...(current.providers || {}),
      deepseek: {
        ...DEFAULT_DEEPSEEK_GATEWAY,
        ...withoutInlineApiKey(current.providers?.deepseek),
      },
    },
  };
}

function disableGateway(current) {
  return { ...current, enabled: false };
}

const GATEWAY_UPDATERS = {
  enable: enableGateway,
  disable: disableGateway,
};

/**
 * Updater for the gateway config, validated before any write.
 * @param {string} action
 * @param {string} provider
 * @returns {(current: object) => object}
 */
export function gatewayUpdater(action, provider) {
  if (!Object.hasOwn(GATEWAY_UPDATERS, action)) {
    throw new Error(`Unknown gateway action "${action}". Supported: ${Object.keys(GATEWAY_UPDATERS).join(', ')}`);
  }
  if (!SUPPORTED_PROVIDERS.includes(provider)) {
    throw new Error(`Unsupported gateway provider "${provider}". Supported: ${SUPPORTED_PROVIDERS.join(', ')}`);
  }
  return GATEWAY_UPDATERS[action];
}

/**
 * Gateway settings without secrets: the token and inline API keys are reduced to presence flags.
 * @param {object} gateway
 * @returns {object}
 */
export function gatewayView(gateway = {}) {
  return {
    enabled: gateway.enabled === true,
    authTokenConfigured: Boolean(gateway.authToken || process.env.ANTHROPIC_GATEWAY_AUTH_TOKEN),
    defaultModel: gateway.defaultModel || 'deepseek-v4-flash',
    plannerModel: gateway.plannerModel || 'deepseek-v4-pro',
    providers: Object.fromEntries(Object.entries(gateway.providers || {}).map(([name, provider]) => [name, {
      type: provider.type,
      baseUrl: provider.baseUrl,
      apiKeyEnv: provider.apiKeyEnv,
      models: provider.models,
      inlineKey: Boolean(provider.apiKey),
    }])),
  };
}
