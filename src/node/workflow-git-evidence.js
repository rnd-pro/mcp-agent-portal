// An external witness verifies original reports. The deciding turn may carry the receipt, never sign for the witness.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { checkFailed, normalizeWorkflowChecksInput } from '../iso/workflow-board.js';
import { RightRefusal } from './main-rights/rights.js';
import { hostCheckRefusal, mergeHostChecks } from './owner-controls/host-checks.js';
import { scopeRevision } from './owner-controls/independent-audit.js';
import { independentReviewer } from './workflow-commit-gate.js';

function unchanged(run, link) {
  let pin = run?.readOnlyCheck;
  return run?.status === 'completed' && run.readOnly === true && !run.diagnostic && !run.stopped && run.taskIds?.length
    && run.leaseOwner && run.roleRouting?.agent === run.leaseOwner && !pin?.files
    && run.workingDir === link.path && pin?.cwd === link.path && pin.changed === false
    && pin.before === link.baseSha && pin.after === link.baseSha;
}

/**
 * The receiver supplies every target field. No artifact or actor is selected by a claimed test result.
 * @param {object} card
 * @param {object[]} runs ordered by start
 * @returns {object|null}
 */
export function receiptTarget(card, runs) {
  let link = card.metadata.assignedCheckout;
  let { repository, number, base, at } = link.pull;
  let run = runs.findLast(item => (item.roleRouting?.stage ?? item.routing?.stage) === 'execute');
  let scope = scopeRevision(card);
  if (!unchanged(run, link) || run.cardId !== card.id || run.boardId !== card.boardId
    || !(run.startedAt >= at && run.completedAt >= run.startedAt)
    || run.verification?.scopeRevision !== scope || run.verification.artifactRevision !== link.baseSha) return null;
  return {
    type: 'portal-test-evidence-v1', repository, number, base, head: link.baseSha,
    projectId: card.projectId, boardId: card.boardId, cardId: card.id, runId: run.id, scope,
  };
}

function validSuites(suites) {
  return Array.isArray(suites) && suites.length > 0 && suites.length <= 12
    && suites.every(item => typeof item?.name === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(item.name)
      && Number.isSafeInteger(item.passed) && item.passed > 0 && item.failed === 0 && item.skipped === 0
      && Object.keys(item).length === 4)
    && new Set(suites.map(item => item.name)).size === suites.length;
}

function decodeReceipt(receipt, witness) {
  try {
    let [body, signature] = receipt.split('.');
    let bytes = Buffer.from(body, 'base64url');
    let sig = Buffer.from(signature, 'base64url');
    let key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: witness.key } });
    if (bytes.toString('base64url') !== body || sig.toString('base64url') !== signature
      || !verify(null, bytes, key, sig)) return null;
    let report = JSON.parse(bytes.toString('utf8'));
    return JSON.stringify(report) === bytes.toString('utf8') ? report : null;
  } catch {
    return null;
  }
}

function sameSession(graph, run, session) {
  let change = run.sessionChange;
  if ([run.chatId, run.sessionChatId, run.requestedSessionId, change?.actualSessionId, change?.requestedSessionId].includes(session)) return true;
  if (run.taskIds?.some(id => id === session || graph.get(`tasks/${id}`)?.sessionId === session)) return true;
  let chat = run.sessionChatId ?? run.chatId;
  return Boolean(chat && graph.readWorkingChat(chat)?.sessionId === session);
}

function verifiedTests(graph, card, runs, receipt, grant, actor, at) {
  let target = receiptTarget(card, runs);
  if (!target) throw new RightRefusal('prepare_execution', 'Complete a read-only inspection of the current PR checkout first.');
  if (!grant.witness) throw new RightRefusal('prepare_witness', 'No independent test witness is registered for this repository.');
  let report = decodeReceipt(receipt, grant.witness);
  let { author, sourceActor, session, reportSha256, verifiedAt, suites, ...binding } = report ?? {};
  let execution = runs.find(item => item.id === target.runId);
  let owners = [actor, card.metadata.assignedCheckout.pull.actor, execution.leaseOwner];
  if (!isDeepStrictEqual(binding, target) || author !== grant.witness.author
    || typeof sourceActor !== 'string' || !/^[a-z][a-z0-9-]{0,62}$/.test(sourceActor) || sourceActor === author
    || [author, sourceActor].some(name => owners.includes(name) || !independentReviewer(card, name))
    || typeof session !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(session)
    || runs.some(run => sameSession(graph, run, session))
    || !Number.isSafeInteger(verifiedAt) || verifiedAt < execution.completedAt || verifiedAt > at
    || typeof reportSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(reportSha256) || !validSuites(suites)) {
    throw new RightRefusal('prepare_receipt', 'Check the signature, independent origin, exact execution, report digest and passing suite totals.');
  }
  let receiptId = createHash('sha256').update(receipt).digest('hex');
  let tests = {
    cardId: card.id, runId: execution.id, artifactRevision: target.head, commit: target.head, status: 'passed',
    author, sourceActor, session, reportSha256, verifiedAt, suites, receiptId,
  };
  if (hostCheckRefusal(card, execution, target.head, { tests })) {
    throw new RightRefusal('prepare_execution', 'This evidence does not match the execution and checkout.');
  }
  return { execution, tests };
}

/**
 * Import the signed observation once under the actual witness and retain the importing turn separately.
 * @param {object} input
 * @returns {object} existing host check record shape
 */
export function importTests({ graph, card, runs, receipt, grant, actor, runId, at, previous }) {
  let { execution, tests } = verifiedTests(graph, card, runs, receipt, grant, actor, at);
  if (card.metadata.assignedCheckout.pull.receiptId || previous?.hostVerification || previous?.checks?.tests != null
    || Object.values(previous?.checks ?? {}).some(check => checkFailed(check) || check?.ok === false)) {
    throw new RightRefusal('prepare_conflict', 'Keep existing evidence. Resolve any failed or conflicting check before delivery.');
  }
  let input = normalizeWorkflowChecksInput({ tests }, { cardId: card.id, now: at, actor });
  let { record } = mergeHostChecks(input, previous, { id: tests.author }, execution);
  record.hostVerification.imported = { actor, runId, at, receipt, document: grant.document, revision: grant.revision };
  return record;
}

/**
 * Recheck current trust and require the reviewer to have received this exact receipt after import.
 * @param {object} input
 * @returns {void}
 */
export function checkPreparedReview({ graph, card, runs, record, proof, grant, actor }) {
  let link = card.metadata.assignedCheckout;
  let imported = record?.hostVerification?.imported;
  if (!link?.pull?.receiptId && !imported) return;
  let review = runs.find(run => run.id === proof.id);
  if (!imported || !link?.pull || proof.source !== 'board' || !unchanged(review, link)
    || review.auditRevision?.receiptId !== link.pull.receiptId || !(review.startedAt >= imported.at)
    || [imported.actor, link.pull.actor, record.hostVerification.author].includes(proof.reviewer)) {
    throw new RightRefusal('merge_audit', 'An independent board review of the imported evidence is required.');
  }
  let { tests, execution } = verifiedTests(graph, card, runs, imported.receipt, grant, actor, imported.at);
  if ([tests.sourceActor, execution.leaseOwner].includes(proof.reviewer)
    || tests.author === imported.actor || tests.sourceActor === imported.actor || tests.author !== record.hostVerification.author
    || tests.receiptId !== link.pull.receiptId || !isDeepStrictEqual(record.checks.tests, tests)) {
    throw new RightRefusal('merge_checks', 'The reviewed receipt or its authorship changed.');
  }
}
