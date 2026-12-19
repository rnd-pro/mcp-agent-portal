import { Symbiote } from '@symbiotejs/symbiote';
import { stateSync } from '../../state-sync.js';
import { mcpCall } from '../../common/mcp-call.js';
import { isAbortError, postJson, requestJson } from '../../common/http.js';
import { createLatest, loadInto } from '../../common/request-scope.js';
import { tPortal } from '../../common/localization.js';
import { offeredProviders } from '../../common/enabled-providers.js';
import template from './GroupManager.tpl.js';
import { buildHash, getRoute, parseQuery } from 'symbiote-ui/layout';
import { sharedUiStyles as cssShared, uiConfirm, uiPrompt } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/layout';
import 'symbiote-ui/board';
import cssLocal from './GroupManager.css.js';
import './ResourcePolicy.js';
import './IsolationView.js';
import './RoutingSimulator.js';
import { ResourceSections, sectionOf } from './resource-sections.js';
import {
  cloneLoadedGroups,
  modelReasoningEfforts,
  modelServiceTiers,
  profileSettingSummary,
  providerModelIds,
  reconcileModelSetting,
} from './model-settings.js';

const PROVIDERS = ['codex', 'claude', 'opencode', 'antigravity'];
const DEFAULT_CHAT_AGENT = 'orchestrator';
const DEFAULT_ROLE_COLUMNS = ['main', 'orchestrate', 'execute', 'audit', 'consult', 'subagent'];
const APPROVAL_MODES = ['yolo', 'auto_edit', 'plan'];
// The tolerances a group role may set (value of the key, in the unit shown): attempts and waits of the work run on its models.
const TOLERANCE_FIELDS = [
  ['maxAttempts', 'attempts'], ['environmentFailureLimit', 'attempts'], ['orchestratorReturnCap', 'attempts'],
  ['backoffMs', 'ms'], ['maxBackoffMs', 'ms'],
  ['auditStartRetries', 'attempts'], ['auditStartRetryMs', 'ms'], ['lostTaskResumeLimit', 'attempts'],
  ['runStaleMs', 'ms'], ['heartbeatFreshnessMs', 'ms'], ['columnStaleAgeMs', 'ms'],
];
const GROUPS_SCOPE = {
  project: 'global',
  tab: 'resource-groups',
  panel: 'group-manager',
  operation: 'groups',
};

function makeElement(tagName, className = '', text = '') {
  let node = document.createElement(tagName);
  if (className) node.className = className;
  if (text !== '') node.textContent = text;
  return node;
}

function makeIcon(name) {
  return makeElement('span', 'material-symbols-outlined', name);
}

function normalizeAgentColor(value) {
  let color = typeof value === 'string' ? value.trim() : '';
  if (!color || color.length > 80) return '';
  return globalThis.CSS?.supports?.('color', color) ? color : '';
}

function makeIconButton(className = '') {
  let button = makeElement('sn-button', className);
  button.setAttribute('variant', 'icon');
  return button;
}

/**
 * @param {string} key a catalog key with .one and .other forms
 * @param {number} count
 */
function countText(key, count) {
  return tPortal(`${key}.${count === 1 ? 'one' : 'other'}`, { count });
}

function makeOption(value, selected = false) {
  let option = document.createElement('option');
  option.value = value;
  option.textContent = value;
  option.selected = selected;
  return option;
}

export class GroupManager extends Symbiote {
  init$ = {
    groups: [],
    agents: [],
  };

  _modelsByProvider = {};
  _defaultModelsByProvider = {};
  _policyModelsByProvider = {};
  _dragProfile = null;
  _dragAgent = null;
  _pendingDeleteGroup = null;
  _activeGroupName = null;
  _hostActiveGroup = null;
  _presets = [];
  _deleteConfirmTimer = null;
  _groupsLoaded = false;
  _loads = createLatest();
  // Saves of one group run in edit order; the revision tells whether a failed save was superseded.
  _saveQueues = new Map();
  _editRevisions = new Map();
  _groupsWithMissingSubagent = new WeakSet();

