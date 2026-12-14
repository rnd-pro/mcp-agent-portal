import { Symbiote } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import { isAbortError, postJson, requestJson } from '../../common/http.js';
import { createLatest, loadInto } from '../../common/request-scope.js';
import { loadHostFacts } from './host-facts.js';
import { capabilitySimulation, stageSimulation } from './routing-simulation.js';
import template from './RoutingSimulator.tpl.js';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/layout';

const COMPLEXITIES = [
  'normal',
  'low',
  'high',
];
const FIELD_KEYS = [
  'resource',
  'cost',
  'isolation',
  'permission',
  'queue',
];
const PREVIEW_DELAY_MS = 200;

/**
 * @param {string} operation
 * @param {string|null} projectId
 */
function scope(operation, projectId) {
  return {
    project: projectId || 'global',
    tab: 'resource-groups',
    panel: 'routing-simulator',
    operation,
  };
}

/**
 * @param {HTMLSelectElement} select
 * @param {Array<{value: string, label: string}>} options
 */
function fillOptions(select, options) {
  let previous = select.value;
  select.replaceChildren(...options.map(({ value, label }) => {
    let option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    return option;
  }));
  if (options.some((option) => option.value === previous)) select.value = previous;
}

/**
 * Roles the policy and the capability routes name, for the role selector.
 * @param {any} policy effective resource policy
 * @param {any} capabilities raw capability document
 * @returns {string[]}
 */
export function knownRoles(policy, capabilities) {
  let roles = new Set(Object.keys(policy?.roles || {}));
  let addRoute = (route) => {
    for (let role of route?.roles || []) roles.add(role);
  };
  Object.values(capabilities?.global || {}).forEach(addRoute);
  for (let workflow of Object.values(capabilities?.workflows || {})) {
    for (let step of Object.values(workflow?.steps || {})) Object.values(step || {}).forEach(addRoute);
  }
  return [...roles].sort();
}

/**
 * Workflow steps that route a capability, as `workflowId/stepId`.
 * @param {any} capabilities raw capability document
 * @param {string} capability
 * @returns {string[]}
 */
export function capabilitySteps(capabilities, capability) {
  let steps = [];
  for (let [workflowId, workflow] of Object.entries(capabilities?.workflows || {})) {
    for (let [stepId, routes] of Object.entries(workflow?.steps || {})) {
      if (routes && capability in routes) steps.push(`${workflowId}/${stepId}`);
    }
  }
  return steps;
}

// The routing preview of the resource editor: for an agent stage or a capability it shows the selected resource, cost
// class, isolation, permission, queue readiness and why. It reads the saved policy through the preview endpoints the
// editor already uses (computed in the Portal process) and the last host sample; it starts nothing and makes no call
// to a model or provider.
export class RoutingSimulator extends Symbiote {
  init$ = {
    draft: false,
    verdictText: '',
    verdictVariant: 'neutral',
    ...Object.fromEntries(FIELD_KEYS.flatMap((key) => [
      [`${key}Text`, ''],
      [`${key}Variant`, 'neutral'],
    ])),
    onKind: () => this.onKind(),
    onInput: () => this.schedule(),
  };

  _projectId = null;
  _facts = null;
  _loads = createLatest();
  _runs = createLatest();
  _timer = null;

  renderCallback() {
    this.ref.region.setAttribute('retry-text', tPortal('simulator.retry'));
    this.ref.region.addEventListener('async-state-retry', () => this.load({ projectId: this._projectId }));
    fillOptions(this.ref.complexity, COMPLEXITIES.map((value) => ({
      value,
      label: value,
    })));
    this.onKind();
  }

  destroyCallback() {
    clearTimeout(this._timer);
    this._loads.dispose();
    this._runs.dispose();
  }

  onKind() {
    this.setAttribute('data-kind', this.ref.kind.value);
    this.schedule();
  }

  /**
   * @param {{ projectId?: string|null }} [options] the scope pinned in the resource editor
   */
  async load({ projectId = null } = {}) {
    this._projectId = projectId;
    let result = await loadInto(this.ref.region, this._loads, scope('load', projectId), async ({ signal }) => {
      let [policy, capabilities, facts] = await Promise.all([
        requestJson('/api/settings/resource-policy', { signal }),
        requestJson('/api/settings/capabilities', { signal }),
        loadHostFacts({ signal }),
      ]);
      return {
        policy,
        capabilities,
        ...facts,
      };
    }, {
      describeError: (error) => tPortal('simulator.unavailable', { error: /** @type {Error} */ (error).message }),
      apply: (facts) => {
        this._facts = facts;
        this.fillControls();
      },
    });
    if (result.status === 'ready') await this.run();
  }

