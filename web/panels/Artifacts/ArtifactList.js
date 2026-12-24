import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import { tPortal } from '../../common/localization.js';
import { artifactRow } from './artifact-view.js';

const PAGE_SIZE = 50;

/** Results of agent tasks, one row each, in pages. */
export class ArtifactList extends Symbiote {
  init$ = {
    rows: [],
    onePage: true,
  };

  /** @type {import('../../services/artifacts.js').ListedArtifact[]} */
  #artifacts = [];
  #cardId = '';

  initCallback() {
    this.ref.pages.addEventListener('sn-page-change', () => {
      this.#render();
      this.scrollIntoView();
    });
  }

  /**
   * The page that is open stays, as far as there are that many.
   * @param {import('../../services/artifacts.js').ListedArtifact[]} artifacts
   * @param {string} [cardId] the card the list belongs to: only the results of other cards name theirs
   */
  setArtifacts(artifacts, cardId = '') {
    this.#artifacts = artifacts;
    this.#cardId = cardId;
    this.#render();
  }

  showFirstPage() {
    this.ref.pages.currentPage = 1;
  }

  #render() {
    let { pages } = this.ref;
    let count = Math.max(1, Math.ceil(this.#artifacts.length / PAGE_SIZE));
    let page = Math.min(pages.currentPage, count);
    pages.totalPages = count;
    pages.currentPage = page;
    this.$.onePage = count === 1;
    this.$.rows = this.#artifacts
      .slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
      .map((artifact) => artifactRow(artifact, this.#cardId));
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
        <a class="task" ${{ '@href': 'cardHref', '@hidden': '!cardText', textContent: 'cardText' }}></a>
        <span ${{ textContent: 'facts' }}></span>
      </div>
    </li>
  </template>
</ul>
<sn-pagination ref="pages" ${{ '@hidden': 'onePage' }}></sn-pagination>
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

  sn-pagination {
    margin-block: var(--sn-step-4);
  }

  [hidden] {
    display: none;
  }
}
`;

ArtifactList.reg('pg-artifact-list');
export default ArtifactList;