  initCallback() {
    let region = this.ref.region;
    region.setAttribute('empty-text', tPortal('groups.empty'));
    region.setAttribute('partial-text', tPortal('groups.partial'));
    region.setAttribute('retry-text', tPortal('text.retry'));
    region.addEventListener('async-state-retry', () => this.loadGroups());
    this.ref.refreshBtn.onclick = () => this.loadGroups();
    this.ref.newBtn.onclick = () => this.showCreateForm();
    this._sections = new ResourceSections(this, {
      switcher: this.ref.sections,
      scope: this.ref.scope,
      unsaved: this.ref.unsaved,
      note: this.ref.sectionNote,
      policy: this.ref.policy,
      isolation: this.ref.isolation,
      simulator: this.ref.simulator,
      groupViews: [
        region,
        this.ref.newBtn,
        this.ref.refreshBtn,
      ],
    });
    this._sections.init();
    this._stopHostGroup = stateSync.on('settings', settings => {
      let active = settings?.agentPortal?.activeResourceGroup;
      if (!active || active === this._hostActiveGroup) return;
      this._hostActiveGroup = active;
      if (this._groupsLoaded) this.renderBoard();
    });
    this.loadGroups();
    // `?view=<section>&layer=<project>` opens a section on a project's layer; `view=policy` (the board and inspector links) opens Routing.
    this.sub('ROUTER/panel', () => this.#syncSectionRoute());
    this.sub('ROUTER/query', () => this.#syncSectionRoute());
  }

  destroyCallback() {
    this._stopHostGroup?.();
    this._loads.dispose();
    clearTimeout(this._deleteConfirmTimer);
    clearTimeout(this._statusTimer);
  }

  #syncSectionRoute() {
    if (getRoute().panel !== 'resource-groups') return;
    let query = parseQuery(getRoute().query || '');
    this._sections.show(sectionOf(query.view), query.layer || null);
  }

  _mcpCall(toolName, args = {}, options = {}) {
    return mcpCall('agent-pool', toolName, args, options);
  }

  // The first load shows a placeholder; a refresh keeps the groups on screen with a progress bar.
  /** @returns {Promise<void>} */
  async loadGroups() {
    let partial = false;
    // Models and agents only enrich the groups: without them the groups still show, marked partial.
    let optional = (request, fallback) => request.catch((error) => {
      if (isAbortError(error)) throw error;
      partial = true;
      return fallback;
    });
    let region = this.ref.region;
    region.setAttribute('failed-text', tPortal(this._groupsLoaded ? 'groups.refreshFailed' : 'groups.loadFailed'));
    await loadInto(region, this._loads, GROUPS_SCOPE, ({ signal }) => Promise.all([
      requestJson('/api/settings/groups?bindings=1', { signal, cache: 'no-store' }),
      optional(requestJson('/api/settings/models', { signal }), { userModels: {} }),
      optional(requestJson(`/api/agents?ts=${Date.now()}`, {
        signal,
        cache: 'no-store',
      }), { agents: [] }),
    ]), {
      apply: ([settingsInfo, modelsInfo, agentsInfo]) => {
        this._groupsLoaded = true;
        this._presets = settingsInfo.presets || [];
        this._hostActiveGroup = settingsInfo.active || null;
        this._activeGroupName ??= this._hostActiveGroup;
        this._providers = offeredProviders(PROVIDERS, modelsInfo.providers);
        this._modelsByProvider = modelsInfo.userModels || {};
        this._defaultModelsByProvider = modelsInfo.defaultModels || {};
        this._policyModelsByProvider = modelsInfo.policyModels || {};
        this._codexModelsMetadata = modelsInfo.codexModels || [];
        this._codexDiscovery = modelsInfo.codexDiscovery || null;
        this.$.groups = cloneLoadedGroups(settingsInfo.groups);
        this.$.agents = Array.isArray(agentsInfo.agents) ? agentsInfo.agents.map(agent => ({ ...agent })) : [];
        this.renderBoard();
        // A provider the policy disables is not offered, so its discovery is no concern here.
        if (this._codexDiscovery?.error && this._providers.includes('codex')) {
          this._flashStatus(tPortal('groupBoard.discoveryFailed', { error: this._codexDiscovery.error }), 'error');
        }
      },
      isEmpty: () => !this._presets.length && this.$.groups.length === 0,
      isPartial: () => partial,
    });
  }

  _modelsFor(provider) {
    return providerModelIds({
      provider,
      apiDefaults: this._defaultModelsByProvider[provider] || [],
      policyModels: this._policyModelsByProvider[provider] || [],
      userModels: this._modelsByProvider[provider] || [],
      codexModels: this._codexModelsMetadata || [],
    });
  }

  _activeGroup() {
    let groups = this.$.groups || [];
    if (!groups.length) {
      this._activeGroupName = null;
      return null;
    }
    let found = groups.find(item => item.name === this._activeGroupName);
    if (found) return found;
    this._activeGroupName = groups[0].name;
    return groups[0];
  }

  _ensureGroupRoles(group) {
    if (!group) return {};
    if (!group.roles || typeof group.roles !== 'object' || Array.isArray(group.roles)) {
      group.roles = {};
    }
    if (!group.roles.subagent) this._groupsWithMissingSubagent.add(group);
    let baseProfiles = this._profilesFor(group).map(p => ({ ...p }));
    for (let roleKey of DEFAULT_ROLE_COLUMNS) {
      if (!group.roles[roleKey]) {
        group.roles[roleKey] = {
          provider: group.provider || baseProfiles[0]?.provider || 'codex',
          model: group.model || baseProfiles[0]?.model || null,
          profiles: baseProfiles.map(p => ({ ...p })),
          rotation_mode: group.rotation_mode || 'error_fallback',
          approval_mode: roleKey === 'audit' || roleKey === 'consult' ? 'plan' : (group.approval_mode || 'auto_edit'),
          max_agents: group.max_agents ?? null,
          timeout: group.timeout ?? null,
        };
      }
    }
    return group.roles;
  }

  _roleColumnsFor(group) {
    let roles = this._ensureGroupRoles(group);
    let orderedKeys = [
      ...DEFAULT_ROLE_COLUMNS.filter(key => key in roles),
      ...Object.keys(roles).filter(key => !DEFAULT_ROLE_COLUMNS.includes(key)),
    ];
    return orderedKeys.map((roleKey) => {
      let entry = roles[roleKey];
      entry.name = roleKey;
      entry._isRoleColumn = true;
      entry._parentGroup = group;
      return entry;
    });
  }

  _renderGroupTabs(groups, activeGroup) {
    let bar = this.ref.groupTabs;
    if (!bar) return;
    bar.hidden = !activeGroup && !this._presets.length;
    // Each tab also takes a dropped agent, which moves it into that group.
    let tabs = makeElement('sn-segmented-control');
    if (activeGroup) tabs.setAttribute('value', activeGroup.name);
    let names = new Set([...this._presets, ...groups.map(group => group.name)]);
    tabs.replaceChildren(...[...names].map(name => {
      let group = groups.find(group => group.name === name);
      if (!group) {
        let setup = makeElement('button', '', name + ' +');
        setup.type = 'button';
        setup.value = name;
        setup.title = tPortal('hostControl.setup', { name });
        return setup;
      }
      let tab = makeElement('button', '', group.name);
      tab.type = 'button';
      tab.value = group.name;
      if (!this._cloudAgents()) tab.dataset.agentDropGroup = group.name;
      if (group.name === this._hostActiveGroup) tab.dataset.hostActive = '';
      return tab;
    }));
    tabs.addEventListener('sn-segmented-change', (event) => {
      let name = /** @type {CustomEvent} */ (event).detail.value;
      if (!groups.some(group => group.name === name)) {
        tabs.setAttribute('value', this._activeGroupName ?? '');
        this.showCreateForm(name);
        return;
      }
      if (this._activeGroupName === name) return;
      this._activeGroupName = name;
      this._clearDeleteIntent(false);
      this.renderBoard();
    });

    if (!activeGroup) {
      bar.replaceChildren(tabs);
      return;
    }
    let actions = makeElement('div', 'gm-group-tabs-actions');
    let activeControl;
    if (activeGroup.name === this._hostActiveGroup) {
      activeControl = makeElement('sn-badge', '', tPortal('groupBoard.active'));
      activeControl.setAttribute('variant', 'success');
    } else {
      activeControl = makeElement('sn-button', '', tPortal('groupBoard.setActive'));
      activeControl.setAttribute('size', 'sm');
      activeControl.setAttribute('variant', 'ghost');
      activeControl.onclick = () => this._setHostActiveGroup(activeGroup.name);
    }

    let addRoleButton = makeElement('sn-button', '', tPortal('groupBoard.addRole'));
    addRoleButton.setAttribute('size', 'sm');
    addRoleButton.setAttribute('variant', 'ghost');
    addRoleButton.onclick = () => this._addRoleColumn(activeGroup);

    let deleteArmed = this._pendingDeleteGroup === `group:${activeGroup.name}`;
    let deleteButton = makeIconButton('gm-column-delete');
    deleteButton.title = tPortal(deleteArmed ? 'groupBoard.deleteConfirm' : 'groupBoard.delete', { name: activeGroup.name });
    if (deleteArmed) deleteButton.dataset.deleteArmed = 'true';
    deleteButton.replaceChildren(makeIcon(deleteArmed ? 'delete_forever' : 'delete'));
    deleteButton.onclick = () => this._requestDeleteGroup(`group:${activeGroup.name}`);

    let copyButton = action => {
      let control = makeElement('sn-button', '', tPortal('hostControl.' + action));
      control.setAttribute('size', 'sm');
      control.setAttribute('variant', 'ghost');
      control.onclick = () => this.showCreateForm('', action);
      return control;
    };
    actions.replaceChildren(activeControl, addRoleButton, copyButton('clone'));
    if (!this._presets.includes(activeGroup.name) && activeGroup.name !== this._hostActiveGroup) {
      actions.append(copyButton('rename'), deleteButton);
    }
    bar.replaceChildren(tabs, actions);
  }

  async _setHostActiveGroup(groupName) {
    let previous = this._hostActiveGroup;
    this._hostActiveGroup = groupName;
    this.renderBoard();
    try {
      await this._saveQueues.get(groupName);
      await postJson('/api/settings/groups', { action: 'activate', name: groupName });
      this._flashStatus(tPortal('groupBoard.activeSet', { name: groupName }));
    } catch (err) {
      this._hostActiveGroup = previous;
      this.renderBoard();
      this._flashStatus(err.message, 'error');
    }
  }

  async _addRoleColumn(group) {
    let raw = (await uiPrompt(tPortal('groupBoard.newRole')))?.trim().toLowerCase();
    if (!raw) return;
    let roles = this._ensureGroupRoles(group);
    if (Object.hasOwn(roles, raw)) return;
    let baseProfiles = this._profilesFor(group).map(p => ({ ...p }));
    roles[raw] = {
      provider: group.provider || baseProfiles[0]?.provider || 'codex',
      model: group.model || baseProfiles[0]?.model || null,
      profiles: baseProfiles,
      rotation_mode: group.rotation_mode || 'error_fallback',
      approval_mode: group.approval_mode || 'auto_edit',
      max_agents: group.max_agents ?? null,
      timeout: group.timeout ?? null,
    };
    await this._commitEdit([group], () => {
      delete roles[raw];
    });
  }

  renderBoard() {
    let groups = this.$.groups || [];
    let region = this.ref.region;
    // An edit that empties or refills the board settles the region; a load in progress settles it itself.
    if (['ready', 'empty'].includes(region.getAttribute('state'))) {
      region.setAttribute('state', groups.length || this._presets.length ? 'ready' : 'empty');
    }
    if (groups.length === 0) {
      this._renderGroupTabs([], null);
      this.ref.board.setBoard({ columns: [] });
      this.ref.groupAgents.hidden = true;
      this.ref.unassigned.hidden = true;
      return;
    }

    let activeGroup = this._activeGroup();
    this._renderGroupTabs(groups, activeGroup);
    let roleColumns = this._roleColumnsFor(activeGroup);

    this.ref.board.setBoard({
      id: `resource-group-${activeGroup.name}`,
      title: activeGroup.name,
      columns: roleColumns.map(roleCol => ({
        id: `${activeGroup.name}:${roleCol.name}`,
        title: roleCol.name,
        description: roleCol.model_tier || `${activeGroup.name} · ${roleCol.name}`,
        count: this._profilesFor(roleCol).length,
        groupName: roleCol.name,
      })),
    }, {
      renderColumnHeader: (column) => {
        let roleCol = this._findGroup(column.raw.groupName);
        if (!roleCol) return null;
        let rendered = this._renderColumn(roleCol);
        return rendered.querySelector('.gm-column-head');
      },
      renderColumnBody: (column) => {
        let roleCol = this._findGroup(column.raw.groupName);
        if (!roleCol) return null;
        let rendered = this._renderColumn(roleCol);
        return Array.from(rendered.children).slice(1);
      },
    });
    if (this._cloudAgents()) this.ref.groupAgents.hidden = true;
    else this._renderGroupAgents(activeGroup);
    this._renderUnassignedAgents(groups);
    this._bindBoard();
  }

  _cloudAgents() {
    return Boolean(this.$.agents?.[0]?.columns);
  }

  _agentColumn(agent, group) {
    if (!agent.columns) return null;
    let column = Object.hasOwn(agent.columns, group.name)
      ? agent.columns[group.name]
      : agent.resourceGroup;
    return column && Object.hasOwn(group.roles, column) ? column : null;
  }

  _groupAgents(group) {
    return (this.$.agents || [])
      .filter(agent => !agent.columns && agent.resourceGroup === group.name)
      .sort((a, b) => a.slug.localeCompare(b.slug));
  }

  _unassignedAgents(groups) {
    let groupNames = new Set(groups.map(group => group.name));
    let active = this._activeGroup();
    return (this.$.agents || [])
      .filter(agent => agent.columns
        ? !this._agentColumn(agent, active)
        : !agent.resourceGroup || !groupNames.has(agent.resourceGroup))
      .sort((a, b) => a.slug.localeCompare(b.slug));
  }

  _profilesFor(group) {
    return group.profiles?.length
      ? group.profiles
      : [{ provider: group.provider || 'codex', model: group.model || 'default', inherited: true }];
  }

  // Agents belong to a group, not to one of its role columns, so they stand above the board.
  _renderGroupAgents(group) {
    let agents = this._groupAgents(group);
    this._renderAgentStrip(this.ref.groupAgents, {
      heading: `${tPortal('text.agents')}: ${group.name}`,
      agents,
      groupName: group.name,
    });
    this.ref.groupAgents.hidden = false;
  }

  _renderUnassignedAgents(groups) {
    let agents = this._unassignedAgents(groups);
    let panel = this.ref.unassigned;
    panel.hidden = !agents.length && !this._cloudAgents();
    if (panel.hidden) {
      panel.replaceChildren();
      return;
    }
    this._renderAgentStrip(panel, {
      heading: tPortal('groups.unassignedAgents'),
      agents,
      groupName: null,
    });
  }

  _renderAgentStrip(panel, { heading, agents, groupName }) {
    let label = makeElement('sn-section-header');
    label.setAttribute('heading', heading);
    let list = makeElement('div', 'gm-agent-list gm-agent-list-pool');
    list.dataset.agentDropGroup = groupName || 'none';
    list.replaceChildren(
      ...(agents.length
        ? agents.map(agent => this._renderAgent(agent, groupName))
        : [makeElement('div', 'gm-agent-empty', tPortal('groupBoard.dropAgents'))]),
    );
    panel.replaceChildren(label, list);
  }

  _renderColumn(group) {
    let profiles = this._profilesFor(group);
    let rotation = group.rotation_mode || 'error_fallback';
    let provider = group.provider || 'codex';
    let models = this._modelsFor(provider);

    let column = makeElement('section', 'gm-column');
    column.dataset.group = group.name;
    column.dataset.status = group.status || 'idle';

    let header = makeElement('header', 'gm-column-head');
    let titleWrap = document.createElement('div');
    let title = makeElement('h2', '', group.name);
    let description = group.description ? makeElement('p', 'gm-description', group.description) : null;
    let meta = makeElement('div', 'gm-meta');
    meta.append(makeElement('span', '', group.model_tier || tPortal('groupBoard.resourceGroup')));
    meta.append(makeElement('span', '', countText('groupBoard.models', profiles.length)));
    if (group.max_agents) meta.append(makeElement('span', '', tPortal('groupBoard.maxAgents', { count: group.max_agents })));
    if (group.policy) meta.append(makeElement('span', '', group.policy));
    if (group.approval_mode) meta.append(makeElement('span', '', group.approval_mode));
    if (group.timeout) meta.append(makeElement('span', '', `${group.timeout}s`));
    titleWrap.replaceChildren(...[title, description, meta].filter(Boolean));

    let deleteArmed = this._pendingDeleteGroup === group.name;
    if (deleteArmed) column.dataset.deleteArmed = 'true';

    let deleteButton = makeIconButton('gm-column-delete');
    deleteButton.title = tPortal(deleteArmed ? 'groupBoard.deleteConfirm' : 'groupBoard.delete', { name: group.name });
    deleteButton.dataset.deleteGroup = group.name;
    if (deleteArmed) deleteButton.dataset.deleteArmed = 'true';
    deleteButton.replaceChildren(makeIcon(deleteArmed ? 'delete_forever' : 'delete'));
    // A default role column is always part of a group: deleting it would only bring it back.
    header.replaceChildren(...[titleWrap, DEFAULT_ROLE_COLUMNS.includes(group.name) ? null : deleteButton].filter(Boolean));

    let config = makeElement('div', 'gm-column-config');
    let rotationLabel = document.createElement('label');
    let rotationText = makeElement('span', '', tPortal('text.rotation'));
    let rotationSelect = document.createElement('select');
    rotationSelect.dataset.field = 'rotation_mode';
    rotationSelect.dataset.group = group.name;
    rotationSelect.replaceChildren(
      makeOption('error_fallback', rotation === 'error_fallback'),
      makeOption('round_robin', rotation === 'round_robin'),
    );
    rotationSelect.options[0].textContent = tPortal('text.fallbackOnError');
    rotationSelect.options[1].textContent = tPortal('text.taskRoundRobin');
    rotationLabel.replaceChildren(rotationText, rotationSelect);

    let maxLabel = document.createElement('label');
    let maxText = makeElement('span', '', tPortal('text.max'));
    let maxInput = document.createElement('input');
    maxInput.dataset.field = 'max_agents';
    maxInput.dataset.group = group.name;
    maxInput.type = 'number';
    maxInput.min = '1';
    maxInput.value = group.max_agents || '';
    maxInput.placeholder = tPortal('groupBoard.unlimited');
    maxLabel.replaceChildren(maxText, maxInput);

    let approvalLabel = document.createElement('label');
    let approvalText = makeElement('span', '', tPortal('groupBoard.access'));
    let approvalSelect = document.createElement('select');
    approvalSelect.dataset.field = 'approval_mode';
    approvalSelect.dataset.group = group.name;
    approvalSelect.replaceChildren(...APPROVAL_MODES.map(mode => makeOption(mode, mode === group.approval_mode)));
    approvalLabel.replaceChildren(approvalText, approvalSelect);

    let timeoutLabel = document.createElement('label');
    let timeoutText = makeElement('span', '', tPortal('groupBoard.timeout'));
    let timeoutInput = document.createElement('input');
    timeoutInput.dataset.field = 'timeout';
    timeoutInput.dataset.group = group.name;
    timeoutInput.type = 'number';
    timeoutInput.min = '0';
    timeoutInput.value = group.timeout || '';
    timeoutInput.placeholder = tPortal('groupBoard.default');
    timeoutLabel.replaceChildren(timeoutText, timeoutInput);

    config.replaceChildren(rotationLabel, maxLabel, approvalLabel, timeoutLabel);

    let tolerances = makeElement('details', 'gm-tolerances');
    let tolerancesTitle = document.createElement('summary');
    tolerancesTitle.textContent = tPortal('groupBoard.tolerances');
    tolerances.replaceChildren(tolerancesTitle, ...TOLERANCE_FIELDS.map(([key, unit]) => {
      let label = document.createElement('label');
      let text = makeElement('span', '', tPortal(`groupBoard.tolerance.${key}`));
      let input = document.createElement('input');
      input.type = 'number';
      input.min = '1';
      input.dataset.tolerance = key;
      input.dataset.group = group.name;
      input.value = group.tolerances?.[key] ?? '';
      input.placeholder = tPortal('groupBoard.default');
      input.title = unit === 'ms' ? tPortal('groupBoard.toleranceMs') : tPortal('groupBoard.toleranceCount');
      label.replaceChildren(text, input);
      return label;
    }));
    config.append(tolerances);

    let profileList = makeElement('div', 'gm-profile-list');
    profileList.dataset.dropGroup = group.name;
    profileList.replaceChildren(
      ...profiles.map((profile, index) => this._renderProfile(group, profile, index)),
    );

    let providers = this._providers ?? PROVIDERS;
    let addProvider = providers.includes(provider) ? provider : providers[0] || provider;
    let addModels = addProvider === provider ? models : this._modelsFor(addProvider);
    let addProfile = makeElement('div', 'gm-add-profile');
    addProfile.dataset.provider = addProvider;
    let providerSelect = document.createElement('select');
    providerSelect.dataset.addProvider = group.name;
    providerSelect.setAttribute('aria-label', tPortal('groupBoard.provider'));
    providerSelect.replaceChildren(...providers.map(p => makeOption(p, p === addProvider)));

    let modelSelect = document.createElement('select');
    modelSelect.dataset.addModel = group.name;
    modelSelect.setAttribute('aria-label', tPortal('groupBoard.model'));
    modelSelect.replaceChildren(...addModels.map(m => makeOption(m)));

    let activeModel = addModels[0] || 'default';

    let reasoningSelect = document.createElement('select');
    reasoningSelect.dataset.addReasoning = group.name;
    reasoningSelect.title = tPortal('groupBoard.reasoningEffort');
    let reasoningLevels = modelReasoningEfforts(addProvider, activeModel, this._codexModelsMetadata);
    reasoningSelect.replaceChildren(...reasoningLevels.map(level => makeOption(level)));
    reasoningSelect.hidden = reasoningLevels.length === 0;
    reasoningSelect.disabled = reasoningLevels.length === 0;

    let serviceTierSelect = document.createElement('select');
    serviceTierSelect.dataset.addServiceTier = group.name;
    serviceTierSelect.title = tPortal('groupBoard.serviceTier');
    let serviceTiers = modelServiceTiers(addProvider, activeModel, this._codexModelsMetadata);
    serviceTierSelect.replaceChildren(...serviceTiers.map(tier => makeOption(tier)));
    serviceTierSelect.hidden = serviceTiers.length === 0;
    serviceTierSelect.disabled = serviceTiers.length === 0;

    let addButton = makeIconButton();
    addButton.title = tPortal('groupBoard.addProfile');
    addButton.dataset.addProfile = group.name;
    addButton.replaceChildren(makeIcon('add'));
    addProfile.replaceChildren(providerSelect, modelSelect, reasoningSelect, serviceTierSelect, addButton);

    column.replaceChildren(header, config, profileList, addProfile);
    if (this._cloudAgents()) {
      let active = this._activeGroup();
      let agents = this.$.agents.filter(agent => this._agentColumn(agent, active) === group.name);
      let list = makeElement('div', 'gm-agent-list');
      list.dataset.agentDropGroup = group.name;
      list.replaceChildren(...agents.map(agent => this._renderAgent(agent, group.name)));
      if (!agents.length) list.append(makeElement('div', 'gm-agent-empty', tPortal('groupBoard.dropAgents')));
      column.append(list);
    }
    return column;
  }

  _renderAgent(agent, groupName) {
    let card = makeElement('article', 'gm-agent-card');
    card.draggable = true;
    card.dataset.agentSlug = agent.slug;
    card.dataset.agentGroup = groupName || 'none';
    if (agent.slug === DEFAULT_CHAT_AGENT) card.dataset.defaultChat = 'true';

    let iconWrap = makeElement('div', 'gm-agent-icon');
    let color = normalizeAgentColor(agent.color);
    if (color) iconWrap.style.setProperty('--gm-agent-color', color);
    iconWrap.replaceChildren(makeIcon(agent.icon || 'smart_toy'));

    let main = makeElement('div', 'gm-agent-main');
    let slug = makeElement('div', 'gm-agent-slug', agent.slug);
    let meta = makeElement('div', 'gm-agent-meta');
    meta.append(makeElement('span', '', agent.role || tPortal('groupBoard.agentRole')));
    if (agent.slug === DEFAULT_CHAT_AGENT) {
      meta.append(makeElement('span', 'gm-agent-default', tPortal('groupBoard.defaultChat')));
    }
    main.replaceChildren(slug, meta);

    let editButton = makeIconButton('gm-agent-edit');
    editButton.title = tPortal('groupBoard.editAgent', { slug: agent.slug });
    editButton.dataset.agentEdit = agent.slug;
    editButton.draggable = false;
    editButton.replaceChildren(makeIcon('edit_note'));

    card.replaceChildren(iconWrap, main, editButton);
    return card;
  }

  _renderProfile(group, profile, index) {
    let provider = profile.provider || group.provider || 'codex';
    let model = profile.model || group.model || 'default';
    let card = makeElement('article', `gm-profile ${profile.inherited ? 'inherited' : ''}`.trim());
    card.draggable = !profile.inherited;
    card.dataset.group = group.name;
    card.dataset.index = String(index);

    let iconName = provider === 'claude'
      ? 'hub'
      : provider === 'opencode'
        ? 'route'
        : provider === 'antigravity'
          ? 'rocket_launch'
          : 'terminal';
    let iconWrap = makeElement('div', 'gm-profile-icon');
    iconWrap.replaceChildren(makeIcon(iconName));

    let main = makeElement('div', 'gm-profile-main');
    let providerNode = makeElement('div', 'gm-profile-provider', profile.label || provider);
    let modelNode = makeElement('div', 'gm-profile-model', model);
    modelNode.title = model;
    let settingSummary = profileSettingSummary(profile);
    let detailNode = settingSummary ? makeElement('div', 'gm-profile-meta-line', settingSummary) : null;
    main.replaceChildren(...[providerNode, modelNode, detailNode].filter(Boolean));

    if (profile.inherited) {
      card.replaceChildren(iconWrap, main);
      return card;
    }

    let removeButton = makeIconButton('gm-profile-remove');
    removeButton.title = tPortal('text.removeProfile');
    removeButton.dataset.removeGroup = group.name;
    removeButton.dataset.removeIndex = String(index);
    removeButton.replaceChildren(makeIcon('close'));
    card.replaceChildren(iconWrap, main, removeButton);
    return card;
  }

  _bindBoard() {
    this.ref.board.querySelectorAll('[data-field]').forEach(el => {
      el.onchange = async () => {
        let group = this._findGroup(el.dataset.group);
        if (!group) return;
        let previous = group[el.dataset.field];
        let value = el.type === 'number' ? (el.value ? Number(el.value) : null) : el.value;
        group[el.dataset.field] = value;
        await this._commitEdit([group], () => {
          group[el.dataset.field] = previous;
        });
      };
    });

    this.ref.board.querySelectorAll('[data-tolerance]').forEach(el => {
      el.onchange = async () => {
        let group = this._findGroup(el.dataset.group);
        if (!group) return;
        let previous = group.tolerances;
        let next = { ...previous };
        let value = Number(el.value);
        if (el.value && Number.isInteger(value) && value >= 1) next[el.dataset.tolerance] = value;
        else delete next[el.dataset.tolerance];
        group.tolerances = Object.keys(next).length ? next : null;
        await this._commitEdit([group], () => {
          group.tolerances = previous;
        });
      };
    });

    this.ref.board.querySelectorAll('[data-add-provider]').forEach(providerEl => {
      providerEl.onchange = () => {
        let modelEl = this.ref.board.querySelector(`[data-add-model="${CSS.escape(providerEl.dataset.addProvider)}"]`);
        let reasoningEl = this.ref.board.querySelector(`[data-add-reasoning="${CSS.escape(providerEl.dataset.addProvider)}"]`);
        let serviceTierEl = this.ref.board.querySelector(`[data-add-service-tier="${CSS.escape(providerEl.dataset.addProvider)}"]`);
        if (!modelEl) return;
        this._syncAddProfileControls(providerEl, modelEl, reasoningEl, serviceTierEl);
      };
    });

    this.ref.board.querySelectorAll('[data-add-model]').forEach(modelEl => {
      modelEl.onchange = () => {
        let providerEl = this.ref.board.querySelector(`[data-add-provider="${CSS.escape(modelEl.dataset.addModel)}"]`);
        let reasoningEl = this.ref.board.querySelector(`[data-add-reasoning="${CSS.escape(modelEl.dataset.addModel)}"]`);
        let serviceTierEl = this.ref.board.querySelector(`[data-add-service-tier="${CSS.escape(modelEl.dataset.addModel)}"]`);
        let provider = providerEl?.value || 'codex';
        let activeModel = modelEl.value || 'default';

        if (reasoningEl) {
          let previousReasoning = reasoningEl.value;
          let reasoningLevels = modelReasoningEfforts(provider, activeModel, this._codexModelsMetadata);
          reasoningEl.replaceChildren(...reasoningLevels.map(level => makeOption(level)));
          reasoningEl.hidden = reasoningLevels.length === 0;
          reasoningEl.disabled = reasoningLevels.length === 0;
          reasoningEl.value = reconcileModelSetting(previousReasoning, reasoningLevels);
        }

        if (serviceTierEl) {
          let previousServiceTier = serviceTierEl.value;
          let serviceTiers = modelServiceTiers(provider, activeModel, this._codexModelsMetadata);
          serviceTierEl.replaceChildren(...serviceTiers.map(tier => makeOption(tier)));
          serviceTierEl.hidden = serviceTiers.length === 0;
          serviceTierEl.disabled = serviceTiers.length === 0;
          serviceTierEl.value = reconcileModelSetting(previousServiceTier, serviceTiers);
        }
      };
    });

    this.ref.board.querySelectorAll('[data-add-profile]').forEach(btn => {
      btn.onclick = () => this._addProfile(btn.dataset.addProfile);
    });

    this.ref.board.querySelectorAll('[data-remove-group]').forEach(btn => {
      btn.onclick = () => this._removeProfile(btn.dataset.removeGroup, Number(btn.dataset.removeIndex));
    });

    this.ref.board.querySelectorAll('[data-delete-group]').forEach(btn => {
      btn.onclick = () => this._requestDeleteGroup(btn.dataset.deleteGroup);
    });

    /** @type {NodeListOf<HTMLElement>} */ (this.querySelectorAll('[data-agent-edit]')).forEach(btn => {
      btn.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        this._openAgentMarkdown(btn.dataset.agentEdit);
      };
    });

    this.ref.board.querySelectorAll('.gm-profile').forEach(card => {
      if (card.classList.contains('inherited')) return;
      card.ondragstart = (event) => {
        if (event.target?.closest?.('.gm-profile-remove')) {
          event.preventDefault();
          return;
        }
        this._dragProfile = { groupName: card.dataset.group, index: Number(card.dataset.index) };
        event.dataTransfer.effectAllowed = 'move';
      };
      card.ondragend = () => {
        this._dragProfile = null;
        this._clearProfileDropMarkers();
      };
    });

    this.ref.board.querySelectorAll('.gm-profile-list').forEach(list => {
      list.ondragover = (event) => {
        if (!this._dragProfile) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        list.classList.add('drag-over');
        this._markProfileDropTarget(list, event);
      };
      list.ondragleave = (event) => {
        if (event.relatedTarget && list.contains(event.relatedTarget)) return;
        list.classList.remove('drag-over');
        this._clearProfileDropMarkers(list);
      };
      list.ondrop = async (event) => {
        if (!this._dragProfile) return;
        event.preventDefault();
        let { index } = this._profileDropIndex(list, event);
        this._clearProfileDropMarkers();
        await this._moveProfile(list.dataset.dropGroup, index);
      };
    });

    /** @type {NodeListOf<HTMLElement>} */ (this.querySelectorAll('.gm-agent-card')).forEach(card => {
      card.ondragstart = (event) => {
        if (/** @type {Element | null} */ (event.target)?.closest?.('[data-agent-edit]')) {
          event.preventDefault();
          return;
        }
        this._dragAgent = {
          slug: card.dataset.agentSlug,
          groupName: card.dataset.agentGroup === 'none' ? null : card.dataset.agentGroup,
        };
        event.dataTransfer.effectAllowed = 'move';
      };
      card.ondragend = () => {
        this._dragAgent = null;
        this.querySelectorAll('.gm-agent-list.drag-over').forEach(el => el.classList.remove('drag-over'));
      };
    });

    /** @type {NodeListOf<HTMLElement>} */ (this.querySelectorAll('[data-agent-drop-group]')).forEach(list => {
      list.ondragover = (event) => {
        if (!this._dragAgent) return;
        event.preventDefault();
        list.classList.add('drag-over');
      };
      list.ondragleave = () => list.classList.remove('drag-over');
      list.ondrop = async (event) => {
        if (!this._dragAgent) return;
        event.preventDefault();
        list.classList.remove('drag-over');
        await this._moveAgent(list.dataset.agentDropGroup);
      };
    });
  }

