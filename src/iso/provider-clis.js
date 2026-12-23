/** The name of each provider's agent CLI, as Agent Pool writes it in the refusal of a missing one. */
export const PROVIDER_CLI_NAMES = {
  antigravity: 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
  kimi: 'Kimi Code',
  opencode: 'OpenCode',
};

/**
 * @param {string} provider
 * @returns {string}
 */
export function providerCliName(provider) {
  return PROVIDER_CLI_NAMES[provider] ?? provider;
}
