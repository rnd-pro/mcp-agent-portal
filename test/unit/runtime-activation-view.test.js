import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { configurePortalLocalization } from '../../web/common/localization.js';
import { RUNTIME_ACTIVATION_LOCALE_MESSAGES } from '../../web/panels/RuntimeControl/runtime-activation-locales.js';
import { runtimeActivationView } from '../../web/panels/RuntimeControl/runtime-activation-view.js';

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
    assert.equal(view.runningText, `${'a'.repeat(12)}, version 1.0.0, generation 4`);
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
