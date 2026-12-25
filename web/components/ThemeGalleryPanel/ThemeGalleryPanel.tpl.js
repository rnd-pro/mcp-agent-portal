import { html } from '@symbiotejs/symbiote';

export default html`
<div class="tg-body">
  <aside class="tg-side" ${{ref: 'side'}}>
    <div class="tg-search">
      <input type="search" data-focus-key="search" ${{ref: 'search', oninput: 'onSearch'}}>
    </div>
    <div class="tg-families" ${{ref: 'families'}}></div>
    <div class="tg-filters" ${{ref: 'filters'}}></div>
    <div class="tg-ideas" ${{ref: 'ideas'}} hidden></div>
  </aside>
  <div class="tg-main">
    <div class="tg-bar-host" ${{ref: 'applied'}} hidden></div>
    <div class="tg-bar-host" ${{ref: 'fault'}} hidden></div>
    <p class="tg-status" role="status" ${{ref: 'status'}}></p>
    <p class="tg-notice" ${{ref: 'notice'}} hidden></p>
    <p class="tg-loading" ${{ref: 'loading'}}></p>
    <div class="tg-grid" ${{ref: 'grid'}}></div>
  </div>
  <aside class="tg-detail" ${{ref: 'detail'}} hidden></aside>
</div>
<div class="tg-tray" ${{ref: 'tray'}} hidden></div>
`;