  _openAgentMarkdown(agentSlug) {
    if (!agentSlug) return;
    let route = getRoute();
    let globals = parseQuery(route.query || '');
    let params = {
      ...(globals.project ? { project: globals.project } : {}),
      path: `.agent-portal/agents/${agentSlug}.md`,
    };
    window.location.hash = buildHash('skills', '', params);
  }

  // Board controls name a role column of the group on screen (prepared by _roleColumnsFor); other callers name a group.
  _findGroup(name) {
    let groups = this.$.groups || [];
    let roles = groups.find(group => group.name === this._activeGroupName)?.roles;
    if (roles && Object.hasOwn(roles, name)) return roles[name];
    return groups.find(group => group.name === name);
  }

  _syncAddProfileControls(providerEl, modelEl, reasoningEl, serviceTierEl) {
    let provider = providerEl?.value || 'codex';
    let previousModel = modelEl.value;
    let previousReasoning = reasoningEl?.value;
    let previousServiceTier = serviceTierEl?.value;
    let models = this._modelsFor(provider);
    modelEl.replaceChildren(...models.map(m => makeOption(m)));
    modelEl.value = models.includes(previousModel) ? previousModel : (models[0] || '');
    let addProfile = providerEl.closest?.('.gm-add-profile');
    if (addProfile) addProfile.dataset.provider = provider;

    let activeModel = modelEl.value || 'default';

    if (reasoningEl) {
      let reasoningLevels = modelReasoningEfforts(provider, activeModel, this._codexModelsMetadata);
      reasoningEl.replaceChildren(...reasoningLevels.map(level => makeOption(level)));
      reasoningEl.hidden = reasoningLevels.length === 0;
      reasoningEl.disabled = reasoningLevels.length === 0;
      reasoningEl.value = reconcileModelSetting(previousReasoning, reasoningLevels);
    }

    if (serviceTierEl) {
      let serviceTiers = modelServiceTiers(provider, activeModel, this._codexModelsMetadata);
      serviceTierEl.replaceChildren(...serviceTiers.map(tier => makeOption(tier)));
      serviceTierEl.hidden = serviceTiers.length === 0;
      serviceTierEl.disabled = serviceTiers.length === 0;
      serviceTierEl.value = reconcileModelSetting(previousServiceTier, serviceTiers);
    }
  }

