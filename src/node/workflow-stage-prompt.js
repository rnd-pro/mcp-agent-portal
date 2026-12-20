/**
 * @param {{cardId: string, runId: string}} context
 * @returns {string}
 */
export function requestStagePrompt({ cardId, runId }) {
  return '- Request your own handoff with workflow_board action=request_stage. '
    + 'Use only action, cardId, runId, stage and plan. Omit boardId. '
    + 'Choose execute or audit for stage and supply the complete plan (up to 8000 characters).\n'
    + JSON.stringify({ action: 'request_stage', cardId, runId, stage: 'execute', plan: '<complete plan>' });
}