  fillControls() {
    let { policy, capabilities } = this._facts;
    fillOptions(this.ref.stage, Object.keys(policy.preview?.policy?.stages || {}).map((value) => ({
      value,
      label: value,
    })));
    fillOptions(this.ref.capability, (capabilities.catalog?.capabilities || []).map(({ name }) => ({
      value: name,
      label: name,
    })));
    fillOptions(this.ref.role, [
      {
        value: '',
        label: tPortal('simulator.anyRole'),
      },
      ...knownRoles(policy.preview?.policy, capabilities.document).map((value) => ({
        value,
        label: value,
      })),
    ]);
    this.fillSteps();
  }

  fillSteps() {
    fillOptions(this.ref.step, [
      {
        value: '',
        label: tPortal('simulator.noStep'),
      },
      ...capabilitySteps(this._facts?.capabilities?.document, this.ref.capability.value).map((value) => ({
        value,
        label: value,
      })),
    ]);
  }

  schedule() {
    if (!this._facts) return;
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.run(), PREVIEW_DELAY_MS);
  }

  // Only the newest preview is shown.
  async run() {
    if (!this._facts) return;
    let kind = this.ref.kind.value;
    if (kind === 'capability') this.fillSteps();
    let ticket = this._runs.begin(scope(`preview:${kind}`, this._projectId));
    let role = this.ref.role.value || null;
    try {
      let simulation;
      if (kind === 'stage') {
        let preview = await postJson('/api/settings/resource-policy/preview', {
          context: {
            projectId: this._projectId,
            role,
            complexity: this.ref.complexity.value || null,
          },
        }, { signal: ticket.signal });
        let row = (preview.rows || []).find((item) => item.stage === this.ref.stage.value) || preview.rows?.[0];
        simulation = row ? stageSimulation(row, this._facts.host, tPortal) : null;
      } else {
        let [workflowId = null, stepId = null] = this.ref.step.value ? this.ref.step.value.split('/') : [];
        let preview = await postJson('/api/settings/capabilities/preview', {
          context: {
            projectId: this._projectId,
            targets: [
              {
                capability: this.ref.capability.value,
                workflowId,
                stepId,
              },
            ],
            consumer: {
              role,
            },
          },
        }, { signal: ticket.signal });
        let row = preview.rows?.[0];
        simulation = row
          ? capabilitySimulation(row, preview.resources || [], this._facts.profiles?.effective || {}, this._facts.host, tPortal)
          : null;
      }
      if (!ticket.isCurrent()) return;
      this.show(simulation);
    } catch (error) {
      if (isAbortError(error) || !ticket.isCurrent()) return;
      this.show(null, tPortal('simulator.unavailable', { error: /** @type {Error} */ (error).message }));
    }
  }

  /**
   * @param {import('./routing-simulation.js').Simulation|null} simulation
   * @param {string} [failure]
   */
  show(simulation, failure = '') {
    let patch = {
      verdictText: simulation ? tPortal(simulation.allowed ? 'simulator.allowed' : 'simulator.refused') : failure || tPortal('simulator.none'),
      verdictVariant: simulation ? (simulation.allowed ? 'success' : 'error') : 'neutral',
    };
    for (let key of FIELD_KEYS) {
      let field = simulation?.fields.find((item) => item.key === key);
      patch[`${key}Text`] = field?.text || '-';
      patch[`${key}Variant`] = field?.variant || 'neutral';
    }
    this.set$(patch);
    this.ref.why.replaceChildren(...(simulation?.explanations || []).map((text) => {
      let item = document.createElement('li');
      item.textContent = text;
      return item;
    }));
  }
}

RoutingSimulator.template = template;

RoutingSimulator.rootStyles = /*css*/ `
pg-routing-simulator {
  display: flex;
  flex-direction: column;
  min-height: 0;

  &[hidden] {
    display: none;
  }

  &[data-kind='stage'] [data-kind='capability'],
  &[data-kind='capability'] [data-kind='stage'] {
    display: none;
  }

  .rs-body {
    display: flex;
    flex-direction: column;
    gap: var(--sn-space-md);
    padding: var(--sn-space-md);
    overflow-y: auto;
  }

  .rs-controls {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(12rem, 1fr));
    align-items: end;
    gap: var(--sn-space-sm);
  }

  .rs-result {
    display: flex;
    flex-direction: column;
    gap: var(--sn-space-sm);
  }

  .rs-verdict {
    display: flex;
    align-items: center;
    gap: var(--sn-space-sm);
  }

  .rs-verdict-label {
    color: var(--sn-header-section-title-color);
    font-size: var(--sn-header-section-title-size);
    font-weight: var(--sn-header-section-title-weight);
  }

  .rs-value {
    display: inline-flex;
    align-items: center;
    gap: var(--sn-space-sm);
  }

  .rs-why {
    margin: 0;
    padding-inline-start: var(--sn-space-md);
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-sm);
  }
}
`;

RoutingSimulator.reg('pg-routing-simulator');

export default RoutingSimulator;
