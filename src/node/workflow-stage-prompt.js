/**
 * @param {{cardId: string, runId: string}} context
 * @returns {string}
 */
export function requestStagePrompt({ cardId, runId }) {
  return '- Request your own handoff with workflow_board action=request_stage. '
    + 'Use action, cardId, runId, stage and plan, with optional testingMode. Omit boardId. '
    + 'Use neutral, none or required to set or revise the task decision. '
    + 'Omit testingMode to preserve it. '
    + 'Choose execute or audit for stage and supply the complete plan (up to 8000 characters).\n'
    + JSON.stringify({ action: 'request_stage', cardId, runId, stage: 'execute', plan: '<complete plan>' });
}

export const VERIFICATION_PLAN = 'In the plan, cite relevant results with their revision and scope. '
  + 'For outstanding checks, say who will verify what and when.';

// Every execute run gets these, also a continuation that no orchestrator turn precedes.
export const EXECUTOR_SAFETY_BLOCK = [
  'Safety rules of every execute run:',
  '- Stop, restart or signal only a process this run started, by the PID you recorded. If a port is busy, use a free one.',
  '- For read-only observation use only sources allowed by the project Working Profile, Agent Permissions and active tools. '
    + 'Run tests and active probes only through project test scripts or isolated setup, never against a live app, real user settings or live data.',
  '- Reuse applicable results. Diagnose failures before retrying. Respect refusals and report the remaining gap to the orchestrator.',
  '- Do not commit, push, merge or publish unless this task assigns it to you.',
].join('\n');

// Worktree runs only: what Git ignores goes with the worktree.
export const OUTPUT_FILES_RULE = 'Output files: if a result of this task is a file Git ignores, name it in your final answer '
  + 'on its own line `OUTPUT_FILE: <path relative to the worktree>`, one line per file and not in a code '
  + 'block, also files of earlier runs that still count. The host gives them to the audit and keeps them after it passed. '
  + 'It deletes every other ignored file with the worktree, also one your answer mentions. '
  + 'Links, folders, hidden files, files over 64 MB, and files with keys or secrets are not accepted.';

export const OUTPUT_FILES_PLAN_RULE = '- A card runs in its own worktree, which is removed after the audit. If a card must '
  + 'hand over files Git ignores, such as reports or data for a later card, say in its plan which files it delivers. '
  + 'The executor names each on an `OUTPUT_FILE: <relative path>` line, the audit reviews them, and the host keeps them '
  + 'where the cards of the same task can read them. Do not plan writes to a folder outside the worktree.';

export const TESTING_MODES = Object.freeze(['neutral', 'none', 'required']);

/**
 * @param {'neutral'|'none'|'required'} [mode]
 * @returns {string}
 */
export function testingDecisionBlock(mode = 'neutral') {
  if (mode === 'none') {
    return '- Testing decision: no tests. Do not run or add tests or treat their absence as a failure. '
      + 'Review source and existing evidence. '
      + 'Report concrete defects and real failures. '
      + 'This decision governs verification suggestions in task text. '
      + 'Owner requirements, independent audit and release safeguards still apply.';
  }
  if (mode === 'required') {
    return '- Testing decision: tests are required. '
      + 'Cite current evidence for this revision and run only missing checks within your authority. '
      + 'Distinguish prior results from checks you ran. Report commands and gaps. Count checks broken by this change as failures.';
  }
  return '- Testing decision: the orchestrator chooses verification within the owner requirements.';
}
