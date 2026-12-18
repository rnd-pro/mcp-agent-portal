// Hover details of a process graph node: who it is, what it does now, how long it ran or waited and what
// it cost. Only values the node carries are listed; nothing is requested from a model.

function duration(ms) {
  let value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '';
  let seconds = Math.round(value / 1000);
  if (seconds < 60) return `${seconds}s`;
  let minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function count(value) {
  return Number.isFinite(Number(value)) ? Number(value).toLocaleString('en-US') : null;
}

/**
 * @param {{params?: object, state?: {status?: string}}} node a process graph model node
 * @returns {string[]}
 */
export function nodeDetailLines(node) {
  let params = node?.params ?? {};
  let lines = [];
  let role = [params.agent, params.role].filter(Boolean).join(' / ');
  if (role) lines.push(`Agent: ${role}`);
  let model = [params.model, params.reasoningEffort].filter(Boolean).join(' · ');
  if (model || params.resource_group) lines.push(`Model: ${model || params.resource_group}`);
  if (node?.state?.status) lines.push(`State: ${node.state.status}`);
  if (params.waitingReason) lines.push(`Waiting: ${params.waitingReason}`);
  if (params.waitingReason) lines.push('Waiting: ' + params.waitingReason);
  let operation = params.currentOperation ?? params.latestTool;
  if (operation) lines.push(`Operation: ${operation}`);
  let worked = duration(params.totalElapsedMs);
  if (worked) lines.push(`Working: ${worked}`);
  let waited = duration(params.waitingMs);
  if (waited) lines.push(`Waiting for: ${waited}`);
  if (params.modelCalls != null) lines.push(`Model calls: ${count(params.modelCalls)}`);
  let tokens = params.tokens;
  if (tokens) {
    lines.push(`Tokens in/out/cached: ${count(tokens.input) ?? '-'} / ${count(tokens.output) ?? '-'} / ${count(tokens.cached) ?? '-'}`);
  }
  if (params.toolCount) lines.push(`Tool calls: ${count(params.toolCount)}`);
  return lines;
}