  _normalProfiles(group) {
    return Array.isArray(group.profiles) ? group.profiles.filter(p => !p.inherited) : [];
  }

  _profileDropIndex(list, event) {
    let cards = Array.from(list.querySelectorAll('.gm-profile:not(.inherited)'));
    for (let card of cards) {
      let rect = card.getBoundingClientRect();
      let index = Number(card.dataset.index);
      if (event.clientY < rect.top + rect.height / 2) {
        return { index, card, position: 'before' };
      }
    }
    return {
      index: cards.length,
      card: cards.at(-1) || null,
      position: cards.length ? 'after' : 'empty',
    };
  }

  _markProfileDropTarget(list, event) {
    this._clearProfileDropMarkers(list);
    let { card, position } = this._profileDropIndex(list, event);
    if (!card || position === 'empty') return;
    card.classList.add(position === 'before' ? 'drop-before' : 'drop-after');
  }

  _clearProfileDropMarkers(scope = this.ref.board) {
    scope.querySelectorAll?.('.gm-profile.drop-before, .gm-profile.drop-after')
      .forEach(card => card.classList.remove('drop-before', 'drop-after'));
    if (scope === this.ref.board) {
      this.ref.board.querySelectorAll('.gm-profile-list.drag-over').forEach(el => el.classList.remove('drag-over'));
    }
  }

