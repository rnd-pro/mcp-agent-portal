import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

export const groupTabTemplate = html`
  <button type="button" tabindex="-1" ${{ '@value': 'value', textContent: 'label' }}></button>
`;

export const agentCardTemplate = html`
  <div class="gm-agent-icon" ${{ ref: 'iconWrap' }}><span class="material-symbols-outlined" ${{ textContent: 'icon' }}></span></div>
  <div class="gm-agent-main">
    <div class="gm-agent-slug" ${{ textContent: 'slug' }}></div>
    <div class="gm-agent-meta">
      <span ${{ textContent: 'roleLabel' }}></span>
      <span class="gm-agent-default" ${{ '@hidden': '!isDefaultChat', textContent: 'defaultChatLabel' }}></span>
    </div>
  </div>
  <sn-button
    process-inner-html="false"
    variant="icon"
    class="gm-agent-edit"
    draggable="false"
    ${{ '@title': 'editTitle', '@data-agent-edit': 'slug' }}
  ><span class="material-symbols-outlined">edit_note</span></sn-button>
`;

export const profileCardTemplate = html`
  <div class="gm-profile-icon"><span class="material-symbols-outlined" ${{ textContent: 'iconName' }}></span></div>
  <div class="gm-profile-main">
    <div class="gm-profile-provider" ${{ textContent: 'providerLabel' }}></div>
    <div class="gm-profile-model" ${{ textContent: 'model', '@title': 'model' }}></div>
    <div class="gm-profile-meta-line" ${{ '@hidden': '!settingSummary', textContent: 'settingSummary' }}></div>
  </div>
  <sn-button process-inner-html="false" variant="icon" class="gm-profile-remove" ${{ '@hidden': 'inherited', '@title': 'removeTitle', '@data-remove-group': 'groupName', '@data-remove-index': 'index' }}><span class="material-symbols-outlined">close</span></sn-button>
`;

export const columnHeadTemplate = html`
  <header class="gm-column-head">
    <div>
      <h2 ${{ textContent: 'groupName' }}></h2>
      <p class="gm-description" ${{ '@hidden': '!description', textContent: 'description' }}></p>
      <div class="gm-meta" ${{ itemize: 'metaChips' }}>
        <template><span>{{text}}</span></template>
      </div>
    </div>
    <sn-button process-inner-html="false" variant="icon" class="gm-column-delete" ${{ '@hidden': '!canDelete', '@title': 'deleteTitle', '@data-delete-group': 'groupName', '@data-delete-armed': 'deleteArmedAttr' }}><span class="material-symbols-outlined" ${{ textContent: 'deleteIcon' }}></span></sn-button>
  </header>
`;

export const columnBodyTemplate = html`
  <div class="gm-column-config">
    <label>
      <span>${tPortal('text.rotation')}</span>
      <select data-field="rotation_mode" ${{ ref: 'rotationSelect', '@data-group': 'groupName' }}></select>
    </label>
    <label>
      <span>${tPortal('text.max')}</span>
      <input
        type="number"
        min="1"
        data-field="max_agents"
        placeholder="${tPortal('groupBoard.unlimited')}"
        ${{ '@data-group': 'groupName', value: 'maxAgents' }}
      >
    </label>
    <label>
      <span>${tPortal('groupBoard.access')}</span>
      <select data-field="approval_mode" ${{ ref: 'approvalSelect', '@data-group': 'groupName' }}></select>
    </label>
    <label>
      <span>${tPortal('groupBoard.timeout')}</span>
      <input
        type="number"
        min="0"
        data-field="timeout"
        placeholder="${tPortal('groupBoard.default')}"
        ${{ '@data-group': 'groupName', value: 'timeout' }}
      >
    </label>
    <details class="gm-tolerances">
      <summary>${tPortal('groupBoard.tolerances')}</summary>
      <div class="gm-tolerance-items" ${{ itemize: 'tolerances' }}>
        <template>
          <label>
            <span ${{ textContent: 'label' }}></span>
            <input
              type="number"
              min="1"
              placeholder="${tPortal('groupBoard.default')}"
              ${{ '@data-tolerance': 'key', '@data-group': 'groupName', value: 'value', '@title': 'title' }}
            >
          </label>
        </template>
      </div>
    </details>
  </div>
  <div class="gm-profile-list" ${{ '@data-drop-group': 'groupName' }}>
    <div class="gm-profile-items" ${{ itemize: 'profiles', 'item-tag': 'pg-gm-profile-card' }}></div>
    <div class="gm-agent-empty" ${{ '@hidden': 'hasProfiles' }}>${tPortal('hostControl.missing')}</div>
  </div>
  <div class="gm-add-profile" ${{ '@data-provider': 'addProvider' }}>
    <select aria-label="${tPortal('groupBoard.provider')}" ${{ ref: 'providerSelect', '@data-add-provider': 'groupName' }}></select>
    <select aria-label="${tPortal('groupBoard.model')}" ${{ ref: 'modelSelect', '@data-add-model': 'groupName' }}></select>
    <select title="${tPortal('groupBoard.reasoningEffort')}" ${{ ref: 'reasoningSelect', '@data-add-reasoning': 'groupName' }}></select>
    <select title="${tPortal('groupBoard.serviceTier')}" ${{ ref: 'serviceTierSelect', '@data-add-service-tier': 'groupName' }}></select>
    <sn-button
      process-inner-html="false"
      variant="icon"
      title="${tPortal('groupBoard.addProfile')}"
      ${{ '@data-add-profile': 'groupName' }}
    ><span class="material-symbols-outlined">add</span></sn-button>
  </div>
  <div class="gm-agent-list" ${{ '@hidden': '!showAgents', '@data-agent-drop-group': 'agentDropGroupAttr' }}>
    <div class="gm-agent-items" ${{ itemize: 'agents', 'item-tag': 'pg-gm-agent-card' }}></div>
    <div class="gm-agent-empty" ${{ '@hidden': 'hasAgents' }}>${tPortal('groupBoard.dropAgents')}</div>
  </div>
`;
