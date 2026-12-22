import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseHTML } from 'linkedom';
import {
  cloneLoadedGroups,
  modelReasoningEfforts,
  modelServiceTiers,
  profileSettingSummary,
  providerModelIds,
  reconcileModelSetting,
} from '../../web/panels/GroupManager/model-settings.js';
import { policyModelIds } from '../../src/node/server/routes/settings-routes.js';

let CODEX_MODELS = [
  {
    id: 'gpt-5.6-sol',
    hidden: false,
    isDefault: true,
    supportedReasoningEfforts: [
      { reasoningEffort: 'low' },
      { reasoningEffort: 'high' },
      { reasoningEffort: 'ultra' },
    ],
    serviceTiers: [{ id: 'priority' }],
  },
  {
    id: 'gpt-5.6-luna',
    hidden: false,
    supportedReasoningEfforts: [
      { reasoningEffort: 'low' },
      { reasoningEffort: 'max' },
    ],
    serviceTiers: [],
  },
  {
    id: 'codex-auto-review',
    hidden: true,
    supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
    serviceTiers: [],
  },
];

describe('GroupManager Codex settings', () => {
  it('merges custom and live models without exposing hidden catalog entries', () => {
    let models = providerModelIds({
      provider: 'codex',
      apiDefaults: ['default'],
      userModels: ['custom-codex'],
      codexModels: CODEX_MODELS,
    });

    assert.deepEqual(models, ['default', 'custom-codex', 'gpt-5.6-sol', 'gpt-5.6-luna']);
  });

  it('offers the routing policy models instead of a hardcoded list', () => {
    let policyModels = policyModelIds({
      models: {
        claude: {
          routine: 'claude-haiku-5-5',
          planning: 'claude-sonnet-5-5',
          architecture: 'claude-sonnet-5-5',
          premium: 'claude-opus-5-5',
        },
      },
    });
    assert.deepEqual(policyModels, {
      claude: [
        'claude-haiku-5-5',
        'claude-sonnet-5-5',
        'claude-opus-5-5',
      ],
    });
    let models = providerModelIds({
      provider: 'claude',
      apiDefaults: [
        {
          id: 'sonnet',
        },
      ],
      policyModels: policyModels.claude,
      userModels: [
        'my-model',
      ],
    });
    assert.deepEqual(models, [
      'default',
      'sonnet',
      'claude-haiku-5-5',
      'claude-sonnet-5-5',
      'claude-opus-5-5',
      'my-model',
    ]);
    let source = fs.readFileSync(new URL('../../web/panels/GroupManager/GroupManager.js', import.meta.url), 'utf8');
    assert.equal(source.includes('DEFAULT_MODELS'), false, 'GroupManager keeps no model list of its own');
  });

  it('uses model-specific choices and resets only unsupported dependent values', () => {
    let solReasoning = modelReasoningEfforts('codex', 'gpt-5.6-sol', CODEX_MODELS);
    let lunaReasoning = modelReasoningEfforts('codex', 'gpt-5.6-luna', CODEX_MODELS);
    let solTiers = modelServiceTiers('codex', 'gpt-5.6-sol', CODEX_MODELS);
    let lunaTiers = modelServiceTiers('codex', 'gpt-5.6-luna', CODEX_MODELS);

    assert.deepEqual(solReasoning, ['default', 'low', 'high', 'ultra']);
    assert.deepEqual(lunaReasoning, ['default', 'low', 'max']);
    assert.deepEqual(solTiers, ['default', 'priority']);
    assert.deepEqual(lunaTiers, ['default']);
    assert.deepEqual(modelReasoningEfforts('codex', 'default', CODEX_MODELS), solReasoning);
    assert.deepEqual(modelServiceTiers('codex', 'default', CODEX_MODELS), solTiers);
    assert.equal(reconcileModelSetting('low', lunaReasoning), 'low');
    assert.equal(reconcileModelSetting('ultra', lunaReasoning), 'default');
    assert.equal(reconcileModelSetting('priority', lunaTiers), 'default');
  });

  it('clones loaded profiles without deleting unknown values and formats card metadata', () => {
    let source = [{
      name: 'preservation-group',
      profiles: [{
        provider: 'codex',
        model: 'custom-codex',
        reasoningEffort: 'future-effort',
        serviceTier: 'future-tier',
      }],
    }];
    let loaded = cloneLoadedGroups(source);

    assert.notEqual(loaded, source);
    assert.notEqual(loaded[0].profiles, source[0].profiles);
    assert.equal(loaded[0].profiles[0].reasoningEffort, 'future-effort');
    assert.equal(loaded[0].profiles[0].serviceTier, 'future-tier');
    assert.equal(profileSettingSummary(loaded[0].profiles[0]), 'effort future-effort · tier future-tier');
  });

  it('serves realistic visible Codex metadata in demo mode', async () => {
    let previousDemoMode = process.env.AGENT_PORTAL_DEMO_MODE;
    process.env.AGENT_PORTAL_DEMO_MODE = '1';
    try {
      let { createServerDemoMode } = await import('../../src/node/server/demo-mode.js');
      let demo = createServerDemoMode({ projectRoot: '.' });
      let route = demo.routes['GET /api/settings/models'];
      let responseData;
      let response = {
        writeHead(status, headers) {
          assert.equal(status, 200);
          assert.equal(headers['Content-Type'], 'application/json');
        },
        end(data) { responseData = JSON.parse(data); },
      };

      await route({}, response);

      let sol = responseData.codexModels.find(model => model.id === 'gpt-5.6-sol');
      assert.ok(sol.supportedReasoningEfforts.some(option => option.reasoningEffort === 'ultra'));
      assert.ok(sol.serviceTiers.some(tier => tier.id === 'priority'));
      assert.equal(responseData.codexModels.some(model => model.hidden), false);
      let adapterResponse;
      let adapterRes = {
        writeHead() {},
        end(data) { adapterResponse = JSON.parse(data); },
      };
      await demo.routes['GET /api/adapter/types']({}, adapterRes);
      assert.ok(adapterResponse.metadata.codex);
      assert.deepEqual(
        adapterResponse.metadata.codex.parameters.find(parameter => parameter.id === 'serviceTier').optionsByModel.default,
        ['default', 'priority'],
      );
    } finally {
      if (previousDemoMode === undefined) delete process.env.AGENT_PORTAL_DEMO_MODE;
      else process.env.AGENT_PORTAL_DEMO_MODE = previousDemoMode;
    }
  });
});

