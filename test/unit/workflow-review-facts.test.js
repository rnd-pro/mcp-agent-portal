import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cardWorkMetrics } from '../../src/iso/workflow-card-facts.js';
import { projectReviewFacts } from '../../src/node/workflow-review-facts.js';
import { auditVerdict, nextStageRequest } from '../../src/node/workflow-run-markers.js';
import { configurePortalLocalization } from '../../web/common/localization.js';
import { fetchWorkflowCardDetail } from '../../web/services/workflow-board.js';
import { createInspectorFactRows } from '../../web/panels/WorkflowBoard/workflow-card-inspector-facts.js';

let run = (stage, at, extra = {}) => ({
  roleRouting: { stage },
  status: 'completed',
  startedAt: at,
  completedAt: at + 1,
  inputRevision: 2,
  ...extra,
});
let audit = (at, verdict, artifactRevision = 'a', scopeRevision = 'scope') => run('audit', at, {
  answer: verdict ? `COMPLETION_PROOF: ${verdict.toUpperCase()}` : '',
  auditRevision: { artifactRevision, scopeRevision },
});
let options = {
  scopeRevision: () => 'scope',
  verdictOf: item => auditVerdict(item.answer),
  requestOf: item => nextStageRequest(item.request ? `NEXT_STAGE: ${item.request}` : ''),
};
let measure = (runs, independentAudit = null, events = []) => {
  let card = { runs, events, metadata: { tracker: { revision: 2 }, independentAudit } };
  return cardWorkMetrics({ ...card, workReviewFacts: projectReviewFacts(card, options) });
};

