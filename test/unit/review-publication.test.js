import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  PUBLICATION_STATUS,
  createReviewRoundPublisher,
  createWorkspaceReviewPublisher,
} from '../../src/node/review/review-publication.js';
import { anchorExcerpt, bestMatchLine, mapLineRange, reanchorComment } from '../../src/node/review/review-anchors.js';
import { classifyPath, countHidden, hiddenCategories } from '../../src/node/review/review-classify.js';
import { batchMessageText, coverageText, roundMarker, roundSectionText } from '../../src/node/review/review-round-text.js';

const DOC = 'test-review-log';

// An in-memory review record: a text and a revision that every append advances.
function fakeRecord({ text = 'Review log\n', reachable = true, conflicts = 0 } = {}) {
  let record = {
    text,
    revision: 1,
    reachable,
    conflicts,
    appends: 0,
  };
  return {
    record,
    read: async () => {
      if (!record.reachable) throw new Error('getaddrinfo ENOTFOUND docs.googleapis.com');
      return {
        revision: `rev-${record.revision}`,
        text: record.text,
      };
    },
    write: async ({ block, requiredRevision }) => {
      if (!record.reachable) throw new Error('getaddrinfo ENOTFOUND docs.googleapis.com');
      if (record.conflicts > 0) {
        record.conflicts -= 1;
        record.revision += 1;
        throw Object.assign(new Error('revision changed'), { reason: 'revision_mismatch' });
      }
      assert.equal(requiredRevision, `rev-${record.revision}`);
      record.text += block;
      record.revision += 1;
      record.appends += 1;
      return { revision: `rev-${record.revision}` };
    },
  };
}

function section(round) {
  return `${roundMarker('review-1', round)}\nReview round ${round}: approved\n`;
}

