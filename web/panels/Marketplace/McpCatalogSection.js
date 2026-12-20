import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/layout';

const css = `
mp-catalog-section {
  display: block;

  .mp-category {
    padding: 0 var(--sn-step-8);
  }

  sn-section-header {
    margin-bottom: var(--sn-step-6);
    padding: var(--sn-step-8) 0 var(--sn-step-4);
    border-bottom: 1px solid var(--sn-sys-outline-subtle);
  }

  .mp-category-badge {
    padding: 1px var(--sn-step-3);
    border-radius: var(--sn-radius-sm, 4px);
    font-size: var(--sn-text-2xs);
    font-weight: var(--sn-header-section-title-weight);
  }

  .mp-badge-rnd-pro {
    background: var(--sn-provider-rnd-pro-bg);
    color: var(--sn-provider-rnd-pro-color);
  }

  .mp-badge-official {
    background: var(--sn-provider-official-bg);
    color: var(--sn-provider-official-color);
  }

  .mp-badge-google {
    background: var(--sn-provider-google-bg);
    color: var(--sn-provider-google-color);
  }

  .mp-badge-community {
    background: var(--sn-provider-community-bg);
    color: var(--sn-provider-community-color);
  }

  .mp-category-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: var(--sn-step-6);
    padding-bottom: var(--sn-step-4);
  }
}
`;

export class McpCatalogSection extends Symbiote {
  init$ = {
    categoryLabel: '',
    categoryIcon: 'inventory_2',
    badgeClass: 'mp-category-badge',
    count: 0,
    catalogItems: [],
  };
}

McpCatalogSection.template = html`
<div class="mp-category">
  <sn-section-header process-inner-html="false" ${{ '@heading': 'categoryLabel', '@icon': 'categoryIcon' }}>
    <span ${{ className: 'badgeClass', textContent: 'count' }}></span>
  </sn-section-header>
  <div class="mp-category-grid" ${{ itemize: 'catalogItems', 'item-tag': 'mp-server-card' }}></div>
</div>
`;

McpCatalogSection.rootStyles = css;
McpCatalogSection.reg('mp-catalog-section');

export default McpCatalogSection;