  async _addProfile(groupName) {
    let group = this._findGroup(groupName);
    if (!group) return;
    let providerEl = this.ref.board.querySelector(`[data-add-provider="${CSS.escape(groupName)}"]`);
    let modelEl = this.ref.board.querySelector(`[data-add-model="${CSS.escape(groupName)}"]`);
    let reasoningEl = this.ref.board.querySelector(`[data-add-reasoning="${CSS.escape(groupName)}"]`);
    let serviceTierEl = this.ref.board.querySelector(`[data-add-service-tier="${CSS.escape(groupName)}"]`);
    let previousProfiles = this._normalProfiles(group).map(profile => ({ ...profile }));
    let provider = providerEl?.value || group.provider || 'codex';
    let nextProfile = { provider, model: modelEl?.value || 'default' };

    if (reasoningEl && !reasoningEl.disabled && !reasoningEl.hidden) {
      let val = reasoningEl.value;
      if (val && val !== 'default') {
        nextProfile.reasoningEffort = val;
      }
    }

    if (serviceTierEl && !serviceTierEl.disabled && !serviceTierEl.hidden) {
      let val = serviceTierEl.value;
      if (val && val !== 'default') {
        nextProfile.serviceTier = val;
      }
    }

    if (provider === 'codex') {
      let meta = this._codexModelsMetadata?.find(m => m.id === nextProfile.model);
      if (meta) {
        if (nextProfile.reasoningEffort && nextProfile.reasoningEffort !== 'default') {
          let supported = Array.isArray(meta.supportedReasoningEfforts) &&
            meta.supportedReasoningEfforts.some(e => e.reasoningEffort === nextProfile.reasoningEffort);
          if (!supported) {
            this._flashStatus(tPortal('groupBoard.invalidReasoning', { value: nextProfile.reasoningEffort, model: nextProfile.model }), 'error');
            return;
          }
        }
        if (nextProfile.serviceTier && nextProfile.serviceTier !== 'default') {
          let supported = Array.isArray(meta.serviceTiers) &&
            meta.serviceTiers.some(t => t.id === nextProfile.serviceTier);
          if (!supported) {
            this._flashStatus(tPortal('groupBoard.invalidServiceTier', { value: nextProfile.serviceTier, model: nextProfile.model }), 'error');
            return;
          }
        }
      }
    }

    group.profiles = this._normalProfiles(group);
    group.profiles.push(nextProfile);
    await this._commitEdit([group], () => {
      group.profiles = previousProfiles;
    });
  }

