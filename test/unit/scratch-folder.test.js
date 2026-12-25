import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { makeScratchFolder } from '../../src/node/scratch-folder.js';

describe('temporary folders with an owner', () => {
  let prefix = 'scratch-example-';
  let gone = execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).trim();
  let day = new Date(Date.now() - 24 * 3600_000);
  let before;
  let temp;

  beforeEach(() => {
    before = process.env.TMPDIR;
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-folder-test-'));
    process.env.TMPDIR = temp;
  });

  afterEach(() => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    fs.rmSync(temp, { recursive: true, force: true });
  });

  function oldFolder(name) {
    let dir = path.join(temp, name);
    fs.mkdirSync(dir);
    fs.utimesSync(dir, day, day);
    return dir;
  }

  it('removes an old folder of an ended owner, but no link with such a name', async () => {
    let left = oldFolder(`${prefix}${gone}-left`);
    let target = oldFolder('target');
    let link = path.join(temp, `${prefix}${gone}-link`);
    fs.symlinkSync(target, link);
    fs.lutimesSync(link, day, day);
    let made = await makeScratchFolder(prefix);
    assert.equal(path.basename(made).startsWith(`${prefix}${process.pid}-`), true);
    assert.equal(fs.existsSync(left), false);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.existsSync(target), true);
  });

  it('keeps a folder whose name holds no possible process id', async () => {
    let kept = ['0', '99999999999999'].map(pid => oldFolder(`${prefix}${pid}-kept`));
    await makeScratchFolder(prefix);
    assert.deepEqual(kept.map(dir => fs.existsSync(dir)), [true, true]);
  });
});
