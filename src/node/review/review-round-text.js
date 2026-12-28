// Plain texts of a submitted review round: the one batch message for the card's agent (owner decision D6) and the
// round section of the review record (D3). Both name every anchor so they read on their own; neither copies code.

const DECISION_TEXT = {
  changes_requested: 'changes requested',
  approved: 'approved',
};

/**
 * @param {{ repoLabel: string, path: string, startLine: number, endLine: number, revision: string, side: string, hunkHeader?: string }} comment
 * @returns {string}
 */
export function anchorText(comment) {
  let lines = comment.startLine === comment.endLine ? `L${comment.startLine}` : `L${comment.startLine}-${comment.endLine}`;
  let side = comment.side === 'original' ? ' (base side)' : '';
  let revision = comment.revision ? ` @ ${String(comment.revision).slice(0, 10)}` : '';
  return `${comment.repoLabel}: ${comment.path} ${lines}${revision}${side}`;
}

/**
 * @param {{ viewed: number, total: number, hidden: { total: number, generated: number, dependency: number, build: number } }} coverage
 * @returns {string}
 */
export function coverageText(coverage) {
  let hidden = coverage.hidden?.total
    ? `; ${coverage.hidden.total} collapsed: ${['generated', 'dependency', 'build']
      .filter((category) => coverage.hidden[category])
      .map((category) => `${coverage.hidden[category]} ${category}`)
      .join(', ')}`
    : '';
  return `${coverage.viewed} of ${coverage.total} files viewed${hidden}`;
}

/**
 * The batch message a submitted round sends to the card (one message per round).
 * @param {object} round
 * @param {number} round.number
 * @param {string} round.decision
 * @param {Array<object>} round.findings comments of this round, with repoLabel
 * @param {Array<object>} round.resolved earlier comments resolved in this round, with repoLabel
 * @param {object} round.coverage
 * @returns {string}
 */
export function batchMessageText(round) {
  let lines = [`Review round ${round.number}: ${DECISION_TEXT[round.decision] || round.decision}.`];
  if (round.findings.length) {
    lines.push('', 'Comments:');
    round.findings.forEach((comment, index) => {
      lines.push(`${index + 1}. ${anchorText(comment)}`);
      if (comment.hunkHeader) lines.push(`   ${comment.hunkHeader}`);
      lines.push(`   ${comment.body}`);
    });
  }
  if (round.resolved.length) {
    lines.push('', 'Resolved:');
    for (let comment of round.resolved) lines.push(`- ${anchorText(comment)}: ${comment.body}`);
  }
  lines.push('', `Coverage: ${coverageText(round.coverage)}.`);
  return lines.join('\n');
}

/**
 * The marker line that opens a round section; a retry finds it and never appends the round twice.
 * @param {string} setId
 * @param {number} roundNumber
 */
export function roundMarker(setId, roundNumber) {
  return `[agent-portal review ${setId} round ${roundNumber}]`;
}

function deliveryText({ cardId, commentId, cardClosed, redirect }) {
  if (!cardId) return 'no card';
  if (!cardClosed) return `card ${cardId}, message ${commentId || '-'}`;
  let kept = `no, card ${cardId} is closed and keeps the message as comment ${commentId || '-'}`;
  return redirect ? `${kept}. ${redirect}` : kept;
}

/**
 * The section one submitted round appends to the task's review record.
 * @param {object} input
 * @param {string} input.setId
 * @param {{ id: string, title: string }|null} input.card
 * @param {object} input.round { number, decision, submittedAt, findings, resolved, coverage }
 * @param {Array<object>} input.repos { label, base, head, included: string[], excluded: Array<{ short, reason }>, nested: boolean }
 * @param {Array<{ id: string, model?: string|null, status?: string|null }>} input.runs
 * @param {{ commentId: string|null, cardId: string|null, cardClosed: boolean, redirect: string|null }} input.delivery
 * @returns {string}
 */
export function roundSectionText({ setId, card, round, repos, runs, delivery }) {
  let lines = [
    roundMarker(setId, round.number),
    `Review round ${round.number}: ${DECISION_TEXT[round.decision] || round.decision}`,
    `Task: ${card ? `${card.title} (${card.id})` : 'manual review set'}`,
    `Submitted: ${new Date(round.submittedAt).toISOString()}`,
    'Repositories:',
  ];
  for (let repo of repos) {
    lines.push(`- ${repo.nested ? 'submodule ' : ''}${repo.label}: ${String(repo.base).slice(0, 10)}..${String(repo.head).slice(0, 10)}`);
    if (repo.included.length) lines.push(`  included: ${repo.included.join(', ')}`);
    for (let excluded of repo.excluded) lines.push(`  excluded: ${excluded.short}${excluded.reason ? ` (${excluded.reason})` : ''}`);
  }
  lines.push(`Coverage: ${coverageText(round.coverage)}`);
  lines.push('Findings:');
  if (!round.findings.length) lines.push('- none');
  for (let comment of round.findings) lines.push(`- [${comment.state}] ${anchorText(comment)}: ${comment.body}`);
  if (round.resolved.length) {
    lines.push('Resolved earlier findings:');
    for (let comment of round.resolved) lines.push(`- ${anchorText(comment)} (round ${comment.round}): ${comment.body}`);
  }
  lines.push(`Delivered to the agent: ${deliveryText(delivery)}`);
  lines.push(`Runs: ${runs.length ? runs.map((item) => [item.id, item.model, item.status].filter(Boolean).join(' ')).join('; ') : 'none recorded'}`);
  if (round.number > 1) lines.push(`Previous round: ${roundMarker(setId, round.number - 1)}`);
  return `${lines.join('\n')}\n`;
}
