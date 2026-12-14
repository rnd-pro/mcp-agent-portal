// D13: panel text that stayed English in ru and es (Workflow Board columns, Resource groups, Resource policy, Settings,
// Projects, Ops events) now comes from the panel feature catalog, and library text the Portal cannot pass is matched
// by the DOM localizer through the merged catalogs.
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';
import { resetLocalization } from 'symbiote-ui/locale';
import { configurePortalLocalization, localizePortalTree, tPortal } from '../../web/common/localization.js';
import { PANEL_LOCALE_MESSAGES } from '../../web/common/panel-locales.js';
import { localizedColumnTitle } from '../../web/panels/WorkflowBoard/workflow-card-presentation.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function useLocale(locale) {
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
}

describe('panel locale catalog', () => {
  beforeEach(() => {
    resetLocalization();
  });

  it('keeps the same keys in en, ru and es and resolves them through tPortal', () => {
    let english = Object.keys(PANEL_LOCALE_MESSAGES.en).sort();
    for (let locale of [
      'en',
      'ru',
      'es',
    ]) {
      assert.deepEqual(Object.keys(PANEL_LOCALE_MESSAGES[locale]).sort(), english, locale);
      useLocale(locale);
      for (let [key, text] of Object.entries(PANEL_LOCALE_MESSAGES[locale])) {
        if (/\{\w+\}/.test(text)) continue;
        assert.equal(tPortal(key.replace(/^portal\./, '')), text, `${locale} ${key}`);
      }
    }
  });

  it('localizes built-in Workflow Board column titles and keeps owner-set titles', () => {
    useLocale('ru');
    assert.equal(localizedColumnTitle({
      id: 'backlog',
      title: 'Backlog',
    }), PANEL_LOCALE_MESSAGES.ru['portal.workflow.columnTitle.backlog']);
    assert.equal(localizedColumnTitle({
      id: 'backlog',
      title: 'Очередь релиза',
    }), 'Очередь релиза');
    assert.equal(localizedColumnTitle({
      id: 'custom-lane',
      title: 'Custom lane',
    }), 'Custom lane');
  });

  it('translates the library kanban empty-column text through the DOM localizer', () => {
    let { document } = parseHTML('<!doctype html><html><body><p>No cards in this column.</p></body></html>');
    useLocale('es');
    localizePortalTree(document.body);
    assert.equal(document.body.querySelector('p').textContent, PANEL_LOCALE_MESSAGES.es['portal.text.noCardsInColumn']);
  });

  it('leaves no English literal for the D13 labels in the panel sources', () => {
    let literals = {
      'web/panels/GroupManager/GroupManager.js': [
        '\'Access\'',
        '\'Timeout\'',
        '\'Drop agents here\'',
        '\'Add profile\'',
        '\'Provider reasoning effort\'',
        '\'Service tier\'',
      ],
      'web/panels/GroupManager/ResourcePolicy.tpl.js': [
        '>Layer<',
        '>Preview role<',
        '>Preview complexity<',
        '>Reload<',
      ],
      'web/panels/SettingsPanel/ProjectsRoot.js': [
        'Projects Root',
        'Choose...',
      ],
      'web/panels/SettingsPanel/SettingsPanel.tpl.js': [
        'Model Pool Provider Keys',
      ],
      'web/panels/SettingsPanel/SettingsPanel.js': [
        'Claude Code not installed',
      ],
      'web/panels/ProjectList/ProjectList.tpl.js': [
        'No projects registered.',
      ],
    };
    for (let [file, needles] of Object.entries(literals)) {
      let source = fs.readFileSync(path.join(ROOT, file), 'utf8');
      for (let needle of needles) {
        assert.equal(source.includes(needle), false, `${file} ${needle}`);
      }
    }
  });
});
