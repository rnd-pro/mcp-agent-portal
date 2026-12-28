import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cleanReviewedCommit, probeReleaseGate } from '../../src/node/workflow-board-probes.js';

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  let git = args => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git(['init', '-q', '-b', 'main']);
  git(['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-q', '--allow-empty', '-m', 'init']);
}

function writeFile(dir, file) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), 'x\n');
}

describe('release gate hygiene probe sees every changed file', () => {
  it('checks the entire card range even if an intermediate forbidden path was removed', async t => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-history-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    initRepo(dir);
    let git = args => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
    let base = git(['rev-parse', 'HEAD']);
    writeFile(dir, 'scratch.log');
    git(['add', 'scratch.log']);
    git(['commit', '-qm', 'first']);
    fs.unlinkSync(path.join(dir, 'scratch.log'));
    writeFile(dir, 'result.js');
    git(['add', '-A']);
    git(['commit', '-qm', 'second']);
    let head = git(['rev-parse', 'HEAD']);
    assert.equal(await cleanReviewedCommit(dir, head, base), false);
    assert.equal(await cleanReviewedCommit(dir, base, head), false);
  });

  it('lists files inside a new untracked folder and refuses private evidence folders', () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-probe-'));
    initRepo(dir);
    writeFile(dir, 'src/new/feature.js');
    writeFile(dir, 'src/ok.js');
    writeFile(dir, 'planning/evidence/run.md');
    writeFile(dir, '.private/notes.txt');

    let gate = probeReleaseGate(dir);

    assert.ok(gate.changedPaths.includes('src/new/feature.js'));
    assert.deepEqual([...gate.offenders].sort(), ['.private/notes.txt', 'planning/evidence/run.md']);
    assert.equal(gate.hygiene, false);
  });

  it('keeps a clean changeset of ordinary files free of offenders', () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-probe-'));
    initRepo(dir);
    writeFile(dir, 'src/new/feature.js');

    let gate = probeReleaseGate(dir);

    assert.deepEqual(gate.offenders, []);
    assert.equal(gate.hygiene, true);
  });
});
