import { isDeepStrictEqual } from 'node:util';
import {
  checkFailed, coalesceReturnEvents, normalizeWorkflowReturnEvent,
} from '../../iso/workflow-board.js';
import { technicalCheckPassed } from './audit-evidence.js';
import { scopeRevision } from './independent-audit.js';

/**
 * A check update is evidence for one completed execution. A reply or an agent claim
 * cannot acquire this binding. Keep a stale report from replacing a current one.
 * @param {object} card
 * @param {object} run
 * @param {string|null} revision
 * @param {object} checks
 * @returns {string|null}
 */
export function hostCheckRefusal(card, run, revision, checks) {
  if (!run || run.status !== 'completed' || run.cardId !== card.id || !revision || run.verification?.artifactRevision !== revision
    || (run.verification.scopeRevision && run.verification.scopeRevision !== scopeRevision(card))) {
    return 'The last completed execution does not cover the current task and artifact.';
  }
  let assigned = card.metadata.assignedCheckout;
  if (assigned && run.workingDir !== assigned.path) return 'The execution used another checkout.';
  for (let [name, check] of Object.entries(checks)) {
    if (check?.runId !== run.id || check.artifactRevision !== revision
      || (check.cardId !== undefined && check.cardId !== card.id)) {
      return 'Send checks for the same card, latest execution and current artifact.';
    }
    let failed = checkFailed(check) && check.ok !== true;
    if (!name.trim() || (!technicalCheckPassed(check) && !failed)) {
      return 'A host check needs a name and an explicit result.';
    }
  }
  return null;
}

/**
 * Preserve the other checks and retain only the names the same host verified.
 * @param {object} record
 * @param {object|null} previous
 * @param {object} principal
 * @param {object} run
 * @returns {{record: object, changed: string[]}}
 */
export function mergeHostChecks(record, previous, principal, run) {
  let proof = previous?.hostVerification;
  let artifactRevision = run.verification.artifactRevision;
  let prior = proof?.source === 'host' && proof.cardId === record.cardId && proof.author === principal.id
    && proof.runId === run.id && proof.artifactRevision === artifactRevision ? proof.checks : [];
  let names = Object.keys(record.checks);
  let changed = names.filter(key => !prior.includes(key)
    || !isDeepStrictEqual(record.checks[key], previous?.checks?.[key]));
  let checks = [...new Set([...prior, ...names])];
  return {
    changed,
    record: {
      ...record,
      checks: {
        ...previous?.checks,
        ...record.checks,
      },
      hostVerification: {
        source: 'host',
        author: principal.id,
        cardId: record.cardId,
        runId: run.id,
        artifactRevision,
        checks,
      },
      supersededExecutorRunId: run.id,
    },
  };
}

/**
 * Queue normal evidence, without speaking for the owner or moving the card.
 * Only a missing decision for this execution can be superseded by this input.
 * @param {object} card
 * @param {object} record
 * @param {string[]} changed
 * @param {object} run
 * @param {object[]} runs
 * @returns {void}
 */
export function returnHostChecks(card, record, changed, run, runs) {
  let eventId = 'host-check-' + run.id + '-' + card.version;
  let metadata = card.metadata;
  let block = metadata.orchestratorBlock;
  if (block?.cause === 'undecided' && block.code === 'missing_decision'
    && runs.some(item => item.id === block.runId && item.cardId === card.id
      && item.startedAt >= run.completedAt && item.status === 'completed')) {
    delete metadata.orchestratorBlock;
  }
  let event = normalizeWorkflowReturnEvent({
    kind: 'discovered',
    detail: 'Host verification updated (' + changed.length + ') for execution ' + run.id
      + '. Read executionEvidence.hostChecks on this card before deciding the next step.',
  }, {
    now: record.updatedAt,
    correlationId: card.id,
    raisedBy: record.updatedBy,
    runId: run.id,
    eventId,
    routed: true,
  });
  metadata.returns = coalesceReturnEvents(metadata.returns, event);
}