describe('review work metrics', () => {
  it('renders review facts from the normalized inspector detail', async () => {
    let facts = [
      { review: true, verdict: 'fail', artifact: 'a', at: 1 },
      { stage: 'orchestrate', request: 'execute', at: 2 },
      { stage: 'execute', artifact: 'b', at: 3 },
      { review: true, verdict: 'pass', artifact: 'b', at: 4 },
    ];
    configurePortalLocalization({ settings: { localization: { mode: 'en' } } });
    let fetchDetail = card => fetchWorkflowCardDetail({ cardId: 'card' }, {
      fetchImpl: async () => ({ ok: true, json: async () => ({ card }) }),
    });
    let detail = await fetchDetail({ id: 'card', workReviewFacts: facts });
    assert.deepEqual(detail.workReviewFacts, facts);
    let attempts = createInspectorFactRows({ ...detail, raw: { id: 'card' } })
      .find(row => row.key === 'attempts').value;
    assert.match(attempts, /not accepted/);
    assert.match(attempts, /rework 1/i);
    let absent = await fetchDetail({ id: 'card' });
    assert.deepEqual(absent.workReviewFacts, []);
    let absentAttempts = createInspectorFactRows(absent).find(row => row.key === 'attempts').value;
    assert.match(absentAttempts, /not reviewed/i);
    assert.match(absentAttempts, /rework 0/i);
  });

  it('accepts an explicit first review and ignores a duplicate independent signature', () => {
    let metrics = measure([run('execute', 1), audit(4, 'pass')], {
      status: 'approved', artifactRevision: 'a', scopeRevision: 'scope', completedAt: 8,
    });
    assert.equal(metrics.firstPassAccepted, true);
    assert.equal(metrics.reworkCycles, 0);
    assert.equal(metrics.attempts, 2);
  });

  it('keeps a failed first review after an evidence-only recheck', () => {
    let metrics = measure([
      run('execute', 1), audit(4, 'fail'), run('orchestrate', 7, { request: 'audit' }), audit(10, 'pass'),
    ]);
    assert.equal(metrics.firstPassAccepted, false);
    assert.equal(metrics.reworkCycles, 0);
  });

  it('preserves an earlier independent rejection before a stage approval of the same artifact', () => {
    let metrics = measure([run('execute', 1), audit(10, 'pass')], {
      status: 'changes_requested', artifactRevision: 'a', scopeRevision: 'scope', completedAt: 6,
    });
    assert.equal(metrics.firstPassAccepted, false);
    assert.equal(metrics.reworkCycles, 0);
  });

  it('keeps the earliest matching verdict and counts a subsequent implementation return', () => {
    let metrics = measure([
      run('execute', 1), audit(10, 'fail'), run('orchestrate', 14, { request: 'execute' }),
      run('execute', 17, { verification: { artifactRevision: 'b' } }), audit(20, 'pass', 'b'),
    ], { status: 'changes_requested', artifactRevision: 'a', scopeRevision: 'scope', completedAt: 6 });
    assert.equal(metrics.firstPassAccepted, false);
    assert.equal(metrics.reworkCycles, 1);
  });

  it('counts a requested implementation return once despite resumed execution', () => {
    let metrics = measure([
      run('execute', 1), audit(4, 'fail'), run('orchestrate', 7, { request: 'execute' }),
      run('execute', 10, { verification: { artifactRevision: 'b' } }),
      run('execute', 13, { sessionContinuity: { resume: true } }),
      audit(16, 'pass', 'b'),
    ]);
    assert.equal(metrics.firstPassAccepted, false);
    assert.equal(metrics.reworkCycles, 1);
    assert.equal(metrics.attempts, 6);
  });

  it('does not count an execution recheck with the same artifact', () => {
    let metrics = measure([
      run('execute', 1, { verification: { artifactRevision: 'a' } }), audit(4, 'fail'),
      run('orchestrate', 7, { request: 'execute' }),
      run('execute', 10, { verification: { artifactRevision: 'a' } }), audit(14, 'pass'),
    ]);
    assert.equal(metrics.firstPassAccepted, false);
    assert.equal(metrics.reworkCycles, 0);
  });

  it('requires artifact evidence for a counted return', () => {
    let metrics = measure([
      run('execute', 1), audit(4, 'fail', null), run('orchestrate', 7, { request: 'execute' }),
      run('execute', 10, { verification: { artifactRevision: 'b' } }),
    ]);
    assert.equal(metrics.reworkCycles, 0);
  });

  it('does not infer reviews or rework from repeated execution or missing verdicts', () => {
    let metrics = measure([run('execute', 1), run('execute', 4), audit(7, null)]);
    assert.equal(metrics.firstPassAccepted, null);
    assert.equal(metrics.reworkCycles, 0);
    assert.equal(auditVerdict('COMPLETION_PROOF: PASS\nWORKFLOW_RESULT: failed'), null);
  });

  it('keeps the first outcome unknown when a completed audit has no verdict', () => {
    let metrics = measure([run('execute', 1), audit(4, null), audit(8, 'pass')]);
    assert.equal(metrics.firstPassAccepted, null);
    assert.equal(metrics.reworkCycles, 0);
  });

  it('keeps an unknown first outcome before an independent approval', () => {
    let metrics = measure([run('execute', 1), audit(4, null)], {
      status: 'approved', artifactRevision: 'a', scopeRevision: 'scope', completedAt: 10,
    });
    assert.equal(metrics.firstPassAccepted, null);
  });

  it('keeps superseded independent review unknown when its verdict is unavailable', () => {
    let metrics = measure([run('execute', 1)], {
      id: 'b', supersedes: 'a', attempts: 2, status: 'approved', artifactRevision: 'a',
      scopeRevision: 'scope', requestedAt: 10, completedAt: 15,
    });
    assert.equal(metrics.firstPassAccepted, null);
  });

  it('uses the recorded verdict of a superseded independent review', () => {
    let metrics = measure([run('execute', 1)], {
      id: 'b', supersedes: 'a', attempts: 2, status: 'approved', artifactRevision: 'a',
      scopeRevision: 'scope', requestedAt: 10, completedAt: 15,
    }, [{ createdAt: 5, sideEffects: [{
      type: 'independent_audit', auditId: 'a', outcome: 'changes_requested',
      artifactRevision: 'a', scopeRevision: 'scope',
    }] }]);
    assert.equal(metrics.firstPassAccepted, false);
    assert.equal(metrics.reworkCycles, 0);
  });

  it('keeps an incomplete independent review chain unknown', () => {
    let metrics = measure([run('execute', 1)], {
      id: 'c', supersedes: 'b', attempts: 3, status: 'approved', artifactRevision: 'a',
      scopeRevision: 'scope', requestedAt: 10, completedAt: 15,
    }, [{ createdAt: 5, sideEffects: [{
      type: 'independent_audit', auditId: 'b', outcome: 'approved',
      artifactRevision: 'a', scopeRevision: 'scope',
    }] }]);
    assert.equal(metrics.firstPassAccepted, null);
  });

  it('rejects stale input, scope, artifact and changed read-only reviews', () => {
    let metrics = measure([
      run('execute', 1, { verification: { artifactRevision: 'current' } }),
      { ...audit(4, 'pass', 'current'), inputRevision: 1 },
      audit(7, 'pass', 'current', 'old'), audit(10, 'pass', 'old'),
      { ...audit(13, 'pass', 'current'), readOnlyCheck: { changed: true } },
    ], { status: 'approved', artifactRevision: 'old', scopeRevision: 'scope', completedAt: 20 });
    assert.equal(metrics.firstPassAccepted, null);
    assert.equal(metrics.reworkCycles, 0);
  });

  it('renders first-pass failure and request count in all supported locales', () => {
    let card = {
      runs: [run('execute', 1), audit(4, 'fail'), audit(7, 'pass')],
      metadata: { tracker: { revision: 2 } },
    };
    card.workReviewFacts = projectReviewFacts(card, options);
    for (let [locale, label] of [['en', 'not accepted'], ['ru', 'не принято'], ['es', 'no aceptado']]) {
      configurePortalLocalization({ settings: { localization: { mode: locale } } });
      let value = createInspectorFactRows(card).find(row => row.key === 'attempts').value;
      assert.ok(value.includes(label));
      assert.ok(value.includes('3'));
      assert.ok(value.includes('0'));
    }
  });
});
