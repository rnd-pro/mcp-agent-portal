// Permission decisions of a run's tool calls as chat events. Claude Code reports a decision with every tool
// result (`tool_result_meta`, forwarded by Agent Pool as `permission`); the ones its permission mode made are
// routine and stay on the tool card, the others (a hook or rule that refused or allowed a call) become events.
// Hook lifecycle events are not read: the runner does not pass `--include-hook-events`.

/**
 * A permission decision Claude Code reported for a tool call that its permission mode did not decide: a hook
 * or rule that refused or allowed the call. The reason stays in the tool card's result.
 * @param {string} taskId
 * @param {object} data the tool result
 * @param {string|null} toolName
 * @param {{agent?: string|null, chatId?: string|null}} context
 * @param {number} ts
 * @returns {{event: import('./chat-event.js').ChatEventInput}|null}
 */
export function permissionDecisionEvent(taskId, data, toolName, context, ts) {
  let decision = data.permission?.decision ?? null;
  let decidedBy = data.permission?.source ?? null;
  if (!data.permission || (decision === 'accept' && decidedBy === 'config')) return null;
  let refused = decision !== 'accept' && decision !== 'allow';
  return {
    event: {
      key: `${taskId}|permission:${data.tool_use_id ?? data.seq}`,
      class: 'observed',
      kind: 'approval',
      type: 'decision_recorded',
      source: 'claude-code',
      taskId,
      agent: context.agent ?? null,
      ts,
      summary: `${toolName ?? 'Tool call'} ${refused ? 'refused' : 'allowed'} by ${decidedBy ?? 'a permission rule'}`,
      status: refused ? 'rejected' : 'accepted',
      details: {
        toolUseId: data.tool_use_id ?? null,
        actor: decidedBy,
      },
      links: {
        taskId,
        chatId: context.chatId ?? null,
      },
    },
  };
}
