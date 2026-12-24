import { RightRefusal } from './rights.js';

/**
 * What MAIN may prepare for the owner and never apply. `ownerPath` is where the owner makes the change today.
 */
export const OWNER_SUBJECTS = Object.freeze({
  own_rights: Object.freeze({ label: 'the named rights of MAIN', ownerPath: 'a reviewed code change of the rights table; no setting changes it' }),
  audit_gate: Object.freeze({ label: 'the audit gate', ownerPath: 'the column, transition and gate settings of the workflow board' }),
  run_guard: Object.freeze({ label: 'the run guard', ownerPath: 'the stage lists of the resource policy in Settings, or a reviewed code change' }),
  permission_records: Object.freeze({ label: 'the permission records', ownerPath: 'the Agent Permissions section of the project context' }),
  resource_policy: Object.freeze({ label: 'the resource policy', ownerPath: 'the resource policy in Settings' }),
  model_group: Object.freeze({ label: 'the model group', ownerPath: 'the resource groups in Settings' }),
  approvals: Object.freeze({ label: 'the approvals', ownerPath: 'the approval settings of the card, the chat or the resource policy' }),
});

const TEXT_LIMITS = Object.freeze({
  change: 2000,
  reason: 1000,
});

function checkedText(field, value) {
  let text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > TEXT_LIMITS[field]) {
    throw new RightRefusal('invalid_value', `${field} is a text of up to ${TEXT_LIMITS[field]} characters`);
  }
  return text;
}

/**
 * Store a change MAIN may not apply as an improvement proposal for the owner. The proposal names no project and no
 * acceptance criteria, so approving it starts no task; the owner makes the change on the owner's own path.
 * @param {import('./main-rights-service.js').RightDeps} deps
 * @param {{subject?: unknown, change?: unknown, reason?: unknown}} args
 * @returns {Promise<{target: string, answer: object}>}
 */
export async function prepareForOwner({ caller, context, runtime }, { subject, change, reason }) {
  if (typeof subject !== 'string' || !Object.hasOwn(OWNER_SUBJECTS, subject)) {
    throw new RightRefusal('unknown_subject', `Unknown subject. Subjects: ${Object.keys(OWNER_SUBJECTS).join(', ')}`);
  }
  let { label, ownerPath } = OWNER_SUBJECTS[subject];
  let proposedChange = checkedText('change', change);
  let result = await runtime.recordProposal({
    kind: 'problem',
    finding: `MAIN may not change ${label} itself. Wanted: ${proposedChange}`,
    proposedChange: `${proposedChange}\n\nOnly the owner can apply this: ${ownerPath}. Approving this item changes nothing.`,
    expectedBenefit: checkedText('reason', reason),
    evidence: [
      {
        type: 'run',
        ref: caller.runId,
      },
    ],
  }, context);
  if (result.ok !== true) throw new RightRefusal(result.error, result.message);
  let { id, revision, state } = result.item;
  return {
    target: `prepare.${subject}`,
    answer: { proposalId: id, revision, state, subject, ownerPath, duplicate: Boolean(result.duplicate) },
  };
}
