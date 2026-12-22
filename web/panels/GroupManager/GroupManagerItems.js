import { Symbiote } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import { setSelectOptions } from './PolicyRows.js';
import {
  agentCardTemplate,
  columnBodyTemplate,
  columnHeadTemplate,
  groupTabTemplate,
  profileCardTemplate,
} from './GroupManagerItems.tpl.js';

export const APPROVAL_MODES = ['yolo', 'auto_edit', 'plan'];

/**
 * Validate a CSS color declared in agent markdown metadata before applying it to a custom property.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeAgentColor(value) {
  let color = typeof value === 'string' ? value.trim() : '';
  if (!color || color.length > 80) return '';
  return globalThis.CSS?.supports?.('color', color) ? color : '';
}

export class GmGroupTab extends Symbiote {
  init$ = {
    value: '',
    label: '',
    title: '',
    dropGroup: '',
    isHostActive: false,
  };

  renderCallback() {
    this.sub('value', (val) => {
      this.setAttribute('value', val || '');
    });
    this.sub('title', (val) => {
      if (val) this.setAttribute('title', val);
      else this.removeAttribute('title');
    });
    this.sub('dropGroup', (val) => {
      if (val) this.setAttribute('data-agent-drop-group', val);
      else this.removeAttribute('data-agent-drop-group');
    });
    this.sub('isHostActive', (val) => {
      this.toggleAttribute('data-host-active', Boolean(val));
    });
  }
}

GmGroupTab.template = groupTabTemplate;
GmGroupTab.reg('pg-gm-group-tab');

export class GmAgentCard extends Symbiote {
  init$ = {
    slug: '',
    groupName: 'none',
    icon: 'smart_toy',
    color: '',
    roleLabel: '',
    isDefaultChat: false,
    defaultChatLabel: '',
    editTitle: '',
  };

  renderCallback() {
    this.classList.add('gm-agent-card');
    this.draggable = true;
    this.sub('slug', (val) => {
      this.dataset.agentSlug = val || '';
    });
    this.sub('groupName', (val) => {
      this.dataset.agentGroup = val || 'none';
    });
    this.sub('isDefaultChat', (val) => {
      if (val) this.dataset.defaultChat = 'true';
      else delete this.dataset.defaultChat;
    });
    this.sub('color', (val) => {
      let color = normalizeAgentColor(val);
      if (color) this.ref.iconWrap.style.setProperty('--gm-agent-color', color);
      else this.ref.iconWrap.style.removeProperty('--gm-agent-color');
    });
  }
}

GmAgentCard.template = agentCardTemplate;
GmAgentCard.reg('pg-gm-agent-card');

export class GmProfileCard extends Symbiote {
  init$ = {
    groupName: '',
    index: '0',
    providerLabel: '',
    model: '',
    iconName: 'terminal',
    settingSummary: '',
    inherited: false,
    removeTitle: '',
  };

  renderCallback() {
    this.classList.add('gm-profile');
    this.sub('inherited', (val) => {
      let isInherited = Boolean(val);
      this.classList.toggle('inherited', isInherited);
      this.draggable = !isInherited;
    });
    this.sub('groupName', (val) => {
      this.dataset.group = val || '';
    });
    this.sub('index', (val) => {
      this.dataset.index = String(val ?? '0');
    });
  }
}

GmProfileCard.template = profileCardTemplate;
GmProfileCard.reg('pg-gm-profile-card');

export class GmColumnHead extends Symbiote {
  init$ = {
    groupName: '',
    description: '',
    metaChips: [],
    canDelete: false,
    deleteTitle: '',
    deleteArmedAttr: false,
    deleteIcon: 'delete',
  };
}

GmColumnHead.template = columnHeadTemplate;
GmColumnHead.reg('pg-gm-column-head');

export class GmColumnBody extends Symbiote {
  init$ = {
    groupName: '',
    rotationMode: 'error_fallback',
    maxAgents: '',
    approvalMode: 'auto_edit',
    timeout: '',
    tolerances: [],
    profiles: [],
    hasProfiles: false,
    addProvider: '',
    providers: [],
    addModels: [],
    reasoningLevels: [],
    serviceTiers: [],
    showAgents: false,
    agentDropGroupAttr: false,
    agents: [],
    hasAgents: false,
  };

  renderCallback() {
    setSelectOptions(this.ref.rotationSelect, [
      { value: 'error_fallback', label: tPortal('text.fallbackOnError') },
      { value: 'round_robin', label: tPortal('text.taskRoundRobin') },
    ], this.$.rotationMode);
    setSelectOptions(this.ref.approvalSelect, APPROVAL_MODES, this.$.approvalMode);
    setSelectOptions(this.ref.providerSelect, this.$.providers, this.$.addProvider);
    setSelectOptions(this.ref.modelSelect, this.$.addModels);
    setSelectOptions(this.ref.reasoningSelect, this.$.reasoningLevels);
    this.ref.reasoningSelect.hidden = this.$.reasoningLevels.length === 0;
    this.ref.reasoningSelect.disabled = this.$.reasoningLevels.length === 0;
    setSelectOptions(this.ref.serviceTierSelect, this.$.serviceTiers);
    this.ref.serviceTierSelect.hidden = this.$.serviceTiers.length === 0;
    this.ref.serviceTierSelect.disabled = this.$.serviceTiers.length === 0;
  }
}

GmColumnBody.template = columnBodyTemplate;
GmColumnBody.reg('pg-gm-column-body');