  async _removeProfile(groupName, index) {
    let group = this._findGroup(groupName);
    if (!group) return;
    let previousProfiles = this._normalProfiles(group).map(profile => ({ ...profile }));
    group.profiles = this._normalProfiles(group);
    group.profiles.splice(index, 1);
    await this._commitEdit([group], () => {
      group.profiles = previousProfiles;
    });
  }

  async _moveProfile(targetGroupName, targetIndex = Number.POSITIVE_INFINITY) {
    if (!this._dragProfile) return;
    let source = this._findGroup(this._dragProfile.groupName);
    let target = this._findGroup(targetGroupName);
    if (!source || !target) return;
    let sourceProfiles = this._normalProfiles(source);
    let profile = sourceProfiles[this._dragProfile.index];
    if (!profile) return;
    let previousSource = source.profiles;
    let previousTarget = target.profiles;
    let targetProfiles = source === target ? sourceProfiles : this._normalProfiles(target);
    let nextIndex = Number.isFinite(targetIndex) ? targetIndex : targetProfiles.length;
    nextIndex = Math.max(0, Math.min(nextIndex, targetProfiles.length));
    sourceProfiles.splice(this._dragProfile.index, 1);
    if (source === target) {
      if (nextIndex > this._dragProfile.index) nextIndex -= 1;
      if (nextIndex === this._dragProfile.index) {
        source.profiles = sourceProfiles;
        source.profiles.splice(this._dragProfile.index, 0, profile);
        return;
      }
      sourceProfiles.splice(nextIndex, 0, profile);
      source.profiles = sourceProfiles;
    } else {
      source.profiles = sourceProfiles;
      targetProfiles.splice(nextIndex, 0, { ...profile });
      target.profiles = targetProfiles;
    }
    // A failed save puts the profile back where it was.
    await this._commitEdit(source === target ? [source] : [source, target], () => {
      source.profiles = previousSource;
      target.profiles = previousTarget;
    });
  }

