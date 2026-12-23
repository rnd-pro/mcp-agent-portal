import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/display';
import { tPortal } from '../../common/localization.js';
import { artifactRow } from './artifact-view.js';

/** Results of agent tasks, one row each. The attribute `with-tasks` names the task of every row. */
export class ArtifactList extends Symbiote {
  init$ = {
    rows: [],
  };

  /**
   * @param {import('../../services/artifacts.js').ListedArtifact[]} artifacts
   */
  setArtifacts(artifacts) {
    this.$.rows = artifacts.map(artifactRow);
  }
}

ArtifactList.template = html`
<ul ${{ itemize: 'rows' }}>
  <template>
    <li>
      <span class="material-symbols-outlined" aria-hidden="true" ${{ textContent: 'icon' }}></span>
      <div class="name">
        <a rel="noopener" ${{ '@href': 'href', '@target': 'target', '@hidden': '!href', textContent: 'label' }}></a>
        <span ${{ '@hidden': '!plainLabel', textContent: 'plainLabel' }}></span>
        <sn-badge variant="warning" ${{ '@hidden': '!temporary' }}>${tPortal('artifacts.state.temporary')}</sn-badge>
        <sn-badge variant="error" ${{ '@hidden': '!missing' }}>${tPortal('artifacts.state.missing')}</sn-badge>
        <sn-badge variant="neutral" ${{ '@hidden': '!earlier' }}>${tPortal('artifacts.state.earlier')}</sn-badge>
      </div>
      <a class="download" ${{ '@href': 'downloadHref', '@hidden': '!downloadHref' }}>${tPortal('artifacts.download')}</a>
      <div class="facts">
        <a class="task" ${{ '@href': 'cardHref', textContent: 'cardText' }}></a>
        <span ${{ textContent: 'facts' }}></span>
      </div>
    </li>
  </template>
</ul>
`;

ArtifactList.rootStyles = `
pg-artifact-list {
  display: block;
  font-size: var(--sn-text-xs);

  ul {
    display: grid;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  li {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--sn-step-2) var(--sn-step-4);
    padding: var(--sn-step-4) 0;
    border-block-end: 1px solid var(--sn-sys-outline-subtle);
  }

  .name {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sn-step-2) var(--sn-step-3);
    overflow-wrap: anywhere;
  }

  .facts {
    display: grid;
    grid-column: 2 / -1;
    gap: var(--sn-step-1);
    color: var(--sn-sys-on-surface-dim);
    overflow-wrap: anywhere;
  }

  a {
    color: var(--sn-sys-accent);
  }

  &:not([with-tasks]) .task,
  [hidden] {
    display: none;
  }
}
`;

ArtifactList.reg('pg-artifact-list');
export default ArtifactList;
