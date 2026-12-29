import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatHandoverSummary } from '../../src/node/runtime-continuity/desktop-handover.js';
import { tPortal } from '../../web/common/localization.js';
import { configurePortalLocalization } from '../../web/common/localization.js';
import { RUNTIME_ACTIVATION_LOCALE_MESSAGES } from '../../web/panels/RuntimeControl/runtime-activation-locales.js';
import '../../web/panels/RuntimeControl/desktop-release-locales.js';
import { runtimeActivationView } from '../../web/panels/RuntimeControl/runtime-activation-view.js';
import {
  activateRuntimeCandidate,
  displayCommit,
  displayVersion,
  formatHandoverContext,
} from '../../web/services/runtime-continuity.js';

function useLocale(mode) {
  configurePortalLocalization({
    settings: {
      localization: {
        mode,
      },
    },
    storage: {
      getItem: () => null,
    },
    document: {
      documentElement: {
        dataset: {},
        lang: '',
        dir: '',
      },
    },
  });
}

describe('runtime version section', () => {
  it('keeps the same keys in en, ru and es', () => {
    let english = Object.keys(RUNTIME_ACTIVATION_LOCALE_MESSAGES.en).sort();
    for (let locale of [
      'ru',
      'es',
    ]) {
      assert.deepEqual(Object.keys(RUNTIME_ACTIVATION_LOCALE_MESSAGES[locale]).sort(), english, locale);
    }
  });

  it('shows the running build, why a candidate is refused and how an activation ended', () => {
    useLocale('en');
    let view = runtimeActivationView({
      identity: {
        commit: 'a'.repeat(40),
        version: '1.0.0',
        generation: 4,
      },
      health: {
        ok: false,
        checks: [
          {
            name: 'watcher',
            state: 'pending',
          },
          {
            name: 'pool',
            state: 'ok',
          },
        ],
      },
      candidates: [
        {
          cardId: 'c1',
          title: 'Release',
          version: 3,
          commit: 'b'.repeat(40),
          releaseDir: '/releases/b',
          refusal: {
            reason: 'schema_newer',
          },
        },
      ],
      activations: [
        {
          id: 'act-1',
          phase: 'committed',
          candidate: {
            commit: 'b'.repeat(40),
          },
          result: {
            handoverMs: 2450,
          },
        },
        {
          id: 'act-2',
          phase: 'starting',
          candidate: {
            commit: 'c'.repeat(40),
          },
        },
      ],
    });
    assert.equal(view.runningText, `${'a'.repeat(40)}, version 1.0.0, generation 4`);
    assert.equal(view.healthText, 'Not ready: watcher');
    assert.equal(view.candidates[0].refusalText, 'the state is newer than this release reads');
    assert.deepEqual(view.activations.map(item => [item.phase, item.note]), [
      [
        'Active',
        'handover 2.5 s',
      ],
      [
        'Starting the new version',
        '',
      ],
    ]);
    assert.equal(view.inProgress, true);
  });
});