class TestCSSStyleSheet {
  replaceSync(text) {
    this.cssText = text;
  }
}

function installDom() {
  let { window } = parseHTML('<!doctype html><html><body></body></html>');
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    customElements: window.customElements,
    Node: window.Node,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    MutationObserver: window.MutationObserver,
    Option: window.Option ?? function Option(text = '', value = text, _defaultSelected = false, selected = false) {
      let option = window.document.createElement('option');
      option.textContent = String(text);
      option.value = String(value);
      option.selected = Boolean(selected);
      return option;
    },
    CSSStyleSheet: TestCSSStyleSheet,
    CSS: {
      escape: (value) => String(value),
    },
  });
  window.document.adoptedStyleSheets = [];
  return window.document;
}

// linkedom selects expose a read-only value; emulate the browser contract over their options.
function emulateSelectValue(select) {
  let options = () => [...select.querySelectorAll('option')];
  Object.defineProperty(select, 'value', {
    get: () => (options().find(option => option.selected) || options()[0])?.value ?? '',
    set: (value) => {
      for (let option of options()) option.selected = option.value === value;
    },
  });
}

describe('GroupManager add-profile controls', () => {
  it('update the service tiers from the row provider when the provider or model changes', async () => {
    let document = installDom();
    let { GroupManager } = await import('../../web/panels/GroupManager/GroupManager.js');
    let board = document.createElement('div');
    board.innerHTML = `
      <select data-add-provider="alpha"><option value="codex" selected>codex</option></select>
      <select data-add-model="alpha"><option value="gpt-5.6-luna" selected>gpt-5.6-luna</option></select>
      <select data-add-reasoning="alpha"></select>
      <select data-add-service-tier="alpha"></select>
    `;
    board.querySelectorAll('select').forEach(emulateSelectValue);
    let manager = {
      ref: {
        board,
      },
      _codexModelsMetadata: CODEX_MODELS,
      _defaultModelsByProvider: {
        codex: ['default'],
      },
      _policyModelsByProvider: {},
      _modelsByProvider: {},
      querySelectorAll: (selector) => board.querySelectorAll(selector),
      _modelsFor: GroupManager.prototype._modelsFor,
      _syncAddProfileControls: GroupManager.prototype._syncAddProfileControls,
    };
    GroupManager.prototype._bindBoard.call(manager);

    let providerEl = board.querySelector('[data-add-provider]');
    let modelEl = board.querySelector('[data-add-model]');
    let serviceTierEl = board.querySelector('[data-add-service-tier]');
    let tierOptions = () => [...serviceTierEl.querySelectorAll('option')].map(option => option.value);

    providerEl.onchange();
    assert.deepEqual(tierOptions(), modelServiceTiers('codex', modelEl.value || 'default', CODEX_MODELS));

    modelEl.innerHTML = '<option value="gpt-5.6-sol" selected>gpt-5.6-sol</option>';
    modelEl.onchange();
    assert.deepEqual(tierOptions(), ['default', 'priority']);
  });
});

