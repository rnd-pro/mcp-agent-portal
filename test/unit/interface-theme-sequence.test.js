import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const { markReturned, newThemeRun, startThemeSequence, returnToStandardSequence } = await import('../../web/common/interface-theme-sequence.js');

const DIGEST = 'a'.repeat(64);
const AVAILABLE = { id: 'sample-theme', status: 'available', packageDigest: DIGEST, files: { entry: 'theme.js', styles: [], defaultTrees: {} } };
const SELECTION = { selected: { themeId: 'sample-theme' }, selectedStatus: AVAILABLE, attempt: null };

function fakeDeps(overrides = {}) {
  let calls = [];
  let timers = [];
  let deps = {
    calls,
    timers,
    beginAttempt: async (themeId, digest) => {
      calls.push(['beginAttempt', themeId, digest]);
      return { ok: true, attemptId: 'attempt-1' };
    },
    confirmAttempt: async (attemptId) => {
      calls.push(['confirmAttempt', attemptId]);
      return { ok: true };
    },
    abandonAttempt: async (attemptId) => {
      calls.push(['abandonAttempt', attemptId]);
      return { ok: true };
    },
    returnToStandard: async () => {
      calls.push(['returnToStandard']);
      return { ok: true };
    },
    load: async () => {
      calls.push(['load']);
      return { module: {}, trees: {} };
    },
    mount: () => {
      calls.push(['mount']);
    },
    cleanup: () => {
      calls.push(['cleanup']);
    },
    timeoutMs: 1000,
    schedule: (callback, ms) => {
      let timer = { callback, ms, cancelled: false };
      timers.push(timer);
      return timer;
    },
    cancel: (timer) => {
      calls.push(['cancel']);
      if (timer) timer.cancelled = true;
    },
    ...overrides,
  };
  return deps;
}

const names = (deps) => deps.calls.map((call) => call[0]);

describe('a theme starts only from a selected, approved package', () => {
  it('no selection makes no call at all', async () => {
    let deps = fakeDeps();
    let result = await startThemeSequence({ selected: null, selectedStatus: null, attempt: null }, deps);
    assert.deepEqual(result, { state: 'standard', reason: null });
    assert.deepEqual(deps.calls, []);
  });

  it('a selected theme that is not available gives the standard interface with its reason and starts nothing', async () => {
    let deps = fakeDeps();
    let result = await startThemeSequence({ selected: { themeId: 'sample-theme' }, selectedStatus: { id: 'sample-theme', status: 'changed', reason: 'changed-since-approval' }, attempt: null }, deps);
    assert.equal(result.state, 'standard');
    assert.equal(result.reason, 'changed-since-approval');
    assert.deepEqual(deps.calls, []);
  });

  it('a success mounts once and confirms the own attempt', async () => {
    let deps = fakeDeps();
    let result = await startThemeSequence(SELECTION, deps);
    assert.deepEqual(result, { state: 'theme', reason: null, themeId: 'sample-theme' });
    assert.deepEqual(names(deps), ['beginAttempt', 'load', 'mount', 'cancel', 'confirmAttempt']);
    assert.deepEqual(deps.calls[0], ['beginAttempt', 'sample-theme', DIGEST]);
  });
});

