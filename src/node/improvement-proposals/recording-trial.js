import { getAgentPortalConfig } from '../config-store.js';

/**
 * The trial switch: whether MAIN and project orchestrators may record proposals. Off unless the owner turned it on
 * (`agentPortal.improvementProposals.recording`); the owner's view and decisions do not depend on it.
 * @returns {boolean}
 */
export function proposalRecordingEnabled() {
  return getAgentPortalConfig().improvementProposals?.recording === true;
}

/**
 * The second switch: whether the proposals show as rows of the owner's tracker. Off unless the owner turned it on
 * (`agentPortal.improvementProposals.trackerRows.enabled`); it does not depend on the recording.
 * @returns {boolean}
 */
export function proposalRowsEnabled() {
  return getAgentPortalConfig().improvementProposals?.trackerRows?.enabled === true;
}

/**
 * The instruction of an orchestrator turn, only while the trial is on.
 * @param {{main: boolean}} turn
 * @returns {string|null}
 */
export function proposalRecordingPrompt({ main }) {
  if (!proposalRecordingEnabled()) return null;
  return [
    'Improvement proposals (trial): when normal work shows a concrete problem or a successful pattern, record it as soon as you notice it.',
    'First call workflow_board action=list_proposals. For a finding already listed, call record_proposal with proposal={itemId, evidence} only.',
    'Otherwise call record_proposal with proposal={kind: problem|pattern, finding, proposedChange, expectedBenefit, acceptanceCriteria: [], evidence: [{type: card|run|task|commit|url, ref, note}]}. Correct an open item with revise_proposal and proposal={itemId, revision, changed fields}.',
    main ? 'Name its projectId. A project orchestrator\'s reflection notes are evidence too: {type: reflection, ref: <projectId>}.' : null,
    'Do no extra work, checks or turns for proposals. The owner decides on them.',
  ].filter(Boolean).join(' ');
}
