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
import { setSelectOptions } from './PolicyRows.js';
import { APPROVAL_MODES, GmColumnBody, GmColumnHead } from './GroupManagerItems.js';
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

const PROVIDER_ICONS = {
  claude: 'hub',
  opencode: 'route',
  antigravity: 'rocket_launch',
};

/**
 * @param {string} key a catalog key with .one and .other forms
 * @param {number} count
 */
function countText(key, count) {
  return tPortal(`${key}.${count === 1 ? 'one' : 'other'}`, { count });
}

function emptyRole(group, name) {
  return {
    profiles: [],
    rotation_mode: group.rotation_mode || 'error_fallback',
    approval_mode: ['audit', 'consult'].includes(name) ? 'plan' : group.approval_mode || 'auto_edit',
    max_agents: group.max_agents ?? null,
    timeout: group.timeout ?? null,
  };
}

function syncModelDependentControls(codexModelsMetadata, provider, activeModel, reasoningEl, serviceTierEl) {
  if (reasoningEl) {
    let previousReasoning = reasoningEl.value;
    let reasoningLevels = modelReasoningEfforts(provider, activeModel, codexModelsMetadata);
    let nextReasoning = reconcileModelSetting(previousReasoning, reasoningLevels);
    setSelectOptions(reasoningEl, reasoningLevels, nextReasoning);
    reasoningEl.hidden = reasoningLevels.length === 0;
    reasoningEl.disabled = reasoningLevels.length === 0;
  }

  if (serviceTierEl) {
    let previousServiceTier = serviceTierEl.value;
    let serviceTiers = modelServiceTiers(provider, activeModel, codexModelsMetadata);
    let nextServiceTier = reconcileModelSetting(previousServiceTier, serviceTiers);
    setSelectOptions(serviceTierEl, serviceTiers, nextServiceTier);
    serviceTierEl.hidden = serviceTiers.length === 0;
    serviceTierEl.disabled = serviceTiers.length === 0;
  }
}

function setProfiles(role, profiles) {
  let { profiles: previous, provider, model } = role;
  role.profiles = profiles;
  role.provider = profiles[0]?.provider;
  role.model = profiles[0]?.model;
  return () => Object.assign(role, { profiles: previous, provider, model });
}

