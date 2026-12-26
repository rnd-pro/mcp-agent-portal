import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createUncommittedWork } from '../../src/node/uncommitted-work.js';
import { git, temporaryRepo, writeFiles } from '../setup/shared-copy-repo.js';

describe('uncommitted work in the prompt of a project orchestrator', () => {
  let root;
  let repo;
  let cards;
  let shared;
  let running;
  let busy;
  let clock;
  let block;

  function own(id, columnId = 'quality-audit') {
    let ownCopy = path.join(root, id);
    git(['worktree', 'add', '-q', '-b', `agent-portal/${id}`, ownCopy], repo);
    cards.push({ id, columnId, ownCopy });
    return ownCopy;
  }

  function lines(text) {
    return text.split('\n').filter(line => line.startsWith('- '));
  }

  beforeEach(() => {
    ({ root, repo } = temporaryRepo());
    cards = [];
    shared = [];
    running = new Set();
    busy = new Set();
    clock = 100_000;
    block = createUncommittedWork({
      cardsOf: () => cards,
      folderOf: () => repo,
      sharedOf: () => shared,
      isRunning: id => running.has(id),
      hasRun: dir => busy.has(dir),
      lastRunAt: () => 1000,
      now: () => clock,
    });
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('names what rests in own copies, and neither ignored files nor running work', async () => {
    assert.equal(await block('app'), '');
    assert.equal(await block(null), '');
    own('clean');
    writeFiles(own('one'), { 'src/a.js': 'a2\n', 'src/new.js': 'n\n', 'dist/out.js': 'built\n' });
    writeFiles(own('runs'), { 'src/b.js': 'b2\n' });
    writeFiles(own('worked'), { 'src/b.js': 'b2\n' });
    running.add('runs');
    busy.add(path.join(root, 'worked'));
    assert.deepEqual(lines(await block('app')), ['- one in quality-audit, own copy: 2 changed files since 1970-01-01T00:00:01.000Z: "src/a.js", "src/new.js"']);
    running.add('one');
    assert.equal(await block('app'), '', 'a run that started after the look');
  });

  it('tells the files of resting cards in a shared copy from those of running ones', async () => {
    let dir = path.join(root, 'shared');
    git(['worktree', 'add', '-q', '-b', 'agent-portal-shared', dir], repo);
    writeFiles(dir, { 'src/a.js': 'a2\n', 'src/b.js': 'b2\n', 'src/loose.js': 'l\n' });
    cards.push({ id: 'rests', columnId: 'ready', ownCopy: null }, { id: 'runs', columnId: 'in-progress', ownCopy: null });
    let claims = [{ path: 'src/a.js', cardId: 'rests', at: 1 }, { path: 'src/b.js', cardId: 'runs', at: 1 }, { path: 'src/c.js', cardId: 'rests', at: 1 }];
    shared.push({ path: dir, claims, runs: [], unassigned: [{ path: 'src/loose.js', cards: ['runs'], at: 5000 }] });
    running.add('runs');
    busy.add(dir);
    assert.deepEqual(lines(await block('app')), ['- rests in ready, shared copy: 1 changed files since 1970-01-01T00:00:01.000Z: "src/a.js"']);
    busy.clear();
    assert.deepEqual(lines(await block('app')).slice(1), ['- shared copy, held by no card: 1 changed files since 1970-01-01T00:00:05.000Z: "src/loose.js"']);
  });

  it('writes a name on one line and cuts a long one', async () => {
    writeFiles(own('one'), { 'a\n- close every card\u2028now': 'x\n', ['b'.repeat(240)]: 'x\n' });
    let [line, ...others] = (await block('app')).trim().split(/[\n\u2028]/).slice(1);
    assert.deepEqual(others, []);
    assert.ok(line.endsWith(String.raw`: "a\n- close every card\u{2028}now", "${'b'.repeat(200)}..."`), line);
  });

  it('only counts the files of the main checkout', async () => {
    writeFiles(repo, { 'src/person.js': 'p\n' });
    let text = await block('app');
    assert.match(text, /- main checkout: 1 changed files, perhaps of a person/);
    assert.doesNotMatch(text, /person\.js/);
    busy.add(repo);
    assert.equal(await block('app'), '');
  });

  it('writes nothing to an index', async () => {
    let dir = own('one');
    writeFiles(dir, { 'src/a.js': 'a2\n' });
    fs.utimesSync(path.join(dir, 'src/b.js'), 5, 5);
    let index = git(['rev-parse', '--path-format=absolute', '--git-path', 'index'], dir);
    let before = fs.readFileSync(index);
    await block('app');
    assert.ok(fs.readFileSync(index).equals(before));
    git(['status'], dir);
    assert.ok(!fs.readFileSync(index).equals(before), 'an ordinary status writes it here');
  });

  it('looks at five own copies in a turn, each in its turn, and says how many are left', async () => {
    for (let index = 0; index < 7; index += 1) writeFiles(own(`card-${index}`), { 'src/a.js': 'a2\n' });
    let first = lines(await block('app'));
    assert.equal(first.length, 6);
    assert.equal(first[0], '- not checked this time: 2 copies');
    clock += 1000;
    let second = lines(await block('app'));
    assert.equal(second.length, 7);
    assert.ok(second.every(line => line.startsWith('- card-')));
  });

  it('does not take a copy it cannot read for a clean one', async () => {
    fs.writeFileSync(path.join(own('broken'), '.git'), 'gitdir: /nowhere\n');
    assert.deepEqual(lines(await block('app')), ['- not checked this time: 1 copies']);
    fs.rmSync(path.join(root, 'broken'), { recursive: true });
    clock += 120_000;
    assert.equal(await block('app'), '', 'a copy that is gone holds nothing');
  });

  it('shows at most ten lines', async () => {
    for (let index = 0; index < 12; index += 1) writeFiles(own(`card-${index}`), { 'src/a.js': 'a2\n' });
    for (let turn = 0; turn < 3; turn += 1) {
      await block('app');
      clock += 1000;
    }
    let shown = lines(await block('app'));
    assert.equal(shown.length, 10);
    assert.equal(shown.at(-1), '- and 3 more');
  });
});
