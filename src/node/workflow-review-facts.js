/**
 * Project review signals without exposing worker answers to the inspector.
 * @param {object} card
 * @param {object} options
 * @returns {object[]}
 */
export function projectReviewFacts(card, { verdictOf, requestOf, scopeRevision }) {
  let tracker = card.metadata?.tracker;
  let revision = tracker?.workRevision ?? tracker?.revision ?? null;
  let scope = scopeRevision(card);
  let runs = (Array.isArray(card.runs) ? card.runs : [])
    .filter(run => run.inputRevision == null || revision === null || run.inputRevision === revision)
    .slice().sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
  let entries = [];
  let stageReviews = [];
  let executions = [];
  let executionRevision = null;
  for (let run of runs) {
    let stage = run.roleRouting?.stage ?? run.routing?.stage;
    if (stage === 'execute') {
      executionRevision = run.verification?.artifactRevision ?? null;
      entries.push({ stage, artifact: executionRevision, at: run.startedAt ?? 0 });
      executions.push({ at: run.startedAt ?? 0, artifact: executionRevision });
      continue;
    }
    if (run.status !== 'completed') continue;
    let at = run.completedAt ?? run.updatedAt ?? run.startedAt ?? 0;
    if (stage === 'orchestrate') {
      let request = requestOf(run);
      if (request === 'execute') entries.push({ stage, request, at });
    }
    if (stage !== 'audit' || run.readOnlyCheck?.changed === true) continue;
    let reviewed = run.auditRevision;
    if (reviewed?.scopeRevision && reviewed.scopeRevision !== scope) continue;
    if (reviewed?.artifactRevision && executionRevision
      && reviewed.artifactRevision !== executionRevision) continue;
    let verdict = verdictOf(run);
    let entry = { review: true, verdict, artifact: reviewed?.artifactRevision ?? null, at };
    entries.push(entry);
    if (verdict && reviewed?.artifactRevision) {
      stageReviews.push({ artifact: reviewed.artifactRevision, entry });
    }
  }
  projectIndependentReviews(card, { scope, entries, stageReviews, executions });
  return entries.sort((a, b) => a.at - b.at);
}

function appendIndependentReview(entry, entries, stageReviews) {
  let duplicate = entry.artifact && stageReviews.find(review =>
    review.artifact === entry.artifact && review.entry.verdict === entry.verdict);
  if (duplicate) {
    duplicate.entry.at = Math.min(duplicate.entry.at, entry.at);
    return;
  }
  entries.push(entry);
  if (entry.artifact) stageReviews.push({ artifact: entry.artifact, entry });
}

function projectIndependentReviews(card, { scope, entries, stageReviews, executions }) {
  let independent = card.metadata?.independentAudit;
  let history = (Array.isArray(card.events) ? card.events : []).flatMap(event =>
    (event.sideEffects ?? []).filter(effect => effect.type === 'independent_audit')
      .map(effect => ({ ...effect, at: event.createdAt })));
  let prior = history.filter(item => item.auditId !== independent?.id
    && item.scopeRevision === scope && ['approved', 'changes_requested'].includes(item.outcome));
  for (let item of prior) {
    let verdict = item.outcome === 'approved' ? 'pass' : 'fail';
    appendIndependentReview({
      review: true, verdict, artifact: item.artifactRevision ?? null, at: item.at,
    }, entries, stageReviews);
  }
  if (independent?.supersedes && (!prior.some(item => item.auditId === independent.supersedes)
    || (independent.attempts ?? 2) > new Set(prior.map(item => item.auditId)).size + 1)) {
    let earliest = Math.min(independent.requestedAt ?? independent.completedAt ?? 0,
      ...entries.map(entry => entry.at));
    entries.push({ review: true, verdict: null, artifact: null, at: earliest - 1 });
  }
  let reviewedExecution = executions.filter(item => item.at <= independent?.completedAt).at(-1);
  if (independent && (!independent.scopeRevision || independent.scopeRevision === scope)
    && (!reviewedExecution?.artifact || !independent.artifactRevision
      || independent.artifactRevision === reviewedExecution.artifact)) {
    let verdict = { approved: 'pass', changes_requested: 'fail' }[independent.status];
    if (verdict && independent.completedAt != null) {
      appendIndependentReview({
        review: true, verdict, artifact: independent.artifactRevision ?? null, at: independent.completedAt,
      }, entries, stageReviews);
    }
  }
}
