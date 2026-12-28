// Comments on uncommitted changes follow the working file: they move with lines inserted above them, become outdated
// when their own lines change, and orphaned when the file is no longer changed. Before this, a working-tree comment
// kept its first line numbers whatever happened to the file.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { findExcerptLine } from '../../src/node/review/review-anchors.js';
import { createReviewService } from '../../src/node/review/review-service.js';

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

function lines(count, change = {}) {
  return `${Array.from({ length: count }, (_, index) => change[index + 1] ?? `line ${index + 1}`).join('\n')}\n`;
}

// Plumbing commits keep the developer's hooks and settings out of the fixture.
function commit(root, message, { first = false } = {}) {
  git(root, 'add', '-A');
  let tree = git(root, 'write-tree');
  let parents = first ? [] : [
    '-p',
    git(root, 'rev-parse', 'HEAD'),
  ];
  let sha = git(root, 'commit-tree', tree, ...parents, '-m', message);
  git(root, 'update-ref', 'HEAD', sha);
  return sha;
}

describe('excerpt lookup', () => {
  let excerpt = {
    before: [
      'a',
      'b',
    ],
    lines: ['}'],
    after: ['c'],
  };

  it('finds the anchored lines only with their context, nearest to the old line', () => {
    let text = ['}', 'a', 'b', '}', 'c', 'x', 'a', 'b', '}', 'c'].join('\n');
    assert.equal(findExcerptLine(text, excerpt, 4), 4);
    assert.equal(findExcerptLine(text, excerpt, 9), 9);
    assert.equal(findExcerptLine(['a', 'b', '}', 'changed'].join('\n'), excerpt, 3), null);
    assert.equal(findExcerptLine(null, excerpt, 3), null);
  });
});

describe('comments on uncommitted changes', () => {
  let root;
  let file;
  let service;
  let setId;
  let comments = async () => Object.fromEntries((await service.describe(setId)).comments.map((comment) => [comment.body, comment]));

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-review-worktree-'));
    file = path.join(root, 'src/a.js');
    git(root, 'init', '-q', '-b', 'main');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines(30));
    fs.writeFileSync(path.join(root, 'src/b.js'), lines(5));
    let base = commit(root, 'base', { first: true });
    fs.writeFileSync(path.join(root, 'src/b.js'), lines(5, { 2: 'committed change' }));
    let head = commit(root, 'task');
    let state = {};
    service = createReviewService({
      stateGraph: {
        get: (p) => p.split('/').reduce((node, key) => node?.[key], state),
        commit: (ops) => {
          for (let op of ops) {
            let [folder, key] = op.path.split('/');
            state[folder] ??= {};
            state[folder][key] = structuredClone(op.value);
          }
        },
        getProjectHistory: () => [
          {
            id: 'project-1',
            path: root,
          },
        ],
      },
      projectRoot: root,
      board: {
        closedCardRefusal: () => null,
        addCardComment: () => assert.fail('an open card gets a reply'),
        replyToCard: () => ({
          ok: true,
          comment: { id: 'reply-1' },
        }),
      },
      publisher: {
        documentFor: () => null,
        publish: async () => ({ status: 'not_published' }),
      },
    });
    setId = (await service.createManual({
      projectId: 'project-1',
      base,
      head,
    })).id;
    fs.writeFileSync(file, lines(30, { 3: 'uncommitted change' }));
    for (let [startLine, body] of [
      [10, 'moves'],
      [20, 'rewritten'],
      [3, 'original side'],
    ]) {
      await service.addComment(setId, {
        entry: 'worktree',
        path: 'src/a.js',
        side: body === 'original side' ? 'original' : 'modified',
        startLine,
        body,
      });
    }
  });

  after(() => {
    fs.rmSync(root, {
      recursive: true,
      force: true,
    });
  });

  it('keeps a comment on its lines while the file is unchanged', async () => {
    let byBody = await comments();
    assert.equal(byBody.moves.startLine, 10);
    assert.equal(byBody.moves.state, 'open');
  });

  it('moves a comment with lines inserted above it and outdates one whose lines changed', async () => {
    let text = lines(30, {
      3: 'uncommitted change',
      20: 'line 20 rewritten',
    });
    fs.writeFileSync(file, `added 1\nadded 2\n${text}`);
    let byBody = await comments();
    assert.equal(byBody.moves.state, 'open');
    assert.equal(byBody.moves.startLine, 12);
    assert.equal(byBody.moves.endLine, 12);
    assert.equal(byBody.rewritten.state, 'outdated');
    assert.equal(byBody['original side'].state, 'open');
    assert.equal(byBody['original side'].startLine, 3);
    let diff = await service.readDiff(setId, {
      entry: 'worktree',
      path: 'src/a.js',
    });
    assert.equal(diff.comments.find((comment) => comment.body === 'moves').startLine, 12);
  });

  it('sends the moved line in the round message', async () => {
    let preview = await service.previewRound(setId, { decision: 'changes_requested' });
    assert.match(preview.message, /src\/a\.js L12\b/);
    assert.doesNotMatch(preview.message, /src\/a\.js L10\b/);
  });

  it('orphans an open comment when its file is no longer changed', async () => {
    fs.writeFileSync(file, lines(30));
    let byBody = await comments();
    assert.equal(byBody.moves.state, 'orphaned');
    assert.equal(byBody.rewritten.state, 'outdated');
  });
});
