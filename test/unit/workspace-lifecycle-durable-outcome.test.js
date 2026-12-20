import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isPublicationInBase } from '../../src/node/workspace-lifecycle/durable-outcome.js';

const FIXTURE_BASE = fileURLToPath(new URL('../../tmp/workspace-lifecycle-tests', import.meta.url));
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};

function git(args, cwd) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf-8' }).trim();
}

describe('workspace lifecycle durable outcome', () => {
  let repo;
  let mergedWork;
  let mergeCommit;
  let unmergedCommit;

  before(() => {
    fs.mkdirSync(FIXTURE_BASE, { recursive: true });
    repo = fs.mkdtempSync(path.join(FIXTURE_BASE, 'outcome-'));
    git(['init', '-q', '-b', 'main'], repo);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
    git(['add', '.'], repo);
    git(['commit', '-q', '--no-verify', '-m', 'base'], repo);

    git(['checkout', '-q', '-b', 'task/merged'], repo);
    fs.writeFileSync(path.join(repo, 'merged.txt'), 'merged\n');
    git(['add', '.'], repo);
    git(['commit', '-q', '--no-verify', '-m', 'merged work'], repo);
    mergedWork = git(['rev-parse', 'HEAD'], repo);
    git(['checkout', '-q', 'main'], repo);
    git(['merge', '-q', '--no-ff', '--no-verify', '-m', 'merge task', 'task/merged'], repo);
    mergeCommit = git(['rev-parse', 'HEAD'], repo);

    git(['checkout', '-q', '-b', 'task/unmerged', 'main'], repo);
    fs.writeFileSync(path.join(repo, 'unmerged.txt'), 'unmerged\n');
    git(['add', '.'], repo);
    git(['commit', '-q', '--no-verify', '-m', 'unmerged work'], repo);
    unmergedCommit = git(['rev-parse', 'HEAD'], repo);
    git(['checkout', '-q', 'main'], repo);
  });

  after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it('accepts a publication whose merge commit is already in the base branch', async () => {
    let publication = {
      branch: 'task/merged',
      baseRef: 'main',
      commit: mergedWork,
      mergeCommit,
    };
    assert.equal(await isPublicationInBase({ repoRoot: repo, publication }), true);
  });

  it('refuses a card whose work was committed on its branch but never merged', async () => {
    let publication = { branch: 'task/unmerged', baseRef: 'main', commit: unmergedCommit, mergeCommit: null };
    assert.equal(await isPublicationInBase({ repoRoot: repo, publication }), false);
  });

  it('refuses when there is no publication record for the card', async () => {
    assert.equal(await isPublicationInBase({ repoRoot: repo, publication: null }), false);
  });

  it('refuses a merge commit that is not a plain object id, so it never reaches git as an option', async () => {
    let publication = { branch: 'task/merged', baseRef: 'main', commit: null, mergeCommit: '--all' };
    assert.equal(await isPublicationInBase({ repoRoot: repo, publication }), false);
  });

  it('refuses when the repository or the base ref cannot be read', async () => {
    let publication = { branch: 'task/merged', baseRef: 'no-such-base', commit: null, mergeCommit };
    assert.equal(await isPublicationInBase({ repoRoot: repo, publication }), false);
    assert.equal(await isPublicationInBase({ repoRoot: path.join(repo, 'missing'), publication: { ...publication, baseRef: 'main' } }), false);
  });
});
