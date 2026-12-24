import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { claimGeneration, completeClaim, readGeneration } from '../../src/node/runtime-continuity/generation.js';
import { identityChecks } from '../../src/node/runtime-continuity/identity-checks.js';

describe('the identity of a running backend', () => {
  let stateDir;
  let claim = commit => claimGeneration({
    stateDir,
    identity: {
      commit,
      version: '0.0.0-test',
      stateSchema: 1,
      releaseDir: stateDir,
    },
  });
  let failed = options => identityChecks({
    fenceCurrent: true,
    ...options,
  }).filter(check => check.state !== 'ok').map(check => check.name);

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-identity-'));
  });

  afterEach(() => {
    fs.rmSync(stateDir, {
      recursive: true,
      force: true,
    });
  });

  it('proves the ownership of a build without a commit where no commit is needed', () => {
    let identity = claim(null);
    assert.deepEqual(failed({ identity, owner: identity }), ['generation']);
    assert.deepEqual(failed({ identity, owner: identity, needsCommit: false }), []);
    assert.deepEqual(failed({ identity, owner: claim(null), needsCommit: false }), ['generation'], 'another backend owns the state');
    assert.deepEqual(failed({ identity, owner: null, needsCommit: false }), ['generation', 'schema']);
  });

  it('reads the process again after an unreadable process table, only for the current generation', () => {
    let read = claim('a'.repeat(40));
    let unread = {
      ...read,
      process: null,
    };
    fs.writeFileSync(path.join(stateDir, 'runtime-continuity', 'generation.json'), JSON.stringify(unread));
    assert.deepEqual(failed({ identity: unread, owner: readGeneration(stateDir) }), ['generation']);
    assert.equal(completeClaim(stateDir, unread, () => null), unread);
    let completed = completeClaim(stateDir, unread, () => read.process);
    assert.deepEqual(completed, read);
    assert.deepEqual(failed({ identity: completed, owner: readGeneration(stateDir) }), []);
    let next = claim('b'.repeat(40));
    assert.equal(completeClaim(stateDir, unread, () => read.process), unread);
    assert.deepEqual(readGeneration(stateDir), next);
  });
});