export class GroupManager extends Symbiote {
  init$ = {
    groups: [],
    agents: [],
    hideGroupTabs: true,
    groupTabItems: [],
    hasActiveGroup: false,
    isActiveGroupHostActive: false,
    canModifyActiveGroup: false,
    activeDeleteTitle: '',
    activeDeleteArmedAttr: false,
    activeDeleteIcon: 'delete',
    hideGroupAgents: true,
    groupAgentsHeading: '',
    groupAgentsDropGroup: false,
    groupAgentItems: [],
    hasGroupAgents: false,
    hideUnassigned: true,
    unassignedDropGroup: false,
    unassignedAgentItems: [],
    hasUnassignedAgents: false,
    onSetHostActiveGroup: () => {
      let active = this._activeGroup();
      if (active) this._setHostActiveGroup(active.name);
    },
    onAddRoleColumn: () => {
      let active = this._activeGroup();
      if (active) this._addRoleColumn(active);
    },
    onCloneGroup: () => this.showCreateForm('', 'clone'),
    onRenameGroup: () => this.showCreateForm('', 'rename'),
    onDeleteActiveGroup: () => {
      let active = this._activeGroup();
      if (active) this._requestDeleteGroup(`group:${active.name}`);
    },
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
  #saveQueues = new Map();
  #pendingEdits = new WeakMap();
  #agentMoves = new Map();
  #groupsWithMissingSubagent = new WeakSet();

  initCallback() {
    let region = this.ref.region;
    region.setAttribute('empty-text', tPortal('groups.empty'));
    region.setAttribute('partial-text', tPortal('groups.partial'));
    region.setAttribute('retry-text', tPortal('text.retry'));
    region.addEventListener('async-state-retry', () => this.loadGroups());
    this.ref.refreshBtn.onclick = () => this.loadGroups();
    this.ref.newBtn.onclick = () => this.showCreateForm();
    this.ref.groupTabControl.addEventListener('sn-segmented-change', (event) => this._onGroupTabChange(event));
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
        this._antigravityModelsMetadata = modelsInfo.antigravityModels || [];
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
      antigravityModels: this._antigravityModelsMetadata || [],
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
    if (!group.roles.subagent) this.#groupsWithMissingSubagent.add(group);
    for (let roleKey of DEFAULT_ROLE_COLUMNS) {
      group.roles[roleKey] ??= emptyRole(group, roleKey);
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

  _onGroupTabChange(event) {
    let name = /** @type {CustomEvent} */ (event).detail.value;
    let groups = this.$.groups || [];
    if (!groups.some(group => group.name === name)) {
      this.ref.groupTabControl.value = this._activeGroupName ?? '';
      this.showCreateForm(name);
      return;
    }
    if (this._activeGroupName === name) return;
    this._activeGroupName = name;
    this._clearDeleteIntent(false);
    this.renderBoard();
  }

  _renderGroupTabs(groups, activeGroup) {
    let bar = this.ref.groupTabs;
    if (!bar) return;
    let names = new Set([...this._presets, ...groups.map(group => group.name)]);
    let cloudAgents = this._cloudAgents();
    let groupTabItems = [...names].map((name) => {
      let group = groups.find(item => item.name === name);
      if (!group) {
        return {
          value: name,
          label: `${name} +`,
          title: tPortal('hostControl.setup', { name }),
          dropGroup: '',
          isHostActive: false,
        };
      }
      return {
        value: group.name,
        label: group.name,
        title: '',
        dropGroup: cloudAgents ? '' : group.name,
        isHostActive: group.name === this._hostActiveGroup,
      };
    });
    let deleteArmed = activeGroup ? this._pendingDeleteGroup === `group:${activeGroup.name}` : false;
    let canModifyActiveGroup = Boolean(
      activeGroup
      && !this._presets.includes(activeGroup.name)
      && activeGroup.name !== this._hostActiveGroup,
    );
    this.set$({
      hideGroupTabs: !activeGroup && !this._presets.length,
      groupTabItems,
      hasActiveGroup: Boolean(activeGroup),
      isActiveGroupHostActive: Boolean(activeGroup && activeGroup.name === this._hostActiveGroup),
      canModifyActiveGroup,
      activeDeleteTitle: activeGroup
        ? tPortal(deleteArmed ? 'groupBoard.deleteConfirm' : 'groupBoard.delete', { name: activeGroup.name })
        : '',
      activeDeleteArmedAttr: deleteArmed ? 'true' : false,
      activeDeleteIcon: deleteArmed ? 'delete_forever' : 'delete',
    });
    if (this.ref.groupTabControl) {
      this.ref.groupTabControl.value = activeGroup ? activeGroup.name : '';
    }
  }

  async _setHostActiveGroup(groupName) {
    let previous = this._hostActiveGroup;
    this._hostActiveGroup = groupName;
    this.renderBoard();
    try {
      await this.#saveQueues.get(groupName);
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
    roles[raw] = emptyRole(group, raw);
    await this._commitEdit(group, () => {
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
      this.set$({
        hideGroupAgents: true,
        groupAgentsDropGroup: false,
        groupAgentItems: [],
        hasGroupAgents: false,
        hideUnassigned: true,
        unassignedDropGroup: false,
        unassignedAgentItems: [],
        hasUnassignedAgents: false,
      });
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
        return roleCol ? this._createColumnHead(roleCol) : null;
      },
      renderColumnBody: (column) => {
        let roleCol = this._findGroup(column.raw.groupName);
        return roleCol ? this._createColumnBody(roleCol) : null;
      },
    });
    if (this._cloudAgents()) {
      this.set$({
        hideGroupAgents: true,
        groupAgentsDropGroup: false,
        groupAgentItems: [],
        hasGroupAgents: false,
      });
    } else {
      this._renderGroupAgents(activeGroup);
    }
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
    if (group.profiles?.length) return group.profiles;
    if (!group.provider || !group.model) return [];
    return [{ provider: group.provider, model: group.model, inherited: true }];
  }

  // Agents belong to a group, not to one of its role columns, so they stand above the board.
  _renderGroupAgents(group) {
    let agents = this._groupAgents(group);
    this.set$({
      hideGroupAgents: false,
      groupAgentsHeading: `${tPortal('text.agents')}: ${group.name}`,
      groupAgentsDropGroup: group.name,
      groupAgentItems: agents.map(agent => this._agentCardItem(agent, group.name)),
      hasGroupAgents: agents.length > 0,
    });
  }

  _renderUnassignedAgents(groups) {
    let agents = this._unassignedAgents(groups);
    let hidden = !agents.length && !this._cloudAgents();
    this.set$({
      hideUnassigned: hidden,
      unassignedDropGroup: hidden ? false : 'none',
      unassignedAgentItems: hidden ? [] : agents.map(agent => this._agentCardItem(agent, null)),
      hasUnassignedAgents: agents.length > 0,
    });
  }

  _agentCardItem(agent, groupName) {
    let isDefaultChat = agent.slug === DEFAULT_CHAT_AGENT;
    return {
      slug: agent.slug,
      groupName: groupName || 'none',
      icon: agent.icon || 'smart_toy',
      color: agent.color || '',
      roleLabel: agent.role || tPortal('groupBoard.agentRole'),
      isDefaultChat,
      defaultChatLabel: isDefaultChat ? tPortal('groupBoard.defaultChat') : '',
      editTitle: tPortal('groupBoard.editAgent', { slug: agent.slug }),
    };
  }

  _profileCardItem(group, profile, index) {
    let provider = profile.provider || group.provider || 'codex';
    let model = profile.model || group.model || 'default';
    return {
      groupName: group.name,
      index: String(index),
      providerLabel: profile.label || provider,
      model,
      iconName: PROVIDER_ICONS[provider] || 'terminal',
      settingSummary: profileSettingSummary(profile) || '',
      inherited: Boolean(profile.inherited),
      removeTitle: tPortal('text.removeProfile'),
    };
  }

  _createColumnHead(group) {
    let profiles = this._profilesFor(group);
    let metaChips = [
      group.model_tier || tPortal('groupBoard.resourceGroup'),
      countText('groupBoard.models', profiles.length),
      ...(group.max_agents ? [tPortal('groupBoard.maxAgents', { count: group.max_agents })] : []),
      ...(group.policy ? [group.policy] : []),
      ...(group.approval_mode ? [group.approval_mode] : []),
      ...(group.timeout ? [`${group.timeout}s`] : []),
    ].map(text => ({ text }));
    let deleteArmed = this._pendingDeleteGroup === group.name;
    let head = new GmColumnHead();
    head.$ = {
      groupName: group.name,
      description: group.description || '',
      metaChips,
      // A default role column is always part of a group: deleting it would only bring it back.
      canDelete: !DEFAULT_ROLE_COLUMNS.includes(group.name),
      deleteTitle: tPortal(deleteArmed ? 'groupBoard.deleteConfirm' : 'groupBoard.delete', { name: group.name }),
      deleteArmedAttr: deleteArmed ? 'true' : false,
      deleteIcon: deleteArmed ? 'delete_forever' : 'delete',
    };
    return head;
  }

  _createColumnBody(group) {
    let profiles = this._profilesFor(group);
    let providers = this._providers ?? PROVIDERS;
    let provider = profiles[0]?.provider ?? group.provider;
    let addProvider = providers.includes(provider) ? provider : providers[0] || '';
    let addModels = addProvider ? this._modelsFor(addProvider) : [];
    let activeModel = addModels[0] || 'default';
    let showAgents = this._cloudAgents();
    let active = showAgents ? this._activeGroup() : null;
    let agents = showAgents
      ? (this.$.agents || []).filter(agent => this._agentColumn(agent, active) === group.name)
      : [];
    let body = new GmColumnBody();
    body.$ = {
      groupName: group.name,
      rotationMode: group.rotation_mode || 'error_fallback',
      maxAgents: group.max_agents ? String(group.max_agents) : '',
      approvalMode: APPROVAL_MODES.includes(group.approval_mode) ? group.approval_mode : APPROVAL_MODES[0],
      timeout: group.timeout ? String(group.timeout) : '',
      tolerances: TOLERANCE_FIELDS.map(([key, unit]) => ({
        key,
        groupName: group.name,
        label: tPortal(`groupBoard.tolerance.${key}`),
        value: group.tolerances?.[key] ?? '',
        title: unit === 'ms' ? tPortal('groupBoard.toleranceMs') : tPortal('groupBoard.toleranceCount'),
      })),
      profiles: profiles.map((profile, index) => this._profileCardItem(group, profile, index)),
      hasProfiles: profiles.length > 0,
      addProvider,
      providers,
      addModels,
      reasoningLevels: modelReasoningEfforts(addProvider, activeModel, this._codexModelsMetadata),
      serviceTiers: modelServiceTiers(addProvider, activeModel, this._codexModelsMetadata),
      showAgents,
      agentDropGroupAttr: showAgents ? group.name : false,
      agents: agents.map(agent => this._agentCardItem(agent, group.name)),
      hasAgents: agents.length > 0,
    };
    return body;
  }

  _bindBoard() {
    this.ref.board.querySelectorAll('[data-field]').forEach(el => {
      el.onchange = async () => {
        let group = this._findGroup(el.dataset.group);
        if (!group) return;
        let previous = group[el.dataset.field];
        let value = el.type === 'number' ? (el.value ? Number(el.value) : null) : el.value;
        group[el.dataset.field] = value;
        await this._commitEdit(group, () => {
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
        await this._commitEdit(group, () => {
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
        syncModelDependentControls(this._codexModelsMetadata, provider, activeModel, reasoningEl, serviceTierEl);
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
        this._dragProfile = {
          group: this._activeGroup(),
          role: card.dataset.group,
          index: Number(card.dataset.index),
        };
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
    let models = this._modelsFor(provider);
    let nextModel = models.includes(previousModel) ? previousModel : (models[0] || '');
    setSelectOptions(modelEl, models, nextModel);
    let addProfile = providerEl.closest?.('.gm-add-profile');
    if (addProfile) addProfile.dataset.provider = provider;

    let activeModel = modelEl.value || 'default';
    syncModelDependentControls(this._codexModelsMetadata, provider, activeModel, reasoningEl, serviceTierEl);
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
    let provider = providerEl?.value;
    if (!provider || !modelEl?.value) {
      this._flashStatus(tPortal('hostControl.missing'), 'error');
      return;
    }
    let nextProfile = { provider, model: modelEl.value };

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

    let profiles = [...this._normalProfiles(group), nextProfile];
    await this._commitEdit(group, setProfiles(group, profiles));
  }

  async _removeProfile(groupName, index) {
    let group = this._findGroup(groupName);
    if (!group) return;
    let profiles = this._normalProfiles(group);
    if (!profiles[index]) return;
    profiles.splice(index, 1);
    await this._commitEdit(group, setProfiles(group, profiles));
  }

  async _moveProfile(targetRole, targetIndex = Number.POSITIVE_INFINITY) {
    if (!this._dragProfile) return;
    let { group, role, index } = this._dragProfile;
    if (!group || group !== this._activeGroup()) return;
    if (!Object.hasOwn(group.roles, role) || !Object.hasOwn(group.roles, targetRole)) return;
    let source = group.roles[role];
    let target = group.roles[targetRole];
    let sourceProfiles = this._normalProfiles(source);
    let profile = sourceProfiles[index];
    if (!profile) return;
    let targetProfiles = source === target ? sourceProfiles : this._normalProfiles(target);
    let nextIndex = Number.isFinite(targetIndex) ? targetIndex : targetProfiles.length;
    nextIndex = Math.max(0, Math.min(nextIndex, targetProfiles.length));
    if (source === target && nextIndex > index) nextIndex -= 1;
    if (source === target && nextIndex === index) return;
    sourceProfiles.splice(index, 1);
    targetProfiles.splice(nextIndex, 0, profile);
    let undoSource = setProfiles(source, sourceProfiles);
    let undoTarget = source === target ? null : setProfiles(target, targetProfiles);
    await this._commitEdit(group, () => {
      undoSource();
      undoTarget?.();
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
    let group = agent.columns ? active.name : null;
    let queue = this.#agentMoves.get(agent.slug) ?? {
      tail: Promise.resolve(),
      confirmed: agent.columns ?? previous,
    };
    if (group) agent.columns = { ...agent.columns, [group]: target };
    else agent.resourceGroup = target;
    this.renderBoard();
    let move = async () => {
      if (group && target) {
        await this.#saveQueues.get(group);
        if (target === 'subagent' && this.#groupsWithMissingSubagent.has(active)) {
          await this._saveGroup(active);
        }
      }
      let data = await postJson('/api/agents/resource-group', {
        agent: agent.slug,
        resourceGroup: group || target || 'none',
        column: group ? target : undefined,
      });
      if (data.error) throw new Error(data.error);
      queue.confirmed = group
        ? { ...queue.confirmed, [group]: target }
        : data.agent.resourceGroup;
    };
    let saving = queue.tail.then(move, move);
    queue.tail = saving;
    this.#agentMoves.set(agent.slug, queue);
    try {
      await saving;
      this._flashStatus(tPortal('groupBoard.saved', { name: agent.slug }));
    } catch (err) {
      this._flashStatus(tPortal('groupBoard.moveFailed', {
        agent: agent.slug,
        message: err.message,
      }), 'error');
    } finally {
      if (queue.tail === saving) {
        this.#agentMoves.delete(agent.slug);
        if (group) agent.columns = queue.confirmed;
        else agent.resourceGroup = queue.confirmed;
        this.renderBoard();
      }
    }
  }

  /**
   * @param {{ name: string, _parentGroup?: { name: string } }} entry
   * @param {() => void} rollback
   */
  async _commitEdit(entry, rollback) {
    let group = entry._parentGroup || entry;
    let pending = this.#pendingEdits.get(group) ?? [];
    this.#pendingEdits.set(group, pending);
    pending.push(rollback);
    this.renderBoard();
    try {
      await this._saveGroup(group);
      pending.splice(0, pending.indexOf(rollback) + 1);
      this._flashStatus(tPortal('groupBoard.saved', { name: group.name }));
    } catch (err) {
      if (pending.at(-1) === rollback) {
        this.#pendingEdits.delete(group);
        for (let undo of pending.reverse()) undo();
        this.renderBoard();
      }
      this._flashStatus(tPortal('groupBoard.saveFailed', {
        names: group.name,
        message: err.message,
      }), 'error');
    }
  }

  _saveGroup(group) {
    let payload = this._groupPayload(group);
    let previous = this.#saveQueues.get(group.name) ?? Promise.resolve();
    let save = async () => {
      let result = await this._mcpCall('create_group', payload);
      if (payload.roles && Object.hasOwn(payload.roles, 'subagent')) {
        this.#groupsWithMissingSubagent.delete(group);
      }
      return result;
    };
    let saving = previous.then(save, save);
    this.#saveQueues.set(group.name, saving);
    return saving.finally(() => {
      if (this.#saveQueues.get(group.name) === saving) this.#saveQueues.delete(group.name);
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
          provider: roleFirst?.provider || entry.provider || undefined,
          model: roleFirst?.model || entry.model || undefined,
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
      provider: first?.provider || group.provider || undefined,
      model: first?.model || group.model || undefined,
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
      await this._commitEdit(activeGroup, () => {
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
        await this.#saveQueues.get(source);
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
