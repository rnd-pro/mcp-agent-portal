import { updateParams } from 'symbiote-ui/layout';
import { tPortal } from '../../common/localization.js';
import { layerProjectId } from './resource-policy-draft.js';

/** A section asks the resource editor to open another section: `detail.section`. */
export const RESOURCE_SECTION_EVENT = 'resource-section-request';

export const RESOURCE_SECTIONS = [
  'groups',
  'models',
  'routing',
  'roles',
  'capabilities',
  'operations',
  'isolation',
  'preview',
];

// Sections that show a part of the resource policy editor (pg-resource-policy); GroupManager.css.js picks the part.
const POLICY_SECTIONS = new Set([
  'models',
  'routing',
  'roles',
  'capabilities',
  'operations',
]);

/**
 * The section a `?view=` value opens: `policy` (the board and inspector links) opens Routing.
 * @param {string|null|undefined} view
 * @returns {string}
 */
export function sectionOf(view) {
  if (view === 'policy') return 'routing';
  return RESOURCE_SECTIONS.includes(String(view)) ? String(view) : 'groups';
}

/**
 * The sections with unsaved edits, from the editors' dirty flags.
 * @param {{ policy?: boolean, capabilities?: boolean, operations?: boolean }} dirty
 * @returns {string[]}
 */
export function unsavedSections(dirty) {
  return [
    ...(dirty.policy ? ['models', 'routing', 'roles'] : []),
    ...(dirty.capabilities ? ['capabilities'] : []),
    ...(dirty.operations ? ['operations'] : []),
  ];
}

/**
 * Navigation of the resource editor: the section switch, the pinned scope (the policy layer, kept while sections
 * change and mirrored in `?layer=`) and the unsaved changes of the policy, capability and operation profile editors.
 * Each editor keeps its own Save; the shell only shows where unsaved edits are.
 */
export class ResourceSections {
  /**
   * @param {HTMLElement} host pg-group-manager
   * @param {object} refs
   * @param {HTMLElement & { value: string }} refs.switcher sn-segmented-control
   * @param {HTMLElement} refs.scope
   * @param {HTMLElement} refs.unsaved
   * @param {HTMLElement} refs.note
   * @param {any} refs.policy pg-resource-policy
   * @param {any} refs.isolation pg-isolation-view
   * @param {any} refs.simulator pg-routing-simulator
   * @param {HTMLElement[]} refs.groupViews shown in the Groups section only
   */
  constructor(host, refs) {
    this.host = host;
    this.switcher = refs.switcher;
    this.scope = refs.scope;
    this.unsaved = refs.unsaved;
    this.note = refs.note;
    this.policy = refs.policy;
    this.isolation = refs.isolation;
    this.simulator = refs.simulator;
    this.groupViews = refs.groupViews;
    this.section = '';
    this.policyLoaded = false;
    this.dirty = {
      policy: false,
      capabilities: false,
      operations: false,
    };
  }

  init() {
    this.switcher.setAttribute('aria-label', tPortal('resourceNav.label'));
    this.switcher.addEventListener('sn-segmented-change', (event) => this.open(/** @type {CustomEvent} */ (event).detail.value));
    this.host.addEventListener(RESOURCE_SECTION_EVENT, (event) => this.open(/** @type {CustomEvent} */ (event).detail.section));
    this.scope.title = tPortal('resourceNav.scopeTitle');
    this.unsaved.title = tPortal('resourceNav.unsavedTitle');
    this.policy.addEventListener('change', (event) => {
      if (event.target !== this.policy.ref.layer) return;
      updateParams({
        layer: this.scopeProject(),
      });
    });
    this.policy.sub('layerNote', () => this.renderScope());
    this.watchDirty('policy', this.policy);
    this.watchDirty('capabilities', this.policy.ref.capabilities);
    this.watchDirty('operations', this.policy.querySelector('pg-host-profiles'));
  }

  /**
   * @param {string} key
   * @param {any} editor
   */
  watchDirty(key, editor) {
    editor?.sub?.('dirty', (dirty) => {
      this.dirty[key] = Boolean(dirty);
      this.renderUnsaved();
      if (key === 'policy') this.simulator.$.draft = Boolean(dirty);
    });
  }

  /** The project of the policy layer, or null for the global layer. */
  scopeProject() {
    return layerProjectId(this.policy.ref?.layer?.value || '') || null;
  }

  /**
   * Opens a section from the switch or another section, and records it in the route.
   * @param {string} section
   */
  open(section) {
    updateParams({
      view: section === 'groups' ? null : section,
      layer: this.scopeProject(),
    });
    this.show(section);
  }

  /**
   * Shows a section; a project id from the route selects that project's layer.
   * @param {string} section
   * @param {string|null} [projectId]
   */
  show(section, projectId = null) {
    let scopeChanged = Boolean(projectId) && projectId !== this.scopeProject();
    // Opening a section updates the route, which calls show() again with the same section and scope.
    if (section === this.section && !scopeChanged) return;
    this.section = section;
    this.host.dataset.section = section;
    this.switcher.value = section;
    let policyShown = POLICY_SECTIONS.has(section);
    for (let view of this.groupViews) view.hidden = section !== 'groups';
    this.policy.hidden = !policyShown;
    this.isolation.hidden = section !== 'isolation';
    this.simulator.hidden = section !== 'preview';
    if ((policyShown || section === 'preview') && (!this.policyLoaded || scopeChanged)) {
      this.policyLoaded = true;
      this.policy.load({ projectId });
    }
    if (section === 'isolation') this.isolation.load();
    if (section === 'preview') this.simulator.load({ projectId: projectId || this.scopeProject() });
    this.renderScope();
    this.renderUnsaved();
  }

  renderScope() {
    let global = !this.scopeProject();
    let name = this.policy.ref?.layer?.selectedOptions?.[0]?.textContent || tPortal('policyView.global');
    this.scope.textContent = tPortal('resourceNav.scope', { name });
    // Groups and Isolation do not depend on the layer; Capabilities has its own layer selector.
    this.scope.hidden = ['groups', 'isolation', 'capabilities'].includes(this.section);
    this.note.textContent = tPortal('resourceNav.globalOnly');
    this.note.hidden = this.section !== 'operations' || global;
  }

  renderUnsaved() {
    let sections = unsavedSections(this.dirty);
    for (let button of this.switcher.querySelectorAll('[value]')) {
      button.toggleAttribute('data-unsaved', sections.includes(button.getAttribute('value')));
    }
    this.unsaved.hidden = sections.length === 0;
    this.unsaved.textContent = tPortal('resourceNav.unsaved', {
      sections: sections.map((section) => tPortal(`resourceNav.section.${section}`)).join(', '),
    });
  }
}
