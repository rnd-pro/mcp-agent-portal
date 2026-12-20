import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { prepareManagedLayout } from '../../src/node/workspace-lifecycle/managed-folders.js';
import { MANAGED_BUCKETS } from '../../src/node/workspace-lifecycle/layout.js';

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

describe('workspace lifecycle on a projects root that is a Git repository', () => {
  let base;
  let projectsRoot;

  before(() => {
    fs.mkdirSync(FIXTURE_BASE, { recursive: true });
    base = fs.mkdtempSync(path.join(FIXTURE_BASE, 'git-root-'));
    projectsRoot = path.join(base, 'projects');
    fs.mkdirSync(projectsRoot);
    git(['init', '-q', '-b', 'main'], projectsRoot);
    fs.writeFileSync(path.join(projectsRoot, '.gitignore'), 'node_modules/\n');
    fs.writeFileSync(path.join(projectsRoot, 'readme.txt'), 'shared\n');
    git(['add', '.'], projectsRoot);
    git(['commit', '-q', '--no-verify', '-m', 'base'], projectsRoot);
  });

  after(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('creates every managed bucket and excludes the managed folder through the local exclude file only', async () => {
    let gitignoreBefore = fs.readFileSync(path.join(projectsRoot, '.gitignore'), 'utf-8');
    let result = await prepareManagedLayout(projectsRoot);

    for (let bucket of Object.values(MANAGED_BUCKETS)) {
      assert.ok(fs.statSync(path.join(result.layout.root, bucket)).isDirectory(), `missing bucket ${bucket}`);
    }
    assert.equal(result.exclusion, 'local_exclude_added');
    let exclude = fs.readFileSync(path.join(projectsRoot, '.git', 'info', 'exclude'), 'utf-8');
    assert.ok(exclude.split('\n').includes('/.agent-workspaces/'));
    assert.equal(fs.readFileSync(path.join(projectsRoot, '.gitignore'), 'utf-8'), gitignoreBefore);
  });

  it('keeps generated content out of git status and does not repeat the exclude line', async () => {
    fs.writeFileSync(path.join(projectsRoot, '.agent-workspaces', 'previews', 'generated.txt'), 'x\n');
    fs.mkdirSync(path.join(projectsRoot, '.agent-workspaces', 'worktrees', 'p1', 't1'), { recursive: true });
    fs.writeFileSync(path.join(projectsRoot, '.agent-workspaces', 'worktrees', 'p1', 't1', 'f.txt'), 'y\n');

    let status = git(['status', '--porcelain', '--untracked-files=all'], projectsRoot);
    assert.equal(status, '');

    let second = await prepareManagedLayout(projectsRoot);
    assert.equal(second.exclusion, 'local_exclude_present');
    let occurrences = fs.readFileSync(path.join(projectsRoot, '.git', 'info', 'exclude'), 'utf-8')
      .split('\n').filter(line => line === '/.agent-workspaces/').length;
    assert.equal(occurrences, 1);
  });

  it('leaves the repository alone when the projects root sits inside an enclosing repository', async () => {
    let nested = path.join(projectsRoot, 'nested-projects');
    fs.mkdirSync(nested);
    let before = fs.readFileSync(path.join(projectsRoot, '.git', 'info', 'exclude'), 'utf-8');
    let result = await prepareManagedLayout(nested);
    assert.equal(result.exclusion, 'enclosing_repository');
    assert.equal(fs.readFileSync(path.join(projectsRoot, '.git', 'info', 'exclude'), 'utf-8'), before);
    assert.ok(fs.statSync(path.join(nested, '.agent-workspaces', 'trash')).isDirectory());
  });

  it('creates the layout in a plain folder that is not a repository and reports that no exclusion applies', async () => {
    let plain = path.join(base, 'plain-projects');
    fs.mkdirSync(plain);
    let previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = base;
    let result;
    try {
      result = await prepareManagedLayout(plain);
    } finally {
      if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
    }
    assert.equal(result.exclusion, 'not_repository');
    assert.ok(fs.statSync(path.join(plain, '.agent-workspaces', 'cache')).isDirectory());
  });
});
