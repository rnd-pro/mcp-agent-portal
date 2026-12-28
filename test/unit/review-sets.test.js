import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createReviewRoundPublisher } from '../../src/node/review/review-publication.js';
import { roundMarker } from '../../src/node/review/review-round-text.js';
import { createReviewService } from '../../src/node/review/review-service.js';
import { createReviewRoutes } from '../../src/node/server/routes/review-routes.js';

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: GIT_ENV,
  }).trim();
}

function write(root, file, content) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

function lines(count, change = {}) {
  return `${Array.from({ length: count }, (_, index) => change[index + 1] ?? `line ${index + 1}`).join('\n')}\n`;
}

// Plumbing commits keep the developer's hooks and settings out of the fixture.
// The submodule pointer is staged only by update-index, never by `add`.
function commit(root, message, { first = false } = {}) {
  git(root, 'add', '-A', '--', '.', ':(exclude)packages/sub');
  let tree = git(root, 'write-tree');
  let parents = first ? [] : [
    '-p',
    git(root, 'rev-parse', 'HEAD'),
  ];
  let sha = git(root, 'commit-tree', tree, ...parents, '-m', message);
  git(root, 'update-ref', 'HEAD', sha);
  return sha;
}

// A project with a submodule checkout: base, three task commits (c1 to c3) and a later agent commit (c4).
function makeFixture() {
  let root = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-review-sets-'));
  let sub = path.join(root, 'packages/sub');
  fs.mkdirSync(sub, { recursive: true });
  git(sub, 'init', '-q', '-b', 'main');
  write(sub, 'lib.js', lines(5));
  let s0 = commit(sub, 'sub base', { first: true });
  write(sub, 'lib.js', lines(5, { 2: 'changed' }));
  let s1 = commit(sub, 'sub change');
  write(sub, 'extra.js', 'export {};\n');
  let s2 = commit(sub, 'sub extra');

  git(root, 'init', '-q', '-b', 'main');
  write(root, 'src/a.js', lines(30));
  write(root, 'src/b.js', lines(30));
  write(root, 'package-lock.json', '{}\n');
  let base = commit(root, 'base', { first: true });
  git(root, 'update-index', '--add', '--cacheinfo', `160000,${s0},packages/sub`);
  let tree = git(root, 'write-tree');
  base = git(root, 'commit-tree', tree, '-p', base, '-m', 'pointer');
  git(root, 'update-ref', 'HEAD', base);

  write(root, 'src/a.js', lines(30, { 5: 'first change' }));
  write(root, 'package-lock.json', '{ "lockfileVersion": 3 }\n');
  write(root, 'dist/app.min.js', 'x\n');
  let c1 = commit(root, 'c1 a and lock');
  write(root, 'src/b.js', lines(30, { 20: 'second change' }));
  git(root, 'update-index', '--cacheinfo', `160000,${s2},packages/sub`);
  let c2 = commit(root, 'c2 b and pointer');
  write(root, 'src/a.js', lines(30, {
    5: 'first change',
    25: 'unrelated change',
  }));
  write(root, 'src/c.js', 'only c3\n');
  let c3 = commit(root, 'c3 unrelated');
  write(root, 'src/b.js', lines(30, { 20: 'revised second change' }));
  let c4 = commit(root, 'c4 revision');
  git(root, 'reset', '-q', '--hard', c3);
  return {
    root,
    shas: {
      base,
      c1,
      c2,
      c3,
      c4,
      s0,
      s1,
      s2,
    },
  };
}

function fakeStateGraph(projectDir) {
  let state = {};
  return {
    state,
    get: (p) => p.split('/').reduce((node, key) => node?.[key], state),
    commit: (ops) => {
      for (let op of ops) {
        let parts = op.path.split('/');
        let node = state;
        for (let key of parts.slice(0, -1)) node = node[key] ??= {};
        node[parts.at(-1)] = structuredClone(op.value);
      }
    },
    getProjectHistory: () => [
      {
        id: 'project-1',
        path: projectDir,
      },
    ],
  };
}

function fakeRecord() {
  let record = {
    text: 'TEST review log\n',
    revision: 1,
    reachable: false,
  };
  let check = () => {
    if (!record.reachable) throw new Error('Google Workspace is not connected.');
  };
  return {
    record,
    read: async () => {
      check();
      return {
        revision: String(record.revision),
        text: record.text,
      };
    },
    write: async ({ block }) => {
      check();
      record.text += block;
      record.revision += 1;
      return { revision: String(record.revision) };
    },
  };
}