describe('runtime identity display', () => {
  it('submits the numeric card revision independently of the displayed build identity', async (t) => {
    let requests = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      requests.push({
        url,
        body: JSON.parse(options.body),
      });
      return { ok: true, json: async () => ({ ok: true }) };
    });
    let view = runtimeActivationView({
      candidates: [
        {
          cardId: 'card-1',
          version: 3,
          commit: 'b'.repeat(40),
        },
        {
          cardId: 'card-2',
          version: '/private/example',
          commit: '/private/example',
        },
      ],
    });
    await activateRuntimeCandidate({
      ...view.candidates[0],
      snapshotId: 'snapshot-1',
    });
    assert.equal(requests[0].url, '/api/workflow-board/card/controls/apply');
    assert.equal(requests[0].body.expectedVersion, 3);
    assert.deepEqual(requests[0].body.params, {
      candidateSha: 'b'.repeat(40),
      snapshotId: 'snapshot-1',
    });
    assert.equal(view.candidates[1].version, null);
    assert.equal(view.candidates[1].commitLabel, 'Unknown');
    assert.throws(() => activateRuntimeCandidate({
      ...view.candidates[1],
      snapshotId: 'snapshot-2',
    }));
    for (let commit of [
      'bad',
      '',
      null,
      undefined,
      '/private/example',
      'a'.repeat(39),
      'a'.repeat(41),
    ]) {
      assert.throws(() => activateRuntimeCandidate({
        cardId: 'card-1',
        version: 3,
        commit,
        snapshotId: 'snapshot-1',
      }), /commit is unavailable/);
    }
    for (let version of [
      null,
      undefined,
      '3',
      -1,
      3.5,
    ]) {
      assert.throws(() => activateRuntimeCandidate({
        cardId: 'card-1',
        version,
        commit: 'b'.repeat(40),
        snapshotId: 'snapshot-1',
      }), /revision is unavailable/);
    }
    assert.equal(requests.length, 1);
  });

  it('shows complete revisions and rejects unsafe or malformed identity fields', () => {
    let portalCommit = 'abcdef0123456789'.repeat(2) + 'abcdef01';
    let poolCommit = '1234567890abcdef'.repeat(2) + '12345678';
    assert.equal(displayCommit(portalCommit), portalCommit);
    assert.equal(displayVersion('1.0.0-alpha.10+build.2'), '1.0.0-alpha.10+build.2');
    assert.equal(displayCommit('0'.repeat(40), 'Unknown'), 'Unknown');
    assert.equal(displayVersion('1.2.3-01', 'Unknown'), 'Unknown');
    assert.equal(displayVersion('1.2.3-alpha.0+001'), '1.2.3-alpha.0+001');
    assert.equal(displayCommit('0b'.repeat(20)), '0b'.repeat(20));
    for (let value of [
      '/private/example',
      '1.2.3; echo secret',
      '1.2.3 /private/example',
      'Bearer secret',
      'a'.repeat(39),
      'a'.repeat(41),
      '',
      null,
    ]) {
      assert.equal(displayCommit(value, 'Unknown'), 'Unknown');
      assert.equal(displayVersion(value, 'Unknown'), 'Unknown');
    }
    let view = runtimeActivationView({
      identity: {
        version: '1.0.0',
        commit: portalCommit,
        agentPool: {
          source: 'bundled',
          version: '1.7.3',
          commit: poolCommit,
        },
      },
      health: { ok: true },
    });
    assert.ok(view.runningText.includes(portalCommit));
    assert.ok(view.agentPoolText.includes(poolCommit));
    let unsafe = runtimeActivationView({
      identity: {
        version: '/private/example',
        commit: '/private/example',
        agentPool: {
          source: 'bundled',
          version: '1.2.3; echo secret',
          commit: 'Bearer secret',
        },
      },
      candidates: [{
        version: '/private/example',
        commit: '/private/example',
      }],
      health: { ok: true },
    });
    assert.match(unsafe.runningText, /Unknown/);
    assert.match(unsafe.agentPoolText, /Unknown/);
    assert.equal(unsafe.candidates[0].commitLabel, 'Unknown');
    assert.doesNotMatch(unsafe.runningText + unsafe.agentPoolText, /private|secret/);
  });

  it('renders distinct active/candidate/unknown/configured runtime info without paths in runtimeActivationView', () => {
    let view = runtimeActivationView({
      identity: {
        version: '1.0.0-alpha.10',
        commit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        generation: 4,
        releaseDir: '/private/secret/path/agent-portal',
        agentPool: {
          source: 'bundled',
          version: '1.7.4',
          commit: '2222222222222222222222222222222222222222',
        },
      },
      health: {
        ok: true,
        checks: [],
      },
      candidates: [
        {
          cardId: 'card-1',
          title: 'Candidate release',
          version: 2,
          commit: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
          releaseDir: '/private/secret/candidate/path',
        },
      ],
      activations: [],
    });

    assert.match(view.runningText, /b{40}/);
    assert.match(view.runningText, /1\.0\.0-alpha\.10/);
    assert.match(view.agentPoolText, /1\.7\.4/);
    assert.match(view.agentPoolText, /2{40}/);
    assert.equal(view.candidates[0].commitLabel, 'e'.repeat(40));
    assert.equal('releaseDir' in view.candidates[0], false);
    assert.doesNotMatch(JSON.stringify(view), /\/private\/secret/);

    let unknownView = runtimeActivationView({
      identity: {
        version: null,
        commit: null,
        generation: 1,
        agentPool: {
          source: null,
          version: null,
          commit: null,
        },
      },
      health: {
        ok: true,
        checks: [],
      },
    });
    assert.match(unknownView.runningText, /Unknown/);
    assert.match(unknownView.agentPoolText, /Unknown/);

    let configuredView = runtimeActivationView({
      identity: {
        version: '1.0.0-alpha.10',
        commit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        generation: 4,
        agentPool: {
          source: 'configured',
          version: null,
          commit: null,
        },
      },
      health: {
        ok: true,
        checks: [],
      },
    });
    assert.equal(configuredView.agentPoolText, 'External (configured)');
  });
});