describe('review round publication', () => {
  it('appends a round once, and a retry after success finds its marker instead of appending again', async () => {
    let doc = fakeRecord();
    let publisher = createReviewRoundPublisher(doc);
    let first = await publisher.publish({
      documentId: DOC,
      marker: roundMarker('review-1', 1),
      text: section(1),
    });
    assert.equal(first.status, PUBLICATION_STATUS.published);
    assert.match(first.link, /\/document\/d\/test-review-log\/edit$/);
    let again = await publisher.publish({
      documentId: DOC,
      marker: roundMarker('review-1', 1),
      text: section(1),
    });
    assert.equal(again.status, PUBLICATION_STATUS.published);
    assert.equal(again.recovered, true);
    assert.equal(doc.record.appends, 1);
    assert.equal(doc.record.text.split(roundMarker('review-1', 1)).length, 2);
  });

  it('reports an unreachable record as not published, and a later attempt publishes it once', async () => {
    let doc = fakeRecord({ reachable: false });
    let publisher = createReviewRoundPublisher(doc);
    let failed = await publisher.publish({
      documentId: DOC,
      marker: roundMarker('review-1', 1),
      text: section(1),
    });
    assert.equal(failed.status, PUBLICATION_STATUS.notPublished);
    assert.equal(failed.reason, 'unreachable');
    doc.record.reachable = true;
    let retried = await publisher.publish({
      documentId: DOC,
      marker: roundMarker('review-1', 1),
      text: section(1),
    });
    assert.equal(retried.status, PUBLICATION_STATUS.published);
    assert.equal(doc.record.appends, 1);
  });

  it('re-reads once when the revision guard fails and stops after a second failure', async () => {
    let once = fakeRecord({ conflicts: 1 });
    let published = await createReviewRoundPublisher(once).publish({
      documentId: DOC,
      marker: roundMarker('review-1', 1),
      text: section(1),
    });
    assert.equal(published.status, PUBLICATION_STATUS.published);
    assert.equal(once.record.appends, 1);

    let twice = fakeRecord({ conflicts: 2 });
    let refused = await createReviewRoundPublisher(twice).publish({
      documentId: DOC,
      marker: roundMarker('review-1', 1),
      text: section(1),
    });
    assert.equal(refused.reason, 'revision_guard');
    assert.equal(twice.record.appends, 0);
  });

  it('refuses without a record or outside the allow list, before any read', async () => {
    let doc = fakeRecord();
    let reads = 0;
    let publisher = createReviewRoundPublisher({
      read: async (id) => {
        reads += 1;
        return doc.read(id);
      },
      write: doc.write,
      allows: async () => ({
        ok: false,
        message: 'not listed',
      }),
    });
    assert.equal((await publisher.publish({
      documentId: null,
      marker: 'm',
      text: 'm',
    })).reason, 'no_review_record');
    assert.equal((await publisher.publish({
      documentId: DOC,
      marker: 'm',
      text: 'm',
    })).reason, 'document_not_allowed');
    assert.equal(reads, 0);
  });

  it('uses the Workspace Docs tools of the queue connection for the configured review log', async () => {
    let calls = [];
    let text = 'Log\n';
    let revision = 'r1';
    let services = {
      get: (name) => (name === 'googleWorkspace' ? {
        client: (consumer, product) => ({
          callTool: async (tool, args) => {
            calls.push({
              consumer,
              product,
              tool,
            });
            if (tool === 'read_doc') {
              return {
                content: {
                  revisionId: revision,
                  body: {
                    content: [
                      {
                        paragraph: {
                          elements: [
                            {
                              textRun: {
                                content: text,
                              },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              };
            }
            text += args.requests[0].insertText.text;
            revision = 'r2';
            return { content: { writeControl: { requiredRevisionId: 'r2' } } };
          },
        }),
      } : null),
    };
    let config = {
      plugins: {
        'google-workspace': {
          reviewLog: { documentId: DOC },
          resultDelivery: { allow: { files: [DOC] } },
        },
      },
    };
    let publisher = createWorkspaceReviewPublisher({
      services,
      config,
    });
    assert.equal(publisher.documentFor(null), DOC);
    assert.equal(publisher.documentFor({ metadata: { reviewRecord: { documentId: 'card-doc' } } }), 'card-doc');
    let result = await publisher.publish({
      documentId: DOC,
      marker: roundMarker('review-1', 1),
      text: section(1),
    });
    assert.equal(result.status, PUBLICATION_STATUS.published);
    assert.ok(calls.every((call) => call.consumer === 'queue' && call.product === 'docs'));
    assert.deepEqual(calls.map((call) => call.tool), [
      'read_doc',
      'update_doc',
      'read_doc',
    ]);

    let offline = createWorkspaceReviewPublisher({
      services: { get: () => null },
      config,
    });
    let unreachable = await offline.publish({
      documentId: DOC,
      marker: roundMarker('review-1', 1),
      text: section(1),
    });
    assert.equal(unreachable.status, PUBLICATION_STATUS.notPublished);
  });
});

describe('review anchors, hidden files and round texts', () => {
  it('moves lines past changed blocks and marks touched lines', () => {
    let hunks = [
      {
        oldStart: 3,
        oldCount: 1,
        newStart: 3,
        newCount: 4,
      },
    ];
    assert.deepEqual(mapLineRange(hunks, 10, 11), {
      moved: true,
      startLine: 13,
      endLine: 14,
    });
    assert.equal(mapLineRange(hunks, 2, 3).moved, false);
    assert.deepEqual(mapLineRange([
      {
        oldStart: 5,
        oldCount: 0,
        newStart: 6,
        newCount: 2,
      },
    ], 5, 5), {
      moved: true,
      startLine: 5,
      endLine: 5,
    });
  });

  it('keeps an excerpt with two lines of context and suggests the nearest match for an outdated comment', () => {
    let text = 'a\nb\nc\nd\ne\nf\ng';
    assert.deepEqual(anchorExcerpt(text, 4, 4), {
      before: [
        'b',
        'c',
      ],
      lines: ['d'],
      after: [
        'e',
        'f',
      ],
    });
    assert.equal(bestMatchLine('x\nd\ny\ny\ny\nd', { lines: ['d'] }, 5), 6);
    let comment = {
      state: 'open',
      side: 'modified',
      path: 'a.js',
      blob: 'old',
      startLine: 4,
      endLine: 4,
      excerpt: anchorExcerpt(text, 4, 4),
    };
    assert.equal(reanchorComment(comment, {
      present: false,
      blob: null,
      path: 'a.js',
      hunks: null,
      text: null,
      revision: 'h',
    }).state, 'orphaned');
    let outdated = reanchorComment(comment, {
      present: true,
      blob: 'new',
      path: 'a.js',
      hunks: [
        {
          oldStart: 4,
          oldCount: 1,
          newStart: 4,
          newCount: 1,
        },
      ],
      text: 'a\nb\nc\nD\nd\nf',
      revision: 'h',
    });
    assert.equal(outdated.state, 'outdated');
    assert.equal(outdated.suggestedLine, 5);
    assert.equal(outdated.startLine, 4);
  });

  it('classifies lock files, build output and generated files, never a submodule pointer', () => {
    assert.equal(classifyPath('package-lock.json'), 'dependency');
    assert.equal(classifyPath('web/vendor/lib.js'), 'dependency');
    assert.equal(classifyPath('dist/app.min.js'), 'build');
    assert.equal(classifyPath('src/app.js'), null);
    let hidden = hiddenCategories([
      { path: 'package-lock.json' },
      { path: 'src/schema.js' },
      {
        path: 'dist',
        submodule: true,
      },
    ], new Set(['src/schema.js']));
    assert.deepEqual(countHidden(hidden.values()), {
      total: 2,
      generated: 1,
      dependency: 1,
      build: 0,
    });
    assert.equal(coverageText({
      viewed: 2,
      total: 5,
      hidden: countHidden(['dependency']),
    }), '2 of 5 files viewed; 1 collapsed: 1 dependency');
  });

  it('names every anchor in the batch message and the round section', () => {
    let findings = [
      {
        repoLabel: 'portal',
        path: 'src/a.js',
        startLine: 5,
        endLine: 6,
        revision: '0123456789abcdef',
        side: 'modified',
        hunkHeader: '@@ -1,8 +1,9 @@',
        body: 'Check the pause branch.',
        state: 'open',
      },
    ];
    let round = {
      number: 2,
      decision: 'changes_requested',
      submittedAt: Date.UTC(2026, 11, 14),
      findings,
      resolved: [],
      coverage: {
        viewed: 1,
        total: 2,
        hidden: countHidden([]),
      },
    };
    let message = batchMessageText(round);
    assert.match(message, /Review round 2: changes requested\./);
    assert.match(message, /portal: src\/a\.js L5-6 @ 0123456789/);
    let text = roundSectionText({
      setId: 'review-1',
      card: {
        id: 'card-1',
        title: 'Task',
      },
      round,
      repos: [
        {
          label: 'portal',
          base: 'aaa',
          head: 'bbb',
          included: ['bbb'],
          excluded: [
            {
              short: 'ccc',
              reason: 'unrelated',
            },
          ],
          nested: false,
        },
      ],
      runs: [
        {
          id: 'run-1',
          model: 'model-a',
          status: 'done',
        },
      ],
      delivery: {
        cardId: 'card-1',
        commentId: 'comment-1',
      },
    });
    assert.ok(text.startsWith(roundMarker('review-1', 2)));
    assert.match(text, /excluded: ccc \(unrelated\)/);
    assert.match(text, /Coverage: 1 of 2 files viewed/);
    assert.match(text, /Runs: run-1 model-a done/);
    assert.match(text, /Previous round: \[agent-portal review review-1 round 1\]/);
  });
});
