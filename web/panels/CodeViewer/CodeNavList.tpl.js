import { html } from '@symbiotejs/symbiote';

export default html`
  <header>
    <span class="nav-heading" ${{textContent: 'heading'}}></span>
    <sn-button variant="icon" size="sm" class="nav-close" process-inner-html="false" ${{
    onclick: 'onClose',
    '@aria-label': 'closeLabel',
    '@title': 'closeLabel',
  }}>
      <span class="material-symbols-outlined" aria-hidden="true">close</span>
    </sn-button>
  </header>
  <p class="nav-note" ${{
    textContent: 'note',
    '@hidden': '!note',
  }}></p>
  <div class="nav-items" role="list" ${{itemize: 'items'}}>
    <template>
      <p class="nav-group" ${{
    textContent: 'group',
    '@hidden': '!group',
  }}></p>
      <sn-button process-inner-html="false" class="nav-item" role="listitem" ${{
    onclick: '^onItemClick',
    '@data-index': 'index',
    '@hidden': '!label',
  }}>
        <span class="nav-label" ${{textContent: 'label'}}></span>
        <span class="nav-detail" ${{textContent: 'detail'}}></span>
      </sn-button>
    </template>
  </div>
`;
