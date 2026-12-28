// A review round on the real board: a card closes right after its approved commit, so its review often comes later.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { createReviewService } from '../../src/node/review/review-service.js';
import { HUMAN, MAIN, closeTasks, projectSplit } from './fixtures/tracker-task-board.js';

const CARD = 'provision';

afterEach(closeTasks);

function commitChange(cwd) {
  let git = (...args) => execFileSync('git', [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    ...args,
  ], {
    cwd,
    encoding: 'utf8',
  }).trim();
  let baseRef = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-qm', 'approved change');
  return {
    baseRef,
    commit: git('rev-parse', 'HEAD'),
  };
}

async function reviewOf(closed) {
  let { h } = await projectSplit();
  h.patchCard(CARD, { publication: commitChange(path.join(h.dir, 'shop')) });
  for (let id of closed) h.closeChild(id);
  let published = [];
  let review = createReviewService({
    stateGraph: h.sg,
    projectRoot: h.dir,
    board: h.service,
    publisher: {
      documentFor: () => 'test-review-log',
      publish: async ({ text }) => {
        published.push(text);
        return { status: 'published' };
      },
    },
  });
  let { id } = await review.openForCard({ cardId: CARD });
  return {
    h,
    id,
    review,
    published,
  };
}

const PLACES = {
  'an open card': {
    closed: [],
    redirect: null,
  },
  'a closed part of an open task': {
    closed: [CARD],
    redirect: `Reply on card ${MAIN} instead.`,
  },
  'a closed part of a closed task': {
    closed: [
      CARD,
      MAIN,
    ],
    redirect: 'Set the status of its tracker row to start the task again, or create a new card.',
  },
};

describe('a review round on the real board', () => {
  for (let [place, { closed, redirect }] of Object.entries(PLACES)) {
    for (let decision of [
      'approved',
      'changes_requested',
    ]) {
      it(`records and publishes ${decision} on ${place}`, async () => {
        let { h, id, review, published } = await reviewOf(closed);
        let runs = Object.keys(h.sg.get('workflowRuns')).length;
        let preview = await review.previewRound(id, { decision });
        let summary = await review.submitRound(id, { decision }, HUMAN);

        let [round] = summary.rounds;
        assert.deepEqual([round.status, round.decision, round.publication.status], ['submitted', decision, 'published']);
        assert.equal(published.length, 1);
        let comment = h.card(CARD).metadata.comments.find(item => item.id === round.delivery.commentId);
        assert.match(comment.body, /Review round 1/);
        assert.equal(comment.kind, redirect ? 'comment' : 'reply');
        for (let text of [
          preview.section,
          published[0],
        ]) {
          assert.equal(text.includes(`card ${CARD} is closed`), Boolean(redirect));
          assert.equal(text.includes(redirect ?? 'instead.'), Boolean(redirect) && decision === 'changes_requested');
        }
        if (!redirect) return;
        assert.deepEqual(h.card(CARD).metadata.returns ?? [], [], 'the round is no news on the closed card');
        assert.equal(Object.keys(h.sg.get('workflowRuns')).length, runs);
        let reply = h.service.replyToCard({
          cardId: CARD,
          body: 'Change it.',
        }, HUMAN);
        assert.deepEqual([reply.ok, reply.reason], [false, 'card_closed'], 'an ordinary reply stays refused');
      });
    }
  }
});