  async _moveAgent(targetGroupName) {
    if (!this._dragAgent) return;
    let target = targetGroupName === 'none' ? null : targetGroupName;
    let agent = (this.$.agents || []).find(item => item.slug === this._dragAgent.slug);
    if (!agent) return;
    let active = this._activeGroup();
    let previous = agent.columns ? this._agentColumn(agent, active) : agent.resourceGroup || null;
    if (previous === target) return;
    let previousColumns = agent.columns;
    if (agent.columns) agent.columns = { ...agent.columns, [active.name]: target };
    else agent.resourceGroup = target;
    this.renderBoard();
    try {
      if (agent.columns && target === 'subagent' && this._groupsWithMissingSubagent.has(active)) {
        await this._saveGroup(active);
      }
      let response = await fetch('/api/agents/resource-group', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agent: agent.slug,
          resourceGroup: agent.columns ? active.name : target || 'none',
          column: agent.columns ? target : undefined,
        }),
      });
      let data = await response.json().catch(() => ({}));
      if (!response.ok || data.error) throw new Error(data.error || `HTTP ${response.status}`);
      if (!agent.columns) agent.resourceGroup = data.agent?.resourceGroup || null;
      this._flashStatus(tPortal('groupBoard.saved', { name: agent.slug }));
      this.renderBoard();
    } catch (err) {
      if (previousColumns) agent.columns = previousColumns;
      else agent.resourceGroup = previous;
      this.renderBoard();
      this._flashStatus(tPortal('groupBoard.moveFailed', { agent: agent.slug, message: err.message }), 'error');
    }
  }

  /**
   * Shows an optimistic edit of groups at once and saves them. A failure rolls the edit back, unless a
   * later edit of the same group superseded it; the later save then carries both.
   * @param {object[]} groups
   * @param {() => void} rollback
   */
  async _commitEdit(groups, rollback) {
    let topGroups = [...new Set(groups.map(item => item?._parentGroup || item).filter(Boolean))];
    let revisions = topGroups.map((group) => {
      let revision = (this._editRevisions.get(group.name) ?? 0) + 1;
      this._editRevisions.set(group.name, revision);
      return revision;
    });
    let names = topGroups.map(group => group.name).join(', ');
    this.renderBoard();
    try {
      await Promise.all(topGroups.map(group => this._saveGroup(group)));
      this._flashStatus(tPortal('groupBoard.saved', { name: names }));
    } catch (err) {
      if (topGroups.every((group, index) => this._editRevisions.get(group.name) === revisions[index])) {
        rollback();
        this.renderBoard();
      }
      this._flashStatus(tPortal('groupBoard.saveFailed', { names, message: err.message }), 'error');
    }
  }

  // Saves of one group are sent one after another, each with the group as it was when it was edited.
  _saveGroup(group) {
    let payload = this._groupPayload(group);
    let previous = this._saveQueues.get(group.name) ?? Promise.resolve();
    let saving = previous
      .catch(() => {})
      .then(() => this._mcpCall('create_group', payload))
      .then(result => {
        if (payload.roles && Object.hasOwn(payload.roles, 'subagent')) this._groupsWithMissingSubagent.delete(group);
        return result;
      });
    this._saveQueues.set(group.name, saving);
    return saving.finally(() => {
      if (this._saveQueues.get(group.name) === saving) this._saveQueues.delete(group.name);
    });
  }

  _groupPayload(group) {
    let profiles = this._normalProfiles(group);
    let first = profiles[0] || null;
    let roles = undefined;
    if (group.roles && typeof group.roles === 'object') {
      roles = {};
      for (let [roleKey, entry] of Object.entries(group.roles)) {
        if (!entry || typeof entry !== 'object') continue;
        let roleProfiles = this._normalProfiles(entry);
        let roleFirst = roleProfiles[0] || null;
        roles[roleKey] = {
          provider: roleFirst?.provider || entry.provider || first?.provider || group.provider || 'codex',
          model: roleFirst?.model || entry.model || first?.model || group.model || null,
          profiles: roleProfiles,
          reasoningEffort: entry.reasoningEffort ?? undefined,
          approval_mode: entry.approval_mode || undefined,
          max_agents: entry.max_agents || undefined,
          timeout: entry.timeout ?? undefined,
          allowed_tools: entry.allowed_tools ?? entry.allowedTools ?? undefined,
          rotation_mode: entry.rotation_mode || 'error_fallback',
          tolerances: entry.tolerances ?? undefined,
        };
      }
    }
    return {
      name: group.name,
      provider: first?.provider || group.provider || 'codex',
      model: first?.model || group.model || null,
      profiles,
      roles,
      reasoningEffort: group.reasoningEffort || undefined,
      runner: group.runner || undefined,
      skill: group.skill || undefined,
      policy: group.policy || undefined,
      approval_mode: group.approval_mode || undefined,
      max_agents: group.max_agents || undefined,
      timeout: group.timeout ?? undefined,
      include_dirs: group.include_dirs || undefined,
      allowed_tools: group.allowed_tools ?? group.allowedTools ?? undefined,
      opencode_catalog_override: group.opencode_catalog_override ?? undefined,
      rotation_mode: group.rotation_mode || 'error_fallback',
      tolerances: group.tolerances ?? undefined,
      model_tier: group.model_tier || undefined,
    };
  }

  _requestDeleteGroup(groupName) {
    if (!groupName) return;
    if (this._pendingDeleteGroup === groupName) {
      this._clearDeleteIntent(false);
      this._deleteGroup(groupName);
      return;
    }
    this._pendingDeleteGroup = groupName;
    clearTimeout(this._deleteConfirmTimer);
    this.renderBoard();
    this._flashStatus(tPortal('groupBoard.deleteArmed', { name: groupName.replace(/^group:/, '') }));
    this._deleteConfirmTimer = setTimeout(() => {
      if (this._pendingDeleteGroup !== groupName) return;
      this._clearDeleteIntent();
    }, 4000);
  }

  _clearDeleteIntent(render = true) {
    clearTimeout(this._deleteConfirmTimer);
    this._deleteConfirmTimer = null;
    this._pendingDeleteGroup = null;
    if (render) this.renderBoard();
  }

  // `group:<name>` comes from the tab bar and removes the group; a bare name removes a role column.
  async _deleteGroup(target) {
    this._clearDeleteIntent(false);
    if (!target.startsWith('group:')) {
      let activeGroup = this._activeGroup();
      if (DEFAULT_ROLE_COLUMNS.includes(target) || !activeGroup?.roles
        || !Object.hasOwn(activeGroup.roles, target)) return;
      let previous = activeGroup.roles[target];
      delete activeGroup.roles[target];
      await this._commitEdit([activeGroup], () => {
        activeGroup.roles[target] = previous;
      });
      return;
    }
    let groupName = target.slice('group:'.length);
    let previousGroups = this.$.groups || [];
    if (!previousGroups.some(item => item.name === groupName)) return;
    let previousActive = this._activeGroupName;
    this.$.groups = previousGroups.filter(item => item.name !== groupName);
    this.renderBoard();
    try {
      await this._mcpCall('delete_group', { name: groupName });
      this._flashStatus(tPortal('groupBoard.deleted', { name: groupName }));
      await this.loadGroups();
    } catch (err) {
      this.$.groups = previousGroups;
      this._activeGroupName = previousActive;
      this.renderBoard();
      this._flashStatus(tPortal('groupBoard.deleteFailed', { name: groupName, message: err.message }), 'error');
    }
  }

  /**
   * @param {string} [preset]
   * @param {string} [action]
   * @returns {Promise<void>}
   */
  async showCreateForm(preset = '', action = 'create') {
    let button = this.ref.newBtn;
    if (button.loading) return;
    let source = this._activeGroupName;
    let typedName = preset || (await uiPrompt(tPortal(action === 'create' ? 'groups.new' : 'hostControl.' + action)))?.trim();
    if (!typedName) return;
    // Agent Pool accepts only kebab-case names for new groups, so convert what was typed.
    let name = typedName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (!name) {
      this._flashStatus(tPortal('groupBoard.createFailed', { message: `"${typedName}" has no letters or digits to build a kebab-case name.` }), 'error');
      return;
    }
    if (this.$.groups.some(group => group.name === name)) {
      this._flashStatus(tPortal('hostControl.exists'), 'error');
      return;
    }
    button.loading = true;
    try {
      if (action !== 'create') {
        await this._saveQueues.get(source);
        await postJson('/api/settings/groups', { action, name: source, target: name });
        this._activeGroupName = name;
        await this.loadGroups();
        return;
      }
      let selected = this._providers?.map(provider => ({
        provider,
        model: this._modelsFor(provider).find(model => model?.trim() && !/^(auto|default)$/i.test(model.trim())),
      })).find(item => item.model);
      if (!selected) throw new Error(tPortal('hostControl.missing'));
      let { provider: defaultProv, model: defaultMod } = selected;
      if (!await uiConfirm(tPortal('hostControl.confirm', { name, provider: defaultProv, model: defaultMod }))) return;
      let baseProfile = { provider: defaultProv, model: defaultMod };
      let roles = Object.fromEntries(DEFAULT_ROLE_COLUMNS.map(roleKey => [roleKey, {
        provider: defaultProv,
        model: defaultMod,
        profiles: [{ ...baseProfile }],
        rotation_mode: 'error_fallback',
        approval_mode: roleKey === 'audit' || roleKey === 'consult' ? 'plan' : 'auto_edit',
        timeout: 600,
      }]));
      await this._mcpCall('create_group', {
        name,
        provider: defaultProv,
        model: defaultMod,
        profiles: [baseProfile],
        roles,
        rotation_mode: 'error_fallback',
        approval_mode: 'auto_edit',
        timeout: 600,
      });
      this._activeGroupName = name;
      await this.loadGroups();
    } catch (err) {
      this._flashStatus(tPortal('groupBoard.createFailed', { message: err.message }), 'error');
    } finally {
      button.loading = false;
    }
  }

  // An error stays visible until the next status; other statuses fade.
  _flashStatus(message, kind = '') {
    let isError = kind === 'error';
    this.ref.status.textContent = message;
    this.ref.status.toggleAttribute('error', isError);
    clearTimeout(this._statusTimer);
    if (isError) return;
    this._statusTimer = setTimeout(() => { this.ref.status.textContent = ''; }, 2500);
  }
}

GroupManager.template = template;
GroupManager.rootStyles = cssShared + cssLocal;
GroupManager.reg('pg-group-manager');

export default GroupManager;