describe('review sets', () => {
  let fixture;
  let stateGraph;
  let replies;
  let doc;
  let service;
  let setId;

  before(() => {
    fixture = makeFixture();
    stateGraph = fakeStateGraph(fixture.root);
    stateGraph.state.workflowCards = {
      'card-1': {
        id: 'card-1',
        title: 'Owner run controls',
        projectId: 'project-1',
        metadata: {
          publication: {
            baseRef: fixture.shas.base,
            commit: fixture.shas.c3,
          },
        },
      },
    };
    stateGraph.state.workflowRuns = {
      'run-1': {
        id: 'run-1',
        cardId: 'card-1',
        status: 'done',
        startedAt: 1,
        routing: { model: 'model-a' },
      },
    };
    replies = [];
    doc = fakeRecord();
    service = createReviewService({
      stateGraph,
      projectRoot: fixture.root,
      board: {
        closedCardRefusal: () => null,
        addCardComment: () => assert.fail('an open card gets a reply'),
        replyToCard: (args) => {
          replies.push(args);
          return {
            ok: true,
            comment: { id: `reply-${replies.length}` },
          };
        },
      },
      publisher: {
        documentFor: () => 'test-review-log',
        ...createReviewRoundPublisher(doc),
      },
    });
  });

  after(() => {
    fs.rmSync(fixture.root, {
      recursive: true,
      force: true,
    });
  });

  let fileOf = (listing, entryId, filePath) => listing.entries.find((entry) => entry.id === entryId).files.find((file) => file.path === filePath);

  it('opens a card review with its commits and the moved submodule range nested under the pointer', async () => {
    let summary = await service.openForCard({ cardId: 'card-1' });
    setId = summary.id;
    assert.equal((await service.openForCard({ cardId: 'card-1' })).id, setId);
    let listing = await service.describe(setId);
    let [root, sub] = listing.entries;
    assert.deepEqual(root.commits.map((item) => item.sha), [
      fixture.shas.c1,
      fixture.shas.c2,
      fixture.shas.c3,
    ]);
    assert.equal(sub.id, 'sub:packages/sub');
    assert.equal(sub.available, true);
    assert.deepEqual(sub.commits.map((item) => item.sha), [
      fixture.shas.s1,
      fixture.shas.s2,
    ]);
    assert.deepEqual(sub.files.map((file) => file.path).sort(), [
      'extra.js',
      'lib.js',
    ]);
    assert.equal(fileOf(listing, 'root', 'packages/sub').hidden, null);
    assert.equal(fileOf(listing, 'root', 'package-lock.json').hidden, 'dependency');
    assert.deepEqual(root.hidden, {
      total: 2,
      generated: 0,
      dependency: 1,
      build: 1,
    });
    assert.deepEqual(fileOf(listing, 'root', 'src/a.js').touchedBy.map((item) => item.sha), [
      fixture.shas.c1,
      fixture.shas.c3,
    ]);
  });

  it('drops files only an excluded commit touches and marks mixed files with it', async () => {
    await service.setCommitIncluded(setId, {
      entry: 'root',
      sha: fixture.shas.c3,
      included: false,
      reason: 'unrelated guard',
    });
    let listing = await service.describe(setId);
    assert.equal(fileOf(listing, 'root', 'src/c.js'), undefined);
    let mixed = fileOf(listing, 'root', 'src/a.js');
    assert.deepEqual(mixed.excludedBy.map((item) => item.sha), [fixture.shas.c3]);
    let perCommit = await service.readDiff(setId, {
      entry: 'root',
      path: 'src/a.js',
      commit: fixture.shas.c3,
    });
    assert.match(perCommit.patch, /\+unrelated change/);
    assert.doesNotMatch(perCommit.patch, /\+first change/);
    let range = await service.readDiff(setId, {
      entry: 'root',
      path: 'src/a.js',
    });
    assert.equal(range.originalText, lines(30));
  });

  it('keeps Viewed by content, adds anchored comments and sends one batch for a round', async () => {
    for (let filePath of [
      'src/a.js',
      'src/b.js',
    ]) {
      await service.setViewed(setId, {
        entry: 'root',
        path: filePath,
        viewed: true,
      });
    }
    let first = await service.addComment(setId, {
      entry: 'root',
      path: 'src/a.js',
      side: 'modified',
      startLine: 10,
      endLine: 11,
      hunkHeader: '@@ -3,5 +3,5 @@',
      body: 'Name the pause branch.',
    });
    assert.deepEqual(first.excerpt.before, [
      'line 8',
      'line 9',
    ]);
    await service.addComment(setId, {
      entry: 'root',
      path: 'src/b.js',
      side: 'modified',
      startLine: 20,
      body: 'Show the suspension.',
    });
    let listing = await service.describe(setId);
    assert.equal(listing.progress.viewed, 2);
    let summary = await service.submitRound(setId, { decision: 'changes_requested' }, {});
    assert.equal(replies.length, 1);
    assert.equal(replies[0].cardId, 'card-1');
    assert.equal(replies[0].resolve, false);
    assert.match(replies[0].body, /src\/a\.js L10-11/);
    assert.match(replies[0].body, /src\/b\.js L20/);
    let round = summary.rounds[0];
    assert.equal(round.status, 'submitted');
    assert.equal(round.delivery.commentId, 'reply-1');
    assert.equal(round.publication.status, 'not_published');
    assert.equal(summary.round, 2);
  });

  it('publishes a round that was not published exactly once on retry', async () => {
    doc.record.reachable = true;
    let summary = await service.retryPublication(setId, { round: 1 });
    assert.equal(summary.rounds[0].publication.status, 'published');
    await service.retryPublication(setId, { round: 1 });
    let marker = roundMarker(setId, 1);
    assert.equal(doc.record.text.split(marker).length, 2);
    assert.match(doc.record.text, /src\/a\.js L10-11/);
    assert.match(doc.record.text, /Coverage: 2 of \d+ files viewed; 2 collapsed: 1 dependency, 1 build/);
    assert.match(doc.record.text, /Runs: run-1 model-a done/);
    assert.match(doc.record.text, /excluded: [0-9a-f]+ \(unrelated guard\)/);
  });

  it('starts the next round on a new head: only the changed file is new and loses its mark', async () => {
    stateGraph.state.workflowCards['card-1'].metadata.publication.commit = fixture.shas.c4;
    assert.equal((await service.describe(setId)).headUpdate.head, fixture.shas.c4);
    await service.setHead(setId, { head: fixture.shas.c4 });
    let listing = await service.describe(setId);
    assert.equal(listing.headUpdate, null);
    let changed = listing.entries[0].files.filter((file) => file.sinceLastReview);
    assert.deepEqual(changed.map((file) => file.path), ['src/b.js']);
    assert.equal(fileOf(listing, 'root', 'src/b.js').viewed, false);
    assert.equal(fileOf(listing, 'root', 'src/b.js').viewedStale, true);
    assert.equal(fileOf(listing, 'root', 'src/a.js').viewed, true);
    let states = Object.fromEntries(listing.comments.map((comment) => [comment.path, comment.state]));
    assert.deepEqual(states, {
      'src/a.js': 'open',
      'src/b.js': 'outdated',
    });
  });

  it('resolves comments and approves the next round below the first one', async () => {
    let listing = await service.describe(setId);
    for (let comment of listing.comments) {
      await service.resolveComment(setId, { commentId: comment.id });
    }
    let summary = await service.submitRound(setId, { decision: 'approved' }, {});
    assert.equal(replies.length, 2);
    assert.match(replies[1].body, /Resolved:/);
    assert.equal(summary.rounds[1].publication.status, 'published');
    assert.ok(doc.record.text.indexOf(roundMarker(setId, 2)) > doc.record.text.indexOf(roundMarker(setId, 1)));
    assert.match(doc.record.text, new RegExp(`Previous round: \\[agent-portal review ${setId} round 1\\]`));
  });

  it('keeps the round open when the card refuses the batch', async () => {
    let refusing = createReviewService({
      stateGraph,
      projectRoot: fixture.root,
      board: {
        closedCardRefusal: () => null,
        addCardComment: () => assert.fail('an open card gets a reply'),
        replyToCard: () => ({
          ok: false,
          error: 'forbidden',
        }),
      },
      publisher: {
        documentFor: () => null,
        publish: async () => assert.fail('nothing is published'),
      },
    });
    await assert.rejects(refusing.submitRound(setId, { decision: 'approved' }, {}), /not delivered/);
    let summary = refusing.listSets({ cardId: 'card-1' })[0];
    assert.equal(summary.rounds.at(-1).status, 'open');
  });

  it('refuses review routes to a caller who is not a person at this Portal', async () => {
    let routes = createReviewRoutes({ reviewService: service });
    let sent = {};
    let res = {
      writeHead: (status) => {
        sent.status = status;
      },
      end: (body) => {
        sent.body = JSON.parse(body);
      },
    };
    await routes['GET /api/review/sets']({
      url: '/api/review/sets',
      headers: {},
      socket: { remoteAddress: '192.0.2.10' },
    }, res);
    assert.equal(sent.status, 403);
    assert.equal(sent.body.code, 'forbidden');
  });
});
