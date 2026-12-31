// Configuration events: what the Portal prepared and requested for a run, as chat events of class 'config'
// (never 'observed'): the run preparation (role, skills, Team Memory revisions, source, triggers, scope), the
// requested route and effort, session resume or replacement, an orchestrator turn's compaction and checkpoint
// restore, a child chat link, and a change of the chat's model settings by its user or an agent's tool call.
// Names, short revisions, counts and links only: never instruction text, skill bodies, run context or prompts.

const REVISION_LENGTH = 8;
const SETTINGS_KEYS = [
  'provider',
  'model',
  'reasoningEffort',
  'serviceTier',
  'resource_group',
];

/**
 * @param {string} sourcePath
 * @param {unknown} revision
 */
function revisionLabel(sourcePath, revision) {
  return `${sourcePath}@${String(revision ?? '').slice(0, REVISION_LENGTH)}`;
}

/**
 * @param {Record<string, unknown>|undefined} revisions
 * @param {Record<string, unknown>|undefined} previous
 */
function changedRevisions(revisions = {}, previous = {}) {
  return Object.entries(revisions ?? {})
    .filter(([sourcePath, revision]) => sourcePath in (previous ?? {}) && previous[sourcePath] !== revision)
    .map(([sourcePath, revision]) => `${revisionLabel(sourcePath, previous[sourcePath])} -> ${String(revision ?? '').slice(0, REVISION_LENGTH)}`);
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function names(value) {
  return Array.isArray(value) ? value.map(item => typeof item === 'string' ? item : item?.name ?? item?.path).filter(Boolean) : [];
}

/**
 * The run preparation of a delegation as one event.
 * @param {object} preparation the record of prepareDelegationContext (run-preparation.js)
 * @param {object|null} previous the chat's previous record
 * @param {{chatId: string, agent?: string|null}} context
 * @returns {import('./chat-event.js').ChatEventInput}
 */
export function preparationEvent(preparation, previous, { chatId, agent = null }) {
  let skills = preparation.skills ?? {};
  let mandatory = names(skills.mandatory);
  let selected = names(skills.selected);
  let optional = names(skills.optional);
  let delivered = names(skills.delivered);
  let reasons = (Array.isArray(skills.reasons) ? skills.reasons : []).map(item => `${item.name} (${item.source}): ${item.reason}`);
  let scope = preparation.scope ?? null;
  let tools = scope?.tools ?? null;
  return {
    key: `prep:${chatId}:${preparation.at ?? 0}:${preparation.contextRevision ?? ''}`,
    class: 'config',
    kind: 'context',
    type: 'run_preparation',
    source: 'portal',
    agent: preparation.role ?? agent,
    summary: `Role ${preparation.role ?? 'default'}${preparation.stage ? `, stage ${preparation.stage}` : ''}: ${mandatory.length} mandatory, ${selected.length} selected, ${delivered.length} delivered, ${optional.length} optional skills; source ${preparation.source ?? 'none'}`,
    status: preparation.refusal ? 'refused' : null,
    details: {
      role: preparation.role ?? null,
      stage: preparation.stage ?? null,
      contextRevision: preparation.contextRevision ? String(preparation.contextRevision).slice(0, REVISION_LENGTH) : null,
      instructionSource: preparation.source ?? null,
      triggers: names(preparation.triggers),
      mandatorySkills: mandatory,
      selectedSkills: selected,
      deliveredSkills: delivered,
      skillReasons: reasons,
      emptySkillReason: skills.emptyReason ?? null,
      optionalSkills: optional.length,
      optionalSkillNames: optional,
      revisions: Object.entries(preparation.revisions ?? {}).map(([sourcePath, revision]) => revisionLabel(sourcePath, revision)),
      changedRevisions: changedRevisions(preparation.revisions, previous?.revisions),
      teamInstructions: names(preparation.teamInstructions),
      contextsLoaded: names(preparation.contexts?.loaded),
      contextsLinked: names(preparation.contexts?.linked),
      scope: scope ? `${scope.enforced ? 'enforced' : 'not enforced'}, ${scope.taskFiles ?? 0} task files, ${scope.allowFiles ?? 0} files and ${scope.allowFolders ?? 0} folders allowed, ${scope.denied ?? 0} denied${scope.readOnly ? ', read-only' : ''}` : null,
      callableTools: tools?.providers?.map(item => `${item.provider}: ${item.callable.join(', ') || 'none'}`) ?? [],
      refusedTools: tools?.providers?.flatMap(item => item.refused.map(group => `${item.provider}: ${group.count} by ${group.layer}, ${group.reason}`)) ?? [],
      toolWarnings: tools?.warnings?.map(warning => `${warning.code}: ${warning.name}${warning.layer ? ` (${warning.layer})` : ''}`) ?? [],
      readableFolders: names(scope?.folders),
      refusal: preparation.refusal?.reason ?? null,
      preparationMs: preparation.cost?.ms ?? null,
      preparationTokens: preparation.cost?.tokens ?? null,
    },
    links: {
      chatId,
    },
  };
}

/**
 * The route and effort a delegation requests (resolved by the resource policy), before any run reports a
 * model. Effort is the requested value: Claude Code reports no effective effort.
 * @param {object} args delegate_task arguments after preparation
 * @param {{chatId: string, agent?: string|null, at?: number}} context
 * @returns {import('./chat-event.js').ChatEventInput}
 */
export function routeRequestEvent(args, { chatId, agent = null, at = Date.now() }) {
  let route = args.route ?? null;
  let effort = args.reasoningEffort ?? args.reasoning_effort ?? route?.reasoningEffort ?? null;
  let requested = route?.refused
    ? `refused (${route.reason ?? 'policy'})`
    : args.resource_group
      ? `resource group ${args.resource_group}`
      : `${route?.provider ?? args.provider ?? 'provider'}/${route?.model ?? args.model ?? 'default'}`;
  return {
    key: `route:${chatId}:${at}`,
    class: 'config',
    kind: 'route',
    type: 'route_requested',
    source: 'portal',
    agent: args.agent_slug ?? agent,
    summary: `Requested ${requested}${effort ? `, effort ${effort} (requested)` : ''}`,
    status: route?.refused ? 'refused' : null,
    details: {
      provider: route?.provider ?? args.provider ?? null,
      model: route?.model ?? args.model ?? null,
      tier: route?.tier ?? null,
      stage: route?.stage ?? args.stage ?? null,
      routeSource: route?.source ?? null,
      reason: route?.reason ?? null,
      resourceGroup: args.resource_group ?? null,
      requestedEffort: effort,
      effectiveEffort: 'not reported by the runner',
      refused: Boolean(route?.refused),
    },
    links: {
      chatId,
    },
  };
}

/**
 * Session continuity of a delegation: the chat's session resumed, or not resumed because the call overrides
 * the chat's route or the saved conversation no longer exists.
 * @param {object} args
 * @param {{chatId: string, chatSessionId?: string|null, routingOverride?: boolean, historyMissing?: boolean, at?: number}} context
 * @returns {import('./chat-event.js').ChatEventInput|null}
 */
export function sessionEvent(args, { chatId, chatSessionId = null, routingOverride = false, historyMissing = false, at = Date.now() }) {
  let resumed = Boolean(args.session_id ?? args.sessionId);
  if (!resumed && !historyMissing && !(routingOverride && chatSessionId)) return null;
  return {
    key: `session:${chatId}:${at}`,
    class: 'config',
    kind: 'resume',
    type: resumed ? 'session_resumed' : 'session_replaced',
    source: 'portal',
    summary: resumed ? 'Resuming the chat session'
      : historyMissing ? 'New session: the saved conversation no longer exists' : 'New session: the call overrides the chat route',
    details: {
      resumed,
      reason: resumed ? null : historyMissing ? 'history_missing' : 'routing_override',
    },
    links: {
      chatId,
    },
  };
}

/**
 * The end of a run whose saved conversation no longer exists, in the chat of a person.
 * @param {string} taskId
 * @param {{chatId: string}} context
 * @returns {import('./chat-event.js').ChatEventInput}
 */
export function missingConversationEvent(taskId, { chatId }) {
  return {
    key: `session-missing:${taskId}`,
    class: 'config',
    kind: 'resume',
    type: 'session_missing',
    source: 'portal',
    summary: 'The saved conversation no longer exists. Your next message starts a new one that does not know the earlier messages.',
    status: 'error',
    details: {
      resumed: false,
      reason: 'history_missing',
    },
    links: {
      chatId,
    },
  };
}

/**
 * An orchestrator turn's context: a compaction that replaced the session and a checkpoint restore.
 * @param {object|null} turnContext prepareOrchestratorTurn's record
 * @param {{chatId: string, at?: number}} context
 * @returns {import('./chat-event.js').ChatEventInput[]}
 */
export function turnContextEvents(turnContext, { chatId, at = Date.now() }) {
  if (!turnContext) return [];
  let events = [];
  if (turnContext.compacted) {
    events.push({
      key: `turn-compaction:${chatId}:${at}`,
      class: 'config',
      kind: 'compaction',
      type: 'session_compacted',
      source: 'portal',
      summary: `New session: the context reached its compaction threshold of ${turnContext.budget?.tokens ?? '?'} tokens`,
      details: {
        reason: turnContext.compacted.reason ?? null,
        historyTokens: turnContext.compacted.historyTokens ?? null,
        budgetTokens: turnContext.budget?.tokens ?? null,
        budgetSource: turnContext.budget?.source ?? null,
        scope: turnContext.scope ?? null,
      },
      links: {
        chatId,
      },
    });
  }
  if (turnContext.restored) {
    events.push({
      key: `turn-restore:${chatId}:${at}`,
      class: 'config',
      kind: 'resume',
      type: 'checkpoint_restored',
      source: 'portal',
      summary: `Checkpoint restored into the turn (${turnContext.tokens?.checkpoint ?? 0} tokens)`,
      details: {
        scope: turnContext.scope ?? null,
        checkpointTokens: turnContext.tokens?.checkpoint ?? 0,
        turnTokens: turnContext.tokens?.turn ?? 0,
        replayed: turnContext.replayed ?? null,
        rebuilt: Boolean(turnContext.rebuilt),
      },
      links: {
        chatId,
      },
    });
  }
  return events;
}

/**
 * The parent chat's link to a child chat a delegation created; the same key is updated with the child's
 * status when its run ends.
 * @param {{id: string, name?: string, agent?: string|null, parentChatId?: string|null}} child
 * @param {string|null} [status]
 * @returns {import('./chat-event.js').ChatEventInput}
 */
export function delegationEvent(child, status = 'started') {
  return {
    key: `delegation:${child.id}`,
    class: 'config',
    kind: 'delegation',
    type: 'child_chat',
    source: 'portal',
    agent: child.agent ?? null,
    summary: `Delegated to ${child.agent ?? 'an agent'}: ${child.name ?? 'child chat'}`,
    status,
    details: {
      agent: child.agent ?? null,
      childChat: child.name ?? null,
    },
    links: {
      chatId: child.id,
      parentChatId: child.parentChatId ?? null,
    },
  };
}

/**
 * A change of the chat's model settings by its user, or by an agent through a Portal tool (`actor`). Returns
 * null when nothing route-related changed.
 * @param {object} previous chat metadata before the change
 * @param {object} updates the accepted updates
 * @param {{chatId: string, at?: number, source?: string, actor?: string|null}} context
 * @returns {import('./chat-event.js').ChatEventInput|null}
 */
export function chatSettingsEvent(previous, updates, { chatId, at = Date.now(), source = 'owner', actor = null }) {
  let changed = SETTINGS_KEYS.filter(key => key in updates
    && !(typeof updates[key] === 'string' && updates[key].includes('{{'))
    && (updates[key] ?? null) !== (previous?.[key] ?? null));
  if (!changed.length) return null;
  let details = {};
  for (let key of changed) {
    details[`${key}Previous`] = previous?.[key] ?? null;
    details[key] = updates[key] ?? null;
  }
  details.sessionResumed = Boolean(previous?.sessionId);
  if (actor) details.actor = actor;
  return {
    key: `settings:${chatId}:${at}`,
    class: 'config',
    kind: 'model',
    type: 'model_selected',
    source,
    summary: changed.map(key => `${key}: ${previous?.[key] ?? 'default'} -> ${updates[key] ?? 'default'}`).join(', '),
    details,
    links: {
      chatId,
    },
  };
}

/**
 * Update a chat's metadata and record a change of its model settings in the chat: the owner's change, or an
 * agent's through a Portal tool when `actor` names it.
 * @param {object} stateGraph
 * @param {string} chatId
 * @param {object} updates
 * @param {string} commitSource the state graph commit source
 * @param {string|null} [actor] the agent role whose tool call changes the chat
 */
export function updateChatSettings(stateGraph, chatId, updates, commitSource, actor = null) {
  if (!Object.keys(updates).length) return;
  let previous = stateGraph.get(`chats/${chatId}`) || null;
  stateGraph.updateChat(chatId, updates, commitSource);
  let event = previous ? chatSettingsEvent(previous, updates, {
    chatId,
    source: actor ? 'portal' : 'owner',
    actor,
  }) : null;
  if (event) stateGraph.appendChatEvent(chatId, event);
}

/**
 * Append a delegation's configuration events: the child chat link in the parent, then in the run's chat the
 * preparation, the requested route, the session decision and the orchestrator turn's context.
 * @param {object} stateGraph
 * @param {object} options
 * @param {string|null} options.chatId the run's chat
 * @param {object} options.args delegate_task arguments after preparation
 * @param {object|null} options.preparation
 * @param {object|null} options.previousPreparation
 * @param {object|null} options.turnContext
 * @param {object|null} options.createdChat a child chat this delegation created
 * @param {string|null} options.parentChatId
 * @param {string|null} options.chatSessionId the chat's session before this call
 * @param {boolean} options.routingOverride
 */
export function appendRunConfigurationEvents(stateGraph, {
  chatId,
  args,
  preparation,
  previousPreparation,
  turnContext,
  createdChat,
  parentChatId,
  chatSessionId,
  routingOverride,
  historyMissing,
}) {
  if (createdChat?.id && parentChatId) {
    stateGraph.appendChatEvent(parentChatId, delegationEvent({
      ...createdChat,
      parentChatId,
    }));
  }
  if (!chatId) return;
  let at = preparation?.at ?? Date.now();
  let events = [
    preparation ? preparationEvent(preparation, previousPreparation, {
      chatId,
      agent: args.agent_slug ?? null,
    }) : null,
    routeRequestEvent(args, {
      chatId,
      at,
    }),
    sessionEvent(args, {
      chatId,
      chatSessionId,
      routingOverride,
      historyMissing,
      at,
    }),
    ...turnContextEvents(turnContext, {
      chatId,
      at,
    }),
  ];
  for (let event of events) {
    if (event) stateGraph.appendChatEvent(chatId, event);
  }
}
