import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { environmentHash } from '../../scripts/test-gate/content.js';
import { SECRET, createGateFixture, isAlive, until } from './support/gate-fixture.js';

describe('a test gate', { concurrency: 4 }, () => {
  it('runs the suites one after another and records counts, skipped suites and logs', async (t) => {
    let fixture = createGateFixture(t);
    let { code, output } = await fixture.gate(['full']);
    assert.equal(code, 0, output);
    assert.deepEqual(fixture.order(), ['unit', 'integration', 'audit', 'types']);
    let run = fixture.onlyRun();
    assert.equal(run.outcome, 'passed');
    assert.equal(run.commit, fixture.git(['rev-parse', 'HEAD']));
    assert.ok(run.startedAt < run.endedAt);
    assert.deepEqual(run.suites.map(({ name, counts }) => [name, counts]), [
      ['test:unit', { pass: 4, fail: 0, skip: 1, todo: 1 }],
      ['test:integration', { pass: 1, fail: 0, skip: 0, todo: 0 }],
      ['test:audit', null],
    ]);
    assert.deepEqual(run.suites[0].skippedSuites, ['test/unit/one.test.js: needs another system']);
    assert.match(output, /test:unit: passed, 4 pass, 0 fail, 1 skip, 1 todo/);
    assert.match(output, /needs another system/);
    let logs = output.match(/logs: (.+)/)[1];
    assert.match(fs.readFileSync(path.join(logs, run.suites[0].log), 'utf8'), /follows the flag/);
  });

  it('answers a later call for the same content from the record, also in another worktree', async (t) => {
    let fixture = createGateFixture(t);
    await fixture.gate(['full']);
    let { code, output } = await fixture.gate(['full']);
    assert.equal(code, 0);
    assert.match(output, /full: passed \(reused, same content\)/);
    assert.match(output, /4 pass, 0 fail, 1 skip, 1 todo/);
    let other = fixture.addWorktree();
    assert.match((await fixture.gate(['full'], { cwd: other })).output, /reused/);
    assert.equal(fixture.count('unit'), 1);
    let shown = await fixture.gate(['show', 'last']);
    assert.equal(shown.code, 0);
    assert.match(shown.output, /full: passed/);
  });

  for (let option of ['--fresh', '--audit', '--release']) {
    it(`runs again with ${option}`, async (t) => {
      let fixture = createGateFixture(t);
      await fixture.gate(['full']);
      let { code, output } = await fixture.gate(['full', option]);
      assert.equal(code, 0, output);
      assert.equal(fixture.count('unit'), 2);
      assert.equal(fixture.count('browser'), option === '--release' ? 1 : 0);
    });
  }

  it('runs again for another commit, and always with uncommitted changes', async (t) => {
    let fixture = createGateFixture(t);
    await fixture.gate(['full']);
    fixture.commit({ 'source.js': 'export let value = 2;\n' });
    assert.equal((await fixture.gate(['full'])).code, 0);
    assert.equal(fixture.count('unit'), 2);
    fixture.write('source.js', 'export let value = 3;\n');
    await fixture.gate(['full']);
    let { code, output } = await fixture.gate(['full']);
    assert.equal(code, 0);
    assert.match(output, /not reusable: uncommitted changes \(1\)/);
    assert.equal(fixture.count('unit'), 4);
  });

  for (let [name, change, restore] of /** @type {[string, (fixture: any) => void, (fixture: any) => void][]} */ ([
    [
      'a new file',
      (fixture) => fixture.write('late.js', ''),
      (fixture) => fs.rmSync(path.join(fixture.root, 'late.js')),
    ],
    [
      'a new commit',
      (fixture) => fixture.commit({ 'source.js': 'late' }),
      (fixture) => fixture.git(['reset', '--quiet', '--hard', 'HEAD~1']),
    ],
  ])) {
    it(`does not pass and is not reused when the content changed during the run: ${name}`, async (t) => {
      let fixture = createGateFixture(t);
      fixture.raise('slow');
      let call = fixture.start(['full']);
      await until(() => fixture.slowPids().length);
      change(fixture);
      fixture.lower('slow');
      let { code, output } = await call.done;
      assert.equal(code, 3, output);
      assert.match(output, /the content changed since this call started/);
      assert.equal(fixture.onlyRun().unknown.length, 1);
      restore(fixture);
      assert.equal((await fixture.gate(['full'])).code, 0);
      assert.equal(fixture.count('unit'), 2);
    });
  }

  it('does not reuse a fresh pass that overlapped a failure', async (t) => {
    let fixture = createGateFixture(t);
    fixture.raise('fail');
    fixture.raise('slow');
    let failing = fixture.start(['full']);
    await until(() => fixture.slowPids().length === 1);
    fixture.lower('fail');
    let passing = fixture.start(['full', '--fresh']);
    await until(() => fixture.slowPids().length === 2);
    fixture.lower('slow');
    let results = await Promise.all([failing.done, passing.done]);
    assert.deepEqual(results.map(({ code }) => code), [1, 0]);
    assert.doesNotMatch((await fixture.gate(['full'])).output, /reused/);
    assert.equal(fixture.count('unit'), 3);
  });

  it('does not let an older pass win when the clock or the record of a newer failure is wrong', async (t) => {
    let fixture = createGateFixture(t);
    await fixture.gate(['full']);
    fixture.raise('fail');
    await fixture.gate(['full', '--fresh']);
    let failure = fixture.storedRuns().find(({ outcome }) => outcome === 'failed');
    let early = '20200101T000000Z-aaaaaa';
    fs.renameSync(path.join(fixture.records, failure.id), path.join(fixture.records, early));
    fs.writeFileSync(path.join(fixture.records, early, 'record.json'), JSON.stringify({
      ...failure,
      id: early,
      startedAt: '2020-01-01T00:00:00.000Z',
      endedAt: '2020-01-01T00:00:01.000Z',
    }));
    assert.equal((await fixture.gate(['full'])).code, 1);
    fixture.lower('fail');
    for (let id of fs.readdirSync(fixture.records)) {
      let file = path.join(fixture.records, id, 'record.json');
      if (JSON.parse(fs.readFileSync(file, 'utf8')).outcome === 'failed') fs.writeFileSync(file, '{');
    }
    assert.doesNotMatch((await fixture.gate(['full'])).output, /reused/);
    assert.match((await fixture.gate(['full'])).output, /reused/, 'a pass after the damaged records counts');
    assert.equal(fixture.count('unit'), 4);
  });

  it('names a failure, exits with 1 and runs again, although an older pass has the same content', async (t) => {
    let fixture = createGateFixture(t);
    await fixture.gate(['full']);
    fixture.raise('fail');
    let failed = await fixture.gate(['full', '--fresh']);
    assert.equal(failed.code, 1);
    assert.match(failed.output, /test:unit: failed \(tests failed\), 3 pass, 1 fail/);
    assert.match(failed.output, /test\/unit\/one\.test\.js: follows the flag/);
    assert.equal(fixture.count('integration'), 2, 'the other suites still run');
    assert.equal((await fixture.gate(['full'])).code, 1);
    fixture.lower('fail');
    let { code, output } = await fixture.gate(['full']);
    assert.equal(code, 0);
    assert.doesNotMatch(output, /reused/);
    assert.equal(fixture.count('unit'), 4);
  });

  for (let [name, files] of Object.entries({
    'no result of test/unit/two.test.js': {
      'package.json': (text) => text.replace('--test-concurrency 2', '--test-shard 1/2'),
    },
    'no test was run': {
      'test/integration/three.test.js': () => 'import { describe } from \'node:test\';\ndescribe(\'nothing here\', { skip: true }, () => {});\n',
    },
    'exit 3': {
      'scripts/types.js': () => 'process.exit(3);\n',
    },
    ...Object.fromEntries(Object.entries({
      crash: 'throw new Error(\'load\');',
      killed: 'it(\'is killed\', () => process.kill(process.pid, \'SIGKILL\'));',
      leaves: 'it(\'leaves\', () => process.exit(0));',
    }).map(([name, code]) => [`no result of test/unit/${name}.test.js`, {
      [`test/unit/${name}.test.js`]: () => `import { it } from 'node:test';\nit('passes', () => {});\n${code}\n`,
    }])),
  })) {
    it(`does not pass a partial run: ${name}`, async (t) => {
      let fixture = createGateFixture(t);
      fixture.commit(Object.fromEntries(Object.entries(files)
        .map(([file, change]) => [file, change(file === 'package.json' ? fs.readFileSync(path.join(fixture.root, file), 'utf8') : '')])));
      let { code, output } = await fixture.gate(['full']);
      assert.equal(code, 1);
      assert.ok(output.includes(`failed (${name})`), output);
      assert.equal((await fixture.gate(['full'])).code, 1);
      assert.equal(fixture.count('audit'), 2);
    });
  }

  it('does not trust a damaged or incomplete record', async (t) => {
    let fixture = createGateFixture(t);
    await fixture.gate(['full']);
    let file = path.join(fixture.records, fixture.onlyRun().id, 'record.json');
    let run = fixture.onlyRun();
    fs.writeFileSync(file, JSON.stringify({ ...run, suites: run.suites.slice(1) }));
    assert.doesNotMatch((await fixture.gate(['full'])).output, /reused/);
    for (let { id } of fixture.storedRuns()) fs.writeFileSync(path.join(fixture.records, id, 'record.json'), '{');
    let { code, output } = await fixture.gate(['full']);
    assert.equal(code, 0);
    assert.doesNotMatch(output, /reused/);
    assert.equal(fixture.count('unit'), 3);
  });

  it('stops its processes on an interruption, exits with 130 and is not reused', async (t) => {
    let fixture = createGateFixture(t);
    fixture.raise('slow');
    let call = fixture.start(['full']);
    let [pid] = await until(() => fixture.slowPids().length && fixture.slowPids());
    call.child.kill('SIGINT');
    call.child.kill('SIGTERM');
    let { code, output } = await call.done;
    assert.equal(code, 130, output);
    assert.equal(isAlive(pid), false);
    assert.equal(fixture.onlyRun().outcome, 'interrupted');
    assert.equal(fixture.count('integration'), 0);
    fixture.lower('slow');
    assert.equal((await fixture.gate(['full'])).code, 0);
    assert.equal(fixture.count('unit'), 2);
  });

  it('ends a run after its time limit with 124 and does not reuse it', async (t) => {
    let fixture = createGateFixture(t);
    fixture.raise('slow');
    let { code, output } = await fixture.gate(['full', '--timeout', '2']);
    assert.equal(code, 124, output);
    assert.equal(fixture.onlyRun().outcome, 'timeout');
    assert.equal(isAlive(fixture.slowPids()[0]), false);
    fixture.lower('slow');
    assert.equal((await fixture.gate(['full'])).code, 0);
    assert.equal(fixture.count('unit'), 2);
  });

  it('takes over from a call that was killed, and runs again when its processes were killed too', async (t) => {
    let fixture = createGateFixture(t);
    fixture.raise('slow');
    let first = fixture.start(['full']);
    let [pid] = await until(() => fixture.slowPids().length && fixture.slowPids());
    first.child.kill('SIGKILL');
    let second = fixture.start(['full']);
    await until(() => /same key is (running|orphaned)/.test(second.output));
    process.kill(-Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' })), 'SIGKILL');
    fixture.lower('slow');
    let { code, output } = await second.done;
    assert.equal(code, 0, output);
    assert.equal(fixture.count('unit'), 2);
    assert.deepEqual(fixture.storedRuns().map(({ outcome }) => outcome), ['interrupted', 'passed']);
  });

  it('says that it waits for capacity and why', async (t) => {
    let fixture = createGateFixture(t);
    let call = fixture.start(['full'], { signals: { availableMb: 500 } });
    await until(() => /waiting: \w+ \(position 1\): \S+/.test(call.output));
    call.child.kill('SIGTERM');
    assert.equal((await call.done).code, 130);
    assert.equal(fixture.count('unit'), 0);
  });

  it('keeps the environment and the output of tests out of its answer and the record', async (t) => {
    let fixture = createGateFixture(t);
    fixture.raise('fail');
    let { output } = await fixture.gate(['full'], { env: { AGENT_FIXTURE_NAME: SECRET } });
    let run = fixture.onlyRun();
    assert.ok(!output.includes(SECRET));
    assert.ok(!JSON.stringify(run).includes(SECRET));
    assert.ok(!JSON.stringify(run).includes(fixture.folder));
    let folder = path.join(fixture.records, run.id);
    assert.ok(fs.readFileSync(path.join(folder, run.suites[0].log), 'utf8').includes(SECRET), 'the log is complete');
    assert.equal(fs.statSync(folder).mode & 0o077, 0);
  });
});

describe('equal gates at the same time', { concurrency: 4 }, () => {
  for (let [flag, exitCode] of Object.entries({ none: 0, fail: 1 })) {
    it(`run once and both exit with ${exitCode}`, async (t) => {
      let fixture = createGateFixture(t);
      fixture.raise('slow');
      fixture.raise(flag);
      let first = fixture.start(['full']);
      await until(() => fixture.slowPids().length);
      let second = fixture.start(['full']);
      await until(() => /same key is running/.test(second.output));
      fixture.lower('slow');
      let results = await Promise.all([first.done, second.done]);
      assert.deepEqual(results.map(({ code }) => code), [exitCode, exitCode]);
      assert.match(results[1].output, /joined an equal run/);
      assert.match(results[1].output, /test:unit: \w+/);
      assert.equal(fixture.count('unit'), 1);
    });
  }

  it('run in the second caller when the first is interrupted', async (t) => {
    let fixture = createGateFixture(t);
    fixture.raise('slow');
    let first = fixture.start(['full']);
    await until(() => fixture.slowPids().length);
    let second = fixture.start(['full']);
    await until(() => /same key is running/.test(second.output));
    first.child.kill('SIGTERM');
    assert.equal((await first.done).code, 130);
    fixture.lower('slow');
    let { code, output } = await second.done;
    assert.equal(code, 0, output);
    assert.equal(fixture.count('unit'), 2);
  });

  it('do not get the result of another commit when the first caller commits while both wait', async (t) => {
    let fixture = createGateFixture(t);
    fixture.commit({ 'test/browser/support/shared.js': 'import { it } from \'node:test\';\nexport let define = () => it(\'fails\', () => { throw new Error(); });\n' });
    let other = fixture.addWorktree();
    await fixture.holdBrowser();
    let first = fixture.start(['browser']);
    await until(() => /waiting: /.test(first.output));
    let second = fixture.start(['browser'], { cwd: other });
    await until(() => /same key is waiting/.test(second.output));
    fixture.commit({ 'test/browser/support/shared.js': 'import { it } from \'node:test\';\nexport let define = () => it(\'passes\', () => {});\n' });
    fixture.lower('busy');
    let results = await Promise.all([first.done, second.done]);
    assert.equal(results[0].code, 3);
    assert.match(results[0].output, /the content changed since this call started/);
    assert.equal(results[1].code, 1, results[1].output);
    assert.equal(fixture.count('browser'), 1, 'the operation of the first commit did not test the second');
    assert.equal((await fixture.gate(['browser'], { cwd: other })).code, 1);
    assert.equal((await fixture.gate(['browser'])).code, 0);
  });

  it('do not pass a caller whose own checkout changed while it waited for the other', async (t) => {
    let fixture = createGateFixture(t);
    let other = fixture.addWorktree();
    fixture.raise('slow');
    let first = fixture.start(['full']);
    await until(() => fixture.slowPids().length);
    let second = fixture.start(['full'], { cwd: other });
    await until(() => /same key is running/.test(second.output));
    fs.writeFileSync(path.join(other, 'source.js'), 'changed');
    fixture.lower('slow');
    assert.deepEqual((await Promise.all([first.done, second.done])).map(({ code }) => code), [0, 3]);
  });

  it('leave the run and its record alone when only the second caller is stopped', async (t) => {
    let fixture = createGateFixture(t);
    fixture.raise('slow');
    let first = fixture.start(['full']);
    await until(() => fixture.slowPids().length);
    let second = fixture.start(['full']);
    await until(() => /same key is running/.test(second.output));
    second.child.kill('SIGTERM');
    assert.equal((await second.done).code, 130);
    assert.equal(fixture.onlyRun().outcome, 'running');
    fixture.lower('slow');
    assert.equal((await first.done).code, 0);
    assert.equal(fixture.onlyRun().outcome, 'passed');
  });

  it('start once when both are called in the same moment', async (t) => {
    let fixture = createGateFixture(t);
    let results = await Promise.all([fixture.gate(['full']), fixture.gate(['full'])]);
    assert.deepEqual(results.map(({ code }) => code), [0, 0]);
    assert.equal(fixture.count('unit'), 1);
  });

  it('give the recorded result to an operation that starts just after its equal has ended', async (t) => {
    let fixture = createGateFixture(t);
    fixture.raise('fail');
    await fixture.gate(['full']);
    fixture.lower('fail');
    let { operation, key } = fixture.onlyRun();
    let { code } = await fixture.gate(['inside-operation', operation, key, environmentHash(fixture.env), 'caller', 'full']);
    assert.equal(code, 1);
    assert.equal(fixture.count('unit'), 1);
  });

  it('do not wait for a run with uncommitted changes', async (t) => {
    let fixture = createGateFixture(t);
    fixture.write('source.js', 'export let value = 5;\n');
    let results = await Promise.all([fixture.gate(['full']), fixture.gate(['full'])]);
    assert.deepEqual(results.map(({ code }) => code), [0, 0]);
    assert.equal(fixture.count('unit'), 2);
  });
});

describe('the choice of gates', { concurrency: 4 }, () => {
  it('runs what the changes need, the web build first', async (t) => {
    let fixture = createGateFixture(t);
    fixture.git(['checkout', '--quiet', '-b', 'work']);
    fixture.commit({ 'web/app.js': '' });
    let { code, output } = await fixture.gate([]);
    assert.equal(code, 0, output);
    assert.match(output, /Needed by the changes: browser, full/);
    assert.deepEqual(fixture.order(), ['build', 'browser', 'unit', 'integration', 'audit', 'types']);
  });

  it('says what a smaller choice leaves open', async (t) => {
    let fixture = createGateFixture(t);
    fixture.git(['checkout', '--quiet', '-b', 'work']);
    fixture.commit({ 'src/node/server/routes.js': '' });
    let { code, output } = await fixture.gate(['fast', 'test/unit/two.test.js']);
    assert.equal(code, 0, output);
    assert.match(output, /Still needed by the changes, not run now: browser, full/);
    assert.deepEqual(fixture.onlyRun().suites.map(({ name, counts }) => [name, counts.pass]), [['test:unit', 1]]);
    assert.equal(fixture.count('unit'), 0);
  });

  it('refuses a script it cannot start without a shell', async (t) => {
    let fixture = createGateFixture(t);
    let scripts = fs.readFileSync(path.join(fixture.root, 'package.json'), 'utf8');
    fixture.commit({ 'package.json': scripts.replace('node scripts/types.js', 'node scripts/types.js || true') });
    let { code, output } = await fixture.gate(['full']);
    assert.equal(code, 2);
    assert.match(output, /The script types has a part the gate cannot start/);
    assert.deepEqual(fixture.order(), []);
  });

  it('refuses unknown gates and files, and a call without changes', async (t) => {
    let fixture = createGateFixture(t);
    for (let args of [['fulll'], ['fast'], ['fast', 'test/unit/none.test.js'], ['fast', 'test/browser/four.test.js'], []]) {
      let { code } = await fixture.gate(args);
      assert.equal(code, 2, args.join(' '));
    }
    assert.deepEqual(fixture.order(), []);
  });
});