describe('GroupManager new group', () => {
  it('asks for the name in the library prompt, not the native one', async () => {
    let document = installDom();
    let nativePrompts = 0;
    window.prompt = () => {
      nativePrompts += 1;
      return null;
    };
    let { GroupManager } = await import('../../web/panels/GroupManager/GroupManager.js');
    let calls = [];
    let manager = {
      $: { groups: [] },
      _providers: ['codex'],
      _modelsFor: () => ['default', 'auto', 'fixture-model'],
      ref: {
        newBtn: {
          loading: false,
        },
      },
      _mcpCall: async (name, args) => {
        calls.push([name, args]);
      },
      loadGroups: async () => {},
      _flashStatus: () => {},
    };
    let created = GroupManager.prototype.showCreateForm.call(manager);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(nativePrompts, 0, 'no native prompt');
    let dialog = document.querySelector('dialog.sn-dialog-prompt');
    assert.ok(dialog, 'the library prompt is open');
    dialog.querySelector('input').value = '  reviewers  ';
    dialog.querySelector('[data-dialog-action="confirm"]').onclick();
    await new Promise(resolve => setImmediate(resolve));
    let consent = document.querySelector('dialog.sn-dialog-confirm');
    assert.match(consent.textContent, /fixture-model/);
    assert.equal(calls.length, 0);
    consent.querySelector('[data-dialog-action="confirm"]').onclick();
    await created;
    assert.equal(calls[0][0], 'create_group');
    assert.equal(calls[0][1].name, 'reviewers');
    assert.deepEqual(Object.keys(calls[0][1].roles), [
      'main', 'orchestrate', 'execute', 'audit', 'consult', 'subagent',
    ]);
    assert.equal(calls[0][1].roles.subagent.approval_mode, 'auto_edit');
    assert.equal(manager.ref.newBtn.loading, false);
  });
});