describe('a failed start ends in the standard interface and abandons only its own attempt', () => {
  it('an error at import leaves no mount, no confirm and returns the failure reason', async () => {
    let deps = fakeDeps({
      load: async () => {
        throw new Error('import failed');
      },
    });
    let result = await startThemeSequence(SELECTION, deps);
    assert.equal(result.state, 'standard');
    assert.equal(result.reason, 'theme-start-failed');
    assert.equal(result.detail, 'import failed');
    assert.ok(!names(deps).includes('mount'));
    assert.ok(!names(deps).includes('confirmAttempt'));
    assert.deepEqual(deps.calls.filter((call) => call[0] === 'abandonAttempt'), [['abandonAttempt', 'attempt-1']]);
    assert.ok(names(deps).includes('cleanup'));
  });

  it('an error in mount cleans up and abandons the attempt', async () => {
    let deps = fakeDeps({
      mount: () => {
        throw new Error('mount failed');
      },
    });
    let result = await startThemeSequence(SELECTION, deps);
    assert.equal(result.reason, 'theme-start-failed');
    assert.ok(!names(deps).includes('confirmAttempt'));
    assert.ok(names(deps).includes('cleanup'));
    assert.ok(names(deps).includes('abandonAttempt'));
  });

  it('a refused confirm unmounts the theme and abandons the attempt', async () => {
    let deps = fakeDeps({
      confirmAttempt: async (attemptId) => {
        deps.calls.push(['confirmAttempt', attemptId]);
        return { ok: false, reason: 'attempt-not-open' };
      },
    });
    let result = await startThemeSequence(SELECTION, deps);
    assert.equal(result.reason, 'confirm-refused');
    assert.deepEqual(names(deps).filter((name) => ['mount', 'confirmAttempt', 'cleanup', 'abandonAttempt'].includes(name)),
      ['mount', 'confirmAttempt', 'cleanup', 'abandonAttempt']);
    assert.ok(names(deps).includes('cleanup'));
    assert.ok(names(deps).includes('abandonAttempt'));
  });

  it('a mount that never settles ends at the time limit, cleans up and abandons the attempt', async () => {
    let deps = fakeDeps({
      mount: () => {
        deps.calls.push(['mount']);
        return new Promise(() => {});
      },
    });
    let pending = startThemeSequence(SELECTION, deps);
    await new Promise((resolve) => setImmediate(resolve));
    deps.timers[0].callback();
    let result = await pending;
    assert.equal(result.reason, 'theme-timeout');
    assert.ok(names(deps).includes('cleanup'));
    assert.ok(names(deps).includes('abandonAttempt'));
    assert.ok(!names(deps).includes('confirmAttempt'));
  });

  it('a time limit ends the start and cancels the timer', async () => {
    let deps = fakeDeps({
      load: () => new Promise(() => {}),
    });
    let pending = startThemeSequence(SELECTION, deps);
    await new Promise((resolve) => setImmediate(resolve));
    deps.timers[0].callback();
    let result = await pending;
    assert.equal(result.reason, 'theme-timeout');
    assert.ok(names(deps).includes('cleanup'));
    assert.ok(names(deps).includes('abandonAttempt'));
    assert.ok(!names(deps).includes('confirmAttempt'));
  });

  it('a late finish after the time limit neither mounts nor confirms', async () => {
    let finish;
    let deps = fakeDeps({
      load: () => new Promise((resolve) => {
        finish = resolve;
      }),
    });
    let pending = startThemeSequence(SELECTION, deps);
    await new Promise((resolve) => setImmediate(resolve));
    deps.timers[0].callback();
    let result = await pending;
    assert.equal(result.reason, 'theme-timeout');
    finish({ module: {}, trees: {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(!names(deps).includes('mount'));
    assert.ok(!names(deps).includes('confirmAttempt'));
  });

  it('a return while a mount never settles ends the start at once, cancels the timer, abandons the attempt once and does not clean up again', async () => {
    let run = newThemeRun();
    let deps = fakeDeps({
      mount: () => {
        deps.calls.push(['mount']);
        return new Promise(() => {});
      },
    });
    let pending = startThemeSequence(SELECTION, deps, run);
    await new Promise((resolve) => setImmediate(resolve));
    markReturned(run);
    let result = await pending;
    assert.equal(result.reason, 'returned');
    assert.equal(result.state, 'standard');
    assert.equal(deps.timers[0].cancelled, true);
    assert.deepEqual(deps.calls.filter((call) => call[0] === 'abandonAttempt'), [['abandonAttempt', 'attempt-1']]);
    assert.ok(names(deps).includes('mount'));
    assert.ok(!names(deps).includes('confirmAttempt'));
    assert.ok(!names(deps).includes('cleanup'));
  });
});

describe('an open start is never joined and the way back does not depend on the server', () => {
  it('an attempt open at page start gives the standard interface and starts nothing', async () => {
    let deps = fakeDeps();
    let result = await startThemeSequence({ ...SELECTION, attempt: { themeId: 'sample-theme' } }, deps);
    assert.equal(result.reason, 'start-already-open');
    assert.deepEqual(deps.calls, []);
  });

  it('a refused attempt start shows the standard interface without loading', async () => {
    let deps = fakeDeps({
      beginAttempt: async () => ({ ok: false, reason: 'another-start-open' }),
    });
    let result = await startThemeSequence(SELECTION, deps);
    assert.equal(result.reason, 'another-start-open');
    assert.ok(!names(deps).includes('load'));
  });

  it('return to standard removes the theme before saving the choice', async () => {
    let deps = fakeDeps();
    let result = await returnToStandardSequence(deps, null);
    assert.deepEqual(names(deps), ['cleanup', 'returnToStandard']);
    assert.equal(result.state, 'standard');
    assert.equal(result.saved, true);
  });

  it('a failed save still leaves the standard interface and says the choice was not saved', async () => {
    let deps = fakeDeps({
      returnToStandard: async () => ({ ok: false, reason: 'status-unavailable' }),
    });
    let result = await returnToStandardSequence(deps, null);
    assert.ok(names(deps).includes('cleanup'));
    assert.equal(result.saved, false);
    assert.equal(result.reason, 'return-not-saved');
  });
});

describe('a return made while a start is open cannot leave the theme loaded or selected', () => {
  it('a return during begin abandons the own attempt and never loads the theme', async () => {
    let run = newThemeRun();
    let deps = fakeDeps({
      beginAttempt: async (themeId, digest) => {
        deps.calls.push(['beginAttempt', themeId, digest]);
        markReturned(run);
        return { ok: true, attemptId: 'attempt-1' };
      },
    });
    let result = await startThemeSequence(SELECTION, deps, run);
    assert.equal(result.state, 'standard');
    assert.ok(!names(deps).includes('load'));
    assert.ok(!names(deps).includes('mount'));
    assert.ok(!names(deps).includes('confirmAttempt'));
    assert.deepEqual(deps.calls.filter((call) => call[0] === 'abandonAttempt'), [['abandonAttempt', 'attempt-1']]);
  });

  it('a return during confirm lets the start end without a theme result and without a second cleanup', async () => {
    let run = newThemeRun();
    let deps = fakeDeps({
      confirmAttempt: async (attemptId) => {
        deps.calls.push(['confirmAttempt', attemptId]);
        markReturned(run);
        return { ok: false, reason: 'attempt-not-open' };
      },
    });
    let result = await startThemeSequence(SELECTION, deps, run);
    assert.equal(result.state, 'standard');
    assert.equal(result.reason, 'confirm-refused');
    assert.ok(!names(deps).includes('cleanup'));
  });
});
