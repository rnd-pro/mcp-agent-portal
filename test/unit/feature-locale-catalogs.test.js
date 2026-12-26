// Feature locale modules (the pattern of chrome-locales.js) are merged into the Portal catalogs by localization.js,
// so their text resolves wherever tPortal runs, not only after the component that uses them was imported. The shell
// status keys were registered from LiveStatus.js and missed in code that ran before it.
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resetLocalization } from 'symbiote-ui/locale';
import { configurePortalLocalization, tPortal } from '../../web/common/localization.js';
import { INTERFACE_THEME_LOCALE_MESSAGES } from '../../web/common/interface-theme-locales.js';
import { CHROME_LOCALE_MESSAGES } from '../../web/common/chrome-locales.js';
import { NAVIGATION_LOCALE_MESSAGES } from '../../web/common/navigation-locales.js';
import { PANE_HEADER_LOCALE_MESSAGES } from '../../web/common/pane-header-locales.js';
import { POLICY_EDITOR_LOCALE_MESSAGES } from '../../web/common/policy-editor-locales.js';
import { PROPOSAL_LOCALE_MESSAGES } from '../../web/common/proposal-locales.js';
import { RESOURCE_SETTINGS_LOCALE_MESSAGES } from '../../web/common/resource-settings-locales.js';
import { REVIEW_LOCALE_MESSAGES } from '../../web/common/review-locales.js';
import { SHELL_STATUS_LOCALE_MESSAGES } from '../../web/common/shell-status-locales.js';

const FEATURE_CATALOGS = {
  chrome: CHROME_LOCALE_MESSAGES,
  navigation: NAVIGATION_LOCALE_MESSAGES,
  paneHeader: PANE_HEADER_LOCALE_MESSAGES,
  policyEditor: POLICY_EDITOR_LOCALE_MESSAGES,
  proposals: PROPOSAL_LOCALE_MESSAGES,
  resourceSettings: RESOURCE_SETTINGS_LOCALE_MESSAGES,
  review: REVIEW_LOCALE_MESSAGES,
  shellStatus: SHELL_STATUS_LOCALE_MESSAGES,
};

describe('feature locale catalogs', () => {
  beforeEach(() => {
    resetLocalization();
  });

  it('keeps the same keys in en, ru and es', () => {
    // The interface theme notice registers its own catalog, so only its keys are compared here.
    let catalogs = {
      ...FEATURE_CATALOGS,
      interfaceTheme: INTERFACE_THEME_LOCALE_MESSAGES,
    };
    for (let [name, catalog] of Object.entries(catalogs)) {
      let english = Object.keys(catalog.en).sort();
      for (let locale of [
        'ru',
        'es',
      ]) {
        assert.deepEqual(Object.keys(catalog[locale]).sort(), english, `${name} ${locale}`);
      }
    }
  });

  it('resolves every feature key through the Portal catalogs', () => {
    for (let locale of [
      'en',
      'ru',
      'es',
    ]) {
      configurePortalLocalization({
        settings: {
          localization: {
            mode: locale,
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
      for (let [name, catalog] of Object.entries(FEATURE_CATALOGS)) {
        for (let [key, text] of Object.entries(catalog[locale])) {
          if (/\{\w+\}/.test(text)) continue;
          assert.equal(tPortal(key.replace(/^portal\./, '')), text, `${name} ${locale} ${key}`);
        }
      }
    }
  });
});
