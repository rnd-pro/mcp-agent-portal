import Symbiote, { html } from '@symbiotejs/symbiote';
import { renderTabBadges } from 'symbiote-ui/ui/layout';
import { state as dashState, events as dashEvents } from '../../dashboard-state.js';
import { tPortal } from '../../common/localization.js';
import { isActiveProject, tabBadges } from './project-tab-badges.js';

function emit(el, type, detail = {}) {
  el.dispatchEvent(new CustomEvent(type, { bubbles: true, detail }));
}

/**
 * Every registered project, hidden ones included: filter by name or path, optionally only the projects with
 * running work, a decision, an error or new results. Picking one shows its tab.
 */
class ProjectPickerItem extends Symbiote {
  init$ = {
    id: '',
    name: '',
    path: '',
    color: '',
    stateLabel: '',
    badges: [],
    onPick: () => emit(this, 'project-picker-item', { id: this.$.id }),
  };

  renderCallback() {
    this.setAttribute('role', 'option');
    this.sub('color', (color) => this.style.setProperty('--picker-accent', color || 'var(--sn-sys-accent)'));
    this.sub('badges', (badges) => renderTabBadges(this.ref.badges, badges));
  }
}

ProjectPickerItem.template = html`
  <button type="button" ${{ onclick: 'onPick', '@title': 'path' }}>
    <span class="material-symbols-outlined">folder</span>
    <span class="picker-name">{{name}}</span>
    <span class="picker-state">{{stateLabel}}</span>
    <span class="picker-badges" ref="badges" hidden></span>
    <span class="picker-path">{{path}}</span>
  </button>
`;
ProjectPickerItem.reg('pg-project-picker-item');

class ProjectPicker extends Symbiote {
  init$ = {
    query: '',
    activeOnly: false,
    items: [],
    hasItems: true,
    searchLabel: tPortal('projectPicker.search'),
    activeOnlyLabel: tPortal('projectPicker.activeOnly'),
    emptyText: tPortal('projectPicker.empty'),
    addLabel: tPortal('projectPicker.openFolder'),
    onSearch: (event) => {
      this.$.query = event.target.value;
      this.#refresh();
    },
    onActiveOnly: (event) => {
      this.$.activeOnly = event.target.checked;
      this.#refresh();
    },
    onSearchKeydown: (event) => {
      if (event.key !== 'Enter') return;
      let first = this.$.items[0];
      if (first) this.#pick(first.id);
    },
    onAdd: () => {
      this.hidePopover?.();
      emit(this, 'project-picker-add');
    },
  };

