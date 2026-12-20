import assert from 'node:assert/strict';
import { it } from 'node:test';
import { scopeRevision } from '../../src/node/owner-controls/independent-audit.js';
import { observeEvidence } from '../../src/node/observe/evidence.js';
import { cardMetrics } from '../../src/node/observe/metrics.js';

it('requires a reviewer distinct from the card workers before admitting a finding', () => {
  let card = {
    id: 'card', projectId: 'project', title: 'Task', body: 'Scope', version: 1,
    metadata: { tracker: { workRevision: 1 }, executedByAgents: ['worker'] },
  };
  card.metadata.independentAudit = {
    id: 'audit', taskId: 'review-task', reviewer: 'reviewer', readOnly: true, completedAt: 3,
    artifactRevision: 'artifact', scopeRevision: scopeRevision(card),
    findings: 'Boundary missing.\nCOMPLETION_PROOF: FAIL', status: 'changes_requested',
  };
  let run = {
    id: 'run', cardId: 'card', taskIds: ['task'], status: 'completed', inputRevision: 1,
    roleRouting: { stage: 'execute', agent: 'worker' },
    verification: { artifactRevision: 'artifact' }, completedAt: 2,
  };
  let records = {
    workflowCards: { card }, workflowRuns: { run }, tasks: { task: { projectId: 'project' } },
  };
  let graph = { get: path => path.split('/').reduce((value, part) => value?.[part], records) };
  let selection = { projectId: 'project', cardId: 'card', runId: 'run', revision: 1 };
  assert.equal(observeEvidence(graph, selection, ['runs']).classification, 'review_finding');
  assert.equal(cardMetrics(graph, 'card').review, 'changes_requested');

  card.metadata.independentAudit.reviewer = 'worker';
  assert.equal(observeEvidence(graph, selection, ['runs']).classification, 'unclassified');
  assert.equal(cardMetrics(graph, 'card').review, null);

  records.workflowRuns.previous = {
    id: 'previous', cardId: 'card', inputRevision: 0, leaseOwner: 'previous-worker',
  };
  card.metadata.independentAudit.reviewer = 'previous-worker';
  assert.equal(observeEvidence(graph, selection, ['runs']).classification, 'unclassified');
  assert.equal(cardMetrics(graph, 'card', 1).review, null);
});
