import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import { getActiveRouteProjectId } from '../../explorer-context.js';
import { tPortal } from '../../common/localization.js';
import { createLatest, loadInto } from '../../common/request-scope.js';
import { listArtifacts } from '../../services/artifacts.js';
import { ARTIFACT_KINDS, taskLabel } from './artifact-view.js';
import './ArtifactList.js';

const ALL = 'all';

/** @typedef {import('../../services/artifacts.js').ListedArtifact} ListedArtifact */

/** The results of all tasks of a project. */
export class ArtifactsPanel extends Symbiote {
  init$ = {
    showTemporary: false,
    temporaryText: '',
    noMatch: false,
    onRefresh: () => this.#load(),
  };

  #projectId = '';
  #requests = createLatest();
  /** @type {ListedArtifact[]} */
  #artifacts = [];

  #onFocus = () => {
    if (this.checkVisibility()) this.#load();
  };

  initCallback() {
    this.#projectId = this.closest('pg-workspace')?.getAttribute('project-id') || getActiveRouteProjectId() || '';
    this.ref.kind.addEventListener('sn-select-change', () => this.#filter());
    this.ref.task.addEventListener('sn-select-change', () => this.#filter());
    this.ref.temporary.addEventListener('sn-control-change', (event) => {
      this.$.showTemporary = event.detail.checked;
      this.#filter();
    });
    this.ref.region.addEventListener('async-state-retry', () => this.#load());
    window.addEventListener('focus', this.#onFocus);
    this.#load();
  }

  destroyCallback() {
    window.removeEventListener('focus', this.#onFocus);
    this.#requests.dispose();
  }

  #load() {
    return loadInto(this.ref.region, this.#requests, {
      project: this.#projectId || 'global',
      tab: 'workspace',
      panel: 'artifacts',
      operation: 'list',
    }, ({ signal }) => listArtifacts(this.#projectId ? {
      projectId: this.#projectId,
    } : {}, signal, this.#artifacts), {
      isEmpty: (artifacts) => !artifacts.length,
      apply: (artifacts) => {
        if (artifacts === this.#artifacts) return;
        this.#artifacts = artifacts;
        this.#fillFilters();
        this.#render();
      },
    });
  }

  #fillFilters() {
    let kinds = ARTIFACT_KINDS.filter((kind) => this.#artifacts.some((artifact) => artifact.kind === kind));
    this.#fill(this.ref.kind, [
      [ALL, tPortal('artifacts.filter.allKinds')],
      ...kinds.map((kind) => [kind, tPortal(`artifacts.kind.${kind}`)]),
    ]);
    this.#fill(this.ref.task, [
      [ALL, tPortal('artifacts.filter.allTasks')],
      ...new Map(this.#artifacts.map((artifact) => [artifact.taskId, taskLabel(artifact)])),
    ]);
    this.$.temporaryText = tPortal('artifacts.filter.temporary', {
      count: this.#artifacts.filter(({ temporary }) => temporary).length,
    });
  }

  /**
   * A choice that is still offered stays; the select reads its options from its own children.
   * @param {any} select
   * @param {Iterable<string[]>} options
   */
  #fill(select, options) {
    let entries = [...options];
    for (let option of select.querySelectorAll(':scope > option')) option.remove();
    select.append(...entries.map(([value, label]) => new Option(label, value)));
    if (!entries.some(([value]) => value === select.value)) select.value = ALL;
  }

  #filter() {
    this.ref.list.showFirstPage();
    this.#render();
  }

  #render() {
    let kind = this.ref.kind.value;
    let task = this.ref.task.value;
    let shown = this.#artifacts.filter((artifact) => (this.$.showTemporary || !artifact.temporary)
      && (kind === ALL || artifact.kind === kind)
      && (task === ALL || artifact.taskId === task));
    this.ref.list.setArtifacts(shown);
    this.$.noMatch = !shown.length;
  }
}

ArtifactsPanel.template = html`
<header>
  <sn-select ref="kind" value="${ALL}" aria-label="${tPortal('artifacts.filter.kind')}"></sn-select>
  <sn-select ref="task" value="${ALL}" aria-label="${tPortal('artifacts.filter.task')}"></sn-select>
  <sn-checkbox ref="temporary" process-inner-html="false" ${{ '@checked': 'showTemporary' }}><span ${{ textContent: 'temporaryText' }}></span></sn-checkbox>
  <sn-button variant="icon" aria-label="${tPortal('artifacts.refresh')}" title="${tPortal('artifacts.refresh')}" ${{ onclick: 'onRefresh' }}>
    <span class="material-symbols-outlined" aria-hidden="true">refresh</span>
  </sn-button>
</header>
<sn-async-state
  ref="region"
  process-inner-html="false"
  empty-text="${tPortal('artifacts.empty')}"
  failed-text="${tPortal('artifacts.failed')}"
  retry-text="${tPortal('text.retry')}">
  <pg-artifact-list ref="list"></pg-artifact-list>
  <sn-empty-state ${{ '@hidden': '!noMatch' }}>${tPortal('artifacts.noMatch')}</sn-empty-state>
</sn-async-state>
`;

ArtifactsPanel.rootStyles = `
pg-artifacts {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  height: 100%;

  > header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sn-step-4) var(--sn-step-6);
    padding: var(--sn-step-4) var(--sn-step-6);
    border-block-end: 1px solid var(--sn-sys-outline-subtle);
    font-size: var(--sn-text-xs);

    sn-select {
      inline-size: 240px;

      > option {
        display: none;
      }
    }

    sn-button {
      margin-inline-start: auto;
    }
  }

  > sn-async-state {
    overflow-y: auto;
    padding: 0 var(--sn-step-6);
  }

  sn-empty-state[hidden] {
    display: none;
  }
}
`;

ArtifactsPanel.reg('pg-artifacts');
export default ArtifactsPanel;