describe('runtime handover labels', () => {
  it('renders invalid candidate and previous identities as unknown', () => {
    useLocale('en');
    let candidate = {
      version: '1.2.3-01',
      commit: '0'.repeat(40),
    };
    let view = runtimeActivationView({
      identity: {
        ...candidate,
        agentPool: {
          source: 'bundled',
          ...candidate,
        },
      },
      candidates: [{
        ...candidate,
        cardId: 'candidate',
        version: 1,
      }],
    });
    assert.match(view.runningText, /Unknown/);
    assert.match(view.agentPoolText, /Unknown/);
    assert.equal(view.candidates[0].commitLabel, 'Unknown');
    let label = formatHandoverContext({
      outcome: 'rolled_back',
      candidate,
    }, {}, tPortal);
    assert.match(label, /Unknown/);
    assert.doesNotMatch(label, /0{40}|1\.2\.3-01/);
    let previous = formatHandoverContext({ previous: candidate }, {}, tPortal);
    assert.match(previous, /Unknown/);
    assert.doesNotMatch(previous, /0{40}|1\.2\.3-01/);
  });
  it('distinguishes rolled-back/cancelled candidates from committed previous builds and sanitizes handover records', () => {
    useLocale('en');
    let rolledBack = formatHandoverSummary({
      phase: 'rolled_back',
      version: '1.0.0-alpha.10',
      commit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      previousVersion: '1.0.0-alpha.9',
      previousCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      previousAgentPool: {
        version: '1.7.3',
        commit: '1111111111111111111111111111111111111111',
      },
      appPath: '/Applications/Agent Portal.app',
      workDir: '/private/tmp/work',
      releaseDir: '/private/tmp/release',
    });
    assert.equal(rolledBack.outcome, 'rolled_back');
    assert.deepEqual(rolledBack.candidate, {
      version: '1.0.0-alpha.10',
      commit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    });
    assert.deepEqual(rolledBack.previous, {
      version: '1.0.0-alpha.9',
      commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      agentPool: {
        version: '1.7.3',
        commit: '1111111111111111111111111111111111111111',
      },
    });
    assert.doesNotMatch(JSON.stringify(rolledBack), /\/Applications|\/private/);

    let invalid = formatHandoverSummary({
      phase: 'rolled_back',
      version: '1.2.3-01',
      commit: '0'.repeat(40),
      previousVersion: '/private/secret',
      previousCommit: '0'.repeat(40),
      previousAgentPool: {
        version: '1.2.3-01',
        commit: '0'.repeat(40),
      },
    });
    assert.deepEqual(invalid.candidate, {
      version: null,
      commit: null,
    });
    assert.deepEqual(invalid.previous, {
      version: null,
      commit: null,
      agentPool: {
        version: null,
        commit: null,
      },
    });

    let restoredIdentity = {
      version: '1.0.0-alpha.9',
      commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      stateSchema: 1,
      generation: 4,
    };
    let rollbackLabel = formatHandoverContext(rolledBack, restoredIdentity, tPortal);
    assert.equal(rollbackLabel, 'Rolled back candidate: 1.0.0-alpha.10 · ' + 'b'.repeat(40));
    assert.doesNotMatch(String(rollbackLabel), /Previous:/);

    let committed = formatHandoverSummary({
      phase: 'committed',
      version: '1.0.0-alpha.10',
      commit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      previousVersion: '1.0.0-alpha.9',
      previousCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
    let updatedIdentity = {
      version: '1.0.0-alpha.10',
      commit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      stateSchema: 1,
      generation: 5,
    };
    assert.equal(
      formatHandoverContext(committed, updatedIdentity, tPortal),
      'Previous: 1.0.0-alpha.9 · ' + 'a'.repeat(40),
    );
    assert.equal(formatHandoverContext(committed, restoredIdentity, tPortal), null);
  });

});
