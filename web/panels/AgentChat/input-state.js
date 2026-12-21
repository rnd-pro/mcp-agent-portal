import { tPortal } from '../../common/localization.js';
import { normalizeChatInputState } from 'symbiote-ui/chat/input-state.js';

export function getAgentChatInputState({
  adapter = 'pool',
  chatParams = {},
  isSubagentChat = false,
  resourceGroupRole = null,
  adapterMeta = null,
} = {}) {
  let hasGroup = Boolean(chatParams?.resource_group && chatParams.resource_group !== 'none');
  let isModelRequired = adapter === 'pool' || adapter === 'opencode';
  let hasModel = Boolean(chatParams?.model);

  // Build model info string for placeholder
  let modelInfo = '';
  if (hasGroup && adapterMeta?._resourceGroupDefaults?.groups) {
    let group = adapterMeta._resourceGroupDefaults.groups.find(g => g.name === chatParams.resource_group);
    if (group) {
      let roleKey = resourceGroupRole || (isSubagentChat ? 'subagent' : 'orchestrate');
      let roleBinding = group.roles?.[roleKey] || (roleKey === 'main' ? group.roles?.orchestrate : null) || null;
      let roleProfile = roleBinding?.profiles?.[0] || null;
      let provider = roleBinding?.provider || roleProfile?.provider || group.provider;
      let model = roleBinding?.model || roleProfile?.model || group.model;
      let shortModel = model ? model.split('/').pop() : '';
      modelInfo = shortModel ? `${provider} / ${shortModel}` : provider;
      let groupEffort = roleBinding?.reasoningEffort
        ?? roleProfile?.reasoningEffort
        ?? group.reasoningEffort
        ?? group.profiles?.[0]?.reasoningEffort;
      if (modelInfo && groupEffort) modelInfo += ` (${groupEffort})`;
    }
  } else if (chatParams?.model) {
    let shortModel = chatParams.model.split('/').pop();
    let provider = chatParams?.provider || adapter;
    modelInfo = `${provider} / ${shortModel}`;
    let chatEffort = /** @type {{reasoningEffort?: string}} */ (chatParams).reasoningEffort;
    if (chatEffort) modelInfo += ` (${chatEffort})`;
  }

  let { disabled, placeholderKey } = normalizeChatInputState({
    hasModel,
    hasGroup,
    isModelRequired,
    isSubagent: isSubagentChat,
    modelInfo,
  });

  let placeholder = tPortal(placeholderKey, {
    model: modelInfo,
  });

  return { disabled, placeholder };
}