describe('GroupManager standard role columns', () => {
  it('keeps empty roles unbound until selection and clears the last removed profile', async () => {
    let document = installDom();
    let { GroupManager } = await import('../../web/panels/GroupManager/GroupManager.js');
    let base = { provider: 'codex', model: 'base-model' };
    let roles = ['main', 'orchestrate', 'execute', 'audit', 'consult'];
    let group = {
      name: 'team',
      ...base,
      profiles: [base],
      roles: Object.fromEntries(roles.map(name => [name, { ...base }])),
    };
    let board = document.createElement('div');
    board.innerHTML = `
      <select data-add-provider="subagent"><option value="codex" selected>codex</option></select>
      <select data-add-model="subagent"><option value="chosen" selected>chosen</option></select>
    `;
    let manager = new GroupManager();
    Object.defineProperty(manager, '$', { value: { groups: [group] } });
    Object.defineProperty(manager, 'ref', { value: { board } });
    manager._activeGroupName = 'team';
    manager.renderBoard = () => {};
    manager._flashStatus = () => {};
    let saved;
    manager._mcpCall = async (name, payload) => { saved = JSON.parse(JSON.stringify(payload)); };
    manager._roleColumnsFor(group);
    group.roles.audit.timeout = 60;
    await manager._commitEdit(group.roles.audit, () => {});
    assert.equal(saved.roles.audit.model, 'base-model');
    assert.equal(saved.roles.subagent.provider, undefined);
    assert.equal(saved.roles.subagent.model, undefined);
    assert.deepEqual(saved.roles.subagent.profiles, []);

    await manager._addProfile('subagent');
    assert.equal(saved.roles.subagent.model, 'chosen');
    let reloaded = structuredClone(saved);
    manager.$.groups = [reloaded];
    manager._roleColumnsFor(reloaded);
    await manager._removeProfile('subagent', 0);
    assert.equal(saved.roles.subagent.provider, undefined);
    assert.equal(saved.roles.subagent.model, undefined);
    assert.deepEqual(saved.roles.subagent.profiles, []);
  });

  it('fills legacy groups, protects standard columns and saves before assigning subagents', async () => {
    installDom();
    let { GroupManager } = await import('../../web/panels/GroupManager/GroupManager.js');
    let group = {
      name: 'team',
      provider: 'codex',
      reasoningEffort: 'low',
      profiles: [{ provider: 'codex', model: 'custom' }],
      roles: {
        custom: {
          reasoningEffort: 'high',
          profiles: [{ provider: 'claude', model: 'sonnet' }],
        },
      },
    };
    let agent = { slug: 'worker', columns: {} };
    let calls = [];
    let manager = new GroupManager();
    Object.defineProperty(manager, '$', { value: { groups: [group], agents: [agent] } });
    manager._activeGroupName = 'team';
    manager._dragAgent = { slug: 'worker' };
    manager.renderBoard = () => {};
    manager._flashStatus = () => {};
    manager._mcpCall = async (name, payload) => { calls.push([name, payload]); };
    assert.deepEqual(manager._roleColumnsFor(group).map(role => role.name), [
      'main', 'orchestrate', 'execute', 'audit', 'consult', 'subagent', 'custom',
    ]);
    await manager._deleteGroup('subagent');
    assert.ok(group.roles.subagent);
    assert.equal(calls.length, 0);
    let previousFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      calls.push([url, JSON.parse(options.body)]);
      return { ok: true, json: async () => ({ ok: true }) };
    };
    try {
      await manager._moveAgent('subagent');
      assert.equal(calls[0][0], 'create_group');
      assert.deepEqual(calls[0][1].roles.subagent.profiles, []);
      assert.equal(calls[0][1].roles.subagent.model, undefined);
      assert.equal(calls[0][1].reasoningEffort, 'low');
      assert.equal(calls[0][1].roles.custom.reasoningEffort, 'high');
      assert.deepEqual(calls[0][1].roles.custom.profiles, [{ provider: 'claude', model: 'sonnet' }]);
      assert.deepEqual(calls[1], [
        '/api/agents/resource-group', { agent: 'worker', resourceGroup: 'team', column: 'subagent' },
      ]);
      assert.equal(agent.columns.team, 'subagent');
      await manager._moveAgent('audit');
      await manager._moveAgent('subagent');
      assert.equal(calls.filter(([name]) => name === 'create_group').length, 1);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });
});
