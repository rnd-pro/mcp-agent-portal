// Which run limits apply on each launch path: the stage a path resolves its route for, the soft and hard
// limit of that stage and the layer that set them. Both limits count from the agent process start; a wait
// for capacity before it (the board queue, Agent Pool's admission queue, a consultation waiting to start)
// is not part of them. The soft limit is an inactivity limit: with no output for that long the caller gets
// the partial answer and the run goes on; the hard limit is an inactivity limit too (no output for that long
// stops the run), and a run that still progresses stops at its ceiling, the hard limit times the multiplier.

// Launch paths and the stage each resolves its route for, in the order the editor lists them.
export const LAUNCH_PATHS = Object.freeze([
  {
    path: 'board_context',
    stage: 'context',
    board: true,
  },
  {
    path: 'board_scope',
    stage: 'scope',
    board: true,
  },
  {
    path: 'project_orchestrator_turn',
    stage: 'orchestrate',
    board: true,
  },
  {
    path: 'board_execute',
    stage: 'execute',
    board: true,
  },
  {
    path: 'board_audit',
    stage: 'audit',
    board: true,
  },
  {
    path: 'board_publish',
    stage: 'publish',
    board: true,
  },
  {
    path: 'chat_delegation',
    stage: 'delegate',
  },
  {
    path: 'direct_chat_adapter',
    stage: 'chat',
  },
  {
    path: 'peer_consultation',
    stage: 'consult',
  },
  {
    path: 'schedule',
    stage: 'schedule',
  },
  {
    path: 'pipeline_step',
    stage: 'pipeline',
  },
]);

/** The stages the board starts, the only ones a standing approval of a role can apply to. */
export const BOARD_STAGES = LAUNCH_PATHS.filter(item => item.board).map(item => item.stage);

/**
 * @param {Array<{stage: string, softSeconds: number|null, hardSeconds: number|null, sources?: Record<string, string>, deterministic?: boolean}>} stageRows
 *   the preview rows of each stage (policy-editor.js)
 * @returns {Array<{path: string, stage: string, softSeconds: number|null, hardSeconds: number|null, source: string, countsFrom: string}>}
 */
export function runLimitMap(stageRows) {
  let byStage = new Map(stageRows.map(row => [
    row.stage,
    row,
  ]));
  return LAUNCH_PATHS.filter(item => byStage.has(item.stage)).map((item) => {
    let row = byStage.get(item.stage);
    return {
      path: item.path,
      stage: item.stage,
      softSeconds: row.softSeconds ?? null,
      hardSeconds: row.hardSeconds ?? null,
      source: row.sources?.limits ?? 'global',
      countsFrom: 'process_start',
    };
  });
}