  renderCallback() {
    this.setAttribute('popover', 'auto');
    this.setAttribute('role', 'dialog');
    this.addEventListener('project-picker-item', (event) => {
      event.stopPropagation();
      this.#pick(event.detail.id);
    });
    dashEvents.addEventListener('projects-history-updated', this.#updateVisible);
    dashEvents.addEventListener('project-tab-summary-updated', this.#updateVisible);
  }

  #updateVisible = () => {
    if (this.matches(':popover-open')) this.#refresh();
  };

  /** @returns {void} */
  destroyCallback() {
    dashEvents.removeEventListener('projects-history-updated', this.#updateVisible);
    dashEvents.removeEventListener('project-tab-summary-updated', this.#updateVisible);
  }

  #pick(id) {
    this.hidePopover?.();
    this.dispatchEvent(new CustomEvent('project-picker-select', { detail: { id } }));
  }

  #refresh() {
    let query = this.$.query.trim().toLowerCase();
    let open = new Set(dashState.openProjectIds || []);
    let summary = dashState.projectTabSummary || {};
    let previous = new Map(this.$.items.map(item => [item.id, item]));
    let items = (dashState.projectHistory || [])
      .filter((project) => !query || `${project.name} ${project.path}`.toLowerCase().includes(query))
      .filter((project) => !this.$.activeOnly || isActiveProject(summary[project.id]))
      .map((project) => ({
        id: project.id,
        name: project.name,
        path: project.path || '',
        color: project.color || '',
        stateLabel: open.has(project.id) ? '' : tPortal('projectPicker.hidden'),
        counts: summary[project.id],
        badges: previous.has(project.id) && previous.get(project.id).counts === summary[project.id]
          ? previous.get(project.id).badges
          : tabBadges(summary[project.id]),
      }));
    this.$.items = items;
    this.$.hasItems = items.length > 0;
  }

  /**
   * Open below the anchor (the list button of the tab bar), aligned to its right edge.
   * @param {Element} anchor
   */
  showFor(anchor) {
    this.#refresh();
    this.showPopover?.();
    let rect = anchor.getBoundingClientRect();
    let width = this.offsetWidth;
    this.style.top = `${Math.round(rect.bottom + 4)}px`;
    this.style.left = `${Math.max(8, Math.min(Math.round(rect.right - width), innerWidth - width - 8))}px`;
    this.ref.search.value = this.$.query;
    this.ref.search.focus();
  }
}

ProjectPicker.template = html`
  <div class="picker-head">
    <span class="material-symbols-outlined">search</span>
    <input type="search" ref="search" ${{ placeholder: 'searchLabel', '@aria-label': 'searchLabel', oninput: 'onSearch', onkeydown: 'onSearchKeydown' }}>
    <label>
      <input type="checkbox" ${{ checked: 'activeOnly', onchange: 'onActiveOnly' }}>
      <span>{{activeOnlyLabel}}</span>
    </label>
  </div>
  <div class="picker-list" role="listbox" ${{ '@aria-label': 'searchLabel' }} itemize="items" item-tag="pg-project-picker-item"></div>
  <p class="picker-empty" ${{ '@hidden': 'hasItems' }}>{{emptyText}}</p>
  <sn-button class="picker-add" process-inner-html="false" ${{ onclick: 'onAdd' }}>
    <span class="material-symbols-outlined">create_new_folder</span>
    <span>{{addLabel}}</span>
  </sn-button>
`;

ProjectPicker.rootStyles = /* css */ `
pg-project-picker {
  position: fixed;
  inset: auto;
  margin: 0;
  width: min(420px, calc(100vw - 16px));
  max-height: min(70vh, 560px);
  padding: 0;
  display: none;
  flex-direction: column;
  border: 1px solid var(--sn-sys-outline);
  border-radius: var(--sn-card-radius, 8px);
  background: var(--sn-sys-surface-raised, var(--sn-sys-surface));
  color: var(--sn-sys-on-surface);
  box-shadow: var(--sn-shadow-md);
  font-size: 13px;

  &:popover-open {
    display: flex;
  }

  .picker-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border-bottom: 1px solid var(--sn-sys-outline);

    input[type="search"] {
      flex: 1;
      min-width: 0;
      border: none;
      background: transparent;
      color: inherit;
      font: inherit;
      outline: none;
    }

    label {
      display: flex;
      align-items: center;
      gap: 4px;
      color: var(--sn-sys-on-surface-dim);
      white-space: nowrap;
      cursor: pointer;
    }
  }

  .picker-list {
    overflow-y: auto;
    padding: 4px;
  }

  pg-project-picker-item {
    display: block;

    button {
      width: 100%;
      display: grid;
      grid-template-columns: auto 1fr auto auto;
      align-items: center;
      column-gap: 8px;
      padding: 6px 8px;
      border: none;
      border-radius: 6px;
      background: transparent;
      color: inherit;
      font: inherit;
      text-align: left;
      cursor: pointer;

      &:hover,
      &:focus-visible {
        background: color-mix(in oklch, var(--sn-sys-accent) var(--sn-sys-state-hover-mix, 8%), transparent);
      }
    }

    .material-symbols-outlined {
      font-size: 16px;
      color: var(--picker-accent);
    }

    .picker-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-weight: 500;
    }

    .picker-state {
      color: var(--sn-sys-on-surface-dim);
      font-size: 11px;
    }

    .picker-badges {
      display: inline-flex;
      gap: 3px;

      &[hidden] {
        display: none;
      }
    }

    sn-badge {
      --sn-badge-padding: 0 5px;
      --sn-badge-font-size: 10px;
      --sn-badge-line-height: 14px;
    }

    .tab-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--sn-sys-accent);
    }

    .picker-path {
      grid-column: 2 / -1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--sn-sys-on-surface-dim);
      font-family: var(--sn-font-mono);
      font-size: 11px;
    }
  }

  .picker-empty {
    margin: 0;
    padding: 12px;
    color: var(--sn-sys-on-surface-dim);

    &[hidden] {
      display: none;
    }
  }

  .picker-add {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: 6px;
    padding: 8px 12px;
    border: none;
    border-top: 1px solid var(--sn-sys-outline);
    border-radius: 0;
    background: transparent;
    color: var(--sn-sys-on-surface-dim);
    font: inherit;
    cursor: pointer;

    &:hover {
      color: var(--sn-sys-on-surface);
    }
  }
}
`;

ProjectPicker.reg('pg-project-picker');
