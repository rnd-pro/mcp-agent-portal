import { Symbiote, html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import { createLatest, loadInto } from '../../common/request-scope.js';
import { loadHostFacts } from './host-facts.js';
import { RESOURCE_SECTION_EVENT } from './resource-sections.js';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/layout';

const SCOPE = {
  project: 'global',
  tab: 'resource-groups',
  panel: 'isolation-view',
  operation: 'load',
};

const COLUMNS = [
  'profile',
  'mode',
  'test',
  'source',
];

/** @param {string} mode */
function modeLabel(mode) {
  return mode ? tPortal(`isolationView.mode.${mode}`) : '-';
}

/**
 * The rows of the isolation table: every effective operation profile, its required mode and whether the mode comes
 * from a saved setting or the built-in profile.
 * @param {{ effective?: Record<string, any>, saved?: Record<string, any> }} profiles
 */
export function isolationRows(profiles) {
  return Object.entries(profiles?.effective || {}).map(([name, profile]) => ({
    id: name,
    profile: name,
    mode: modeLabel(profile.isolation),
    test: tPortal(profile.test ? 'isolationView.yes' : 'isolationView.no'),
    source: tPortal(profiles.saved?.[name]?.isolation ? 'isolationView.saved' : 'isolationView.builtIn'),
  }));
}

// Read-only isolation section of the resource editor: the mode each operation profile requires and the operations the
// host refused before launch for their mode. Modes are edited in the Operations section (pg-host-profiles).
export class IsolationView extends Symbiote {
  init$ = {
    noRefusals: true,
    onEdit: () => this.dispatchEvent(new CustomEvent(RESOURCE_SECTION_EVENT, {
      bubbles: true,
      detail: {
        section: 'operations',
      },
    })),
  };

  _loads = createLatest();

  renderCallback() {
    this.ref.table.setColumns(COLUMNS.map((key) => ({
      key,
      label: tPortal(`isolationView.${key}`),
      ...(key === 'profile' || key === 'mode' ? { pinned: 'left', width: 128 } : {}),
    })));
    this.ref.region.setAttribute('retry-text', tPortal('text.retry'));
    this.ref.region.addEventListener('async-state-retry', () => this.load());
  }

  destroyCallback() {
    this._loads.dispose();
  }

  load() {
    let region = this.ref.region;
    return loadInto(region, this._loads, SCOPE, ({ signal }) => loadHostFacts({ signal }), {
      describeError: (error) => tPortal('isolationView.loadFailed', { error: /** @type {Error} */ (error).message }),
      apply: ({ profiles, host }) => {
        this.ref.table.setData({
          rows: isolationRows(profiles),
        });
        let refusals = (host?.history || [])
          .filter((entry) => entry.exitReason === 'refused_isolation')
          .map((entry) => {
            let item = document.createElement('li');
            item.textContent = tPortal('isolationView.refusal', {
              label: entry.label || entry.profile,
              mode: modeLabel(entry.isolation?.required),
              detail: entry.isolation?.detail || '',
            });
            return item;
          });
        this.ref.refusals.replaceChildren(...refusals);
        this.$.noRefusals = refusals.length === 0;
      },
    });
  }
}

IsolationView.template = html`
  <sn-async-state process-inner-html="false" state="loading" ${{ ref: 'region' }}>
    <div class="iso-body">
      <sn-section-header process-inner-html="false" heading="${tPortal('isolationView.title')}" description="${tPortal('isolationView.note')}">
        <sn-button slot="actions" ${{ onclick: 'onEdit' }}><span class="material-symbols-outlined" aria-hidden="true">tune</span>${tPortal('isolationView.edit')}</sn-button>
      </sn-section-header>
      <sn-data-table ${{ ref: 'table' }}></sn-data-table>
      <sn-section-header heading="${tPortal('isolationView.refusals')}"></sn-section-header>
      <sn-empty-state ${{ '@hidden': '!noRefusals' }}>${tPortal('isolationView.noRefusals')}</sn-empty-state>
      <ul class="iso-refusals" ${{ ref: 'refusals', '@hidden': 'noRefusals' }}></ul>
    </div>
  </sn-async-state>
`;

IsolationView.rootStyles = /*css*/ `
pg-isolation-view {
  display: flex;
  flex-direction: column;
  min-height: 0;

  &[hidden] {
    display: none;
  }

  > sn-async-state {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
  }

  .iso-body {
    display: flex;
    flex-direction: column;
    gap: var(--sn-space-md);
    padding: var(--sn-space-md);
    overflow-y: auto;
  }

  .iso-refusals {
    margin: 0;
    padding-inline-start: var(--sn-space-md);
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-sm);
  }
}
`;

IsolationView.reg('pg-isolation-view');

export default IsolationView;
