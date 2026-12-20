import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

export default html`
<sn-list-detail-shell process-inner-html="false"
  sidebar-icon="rate_review"
  detail-icon="description"
  ${{ '@sidebar-title': 'title', '@detail-title': 'detailTitle', '@detail-description': 'detailDescription', '@has-detail': 'hasSelection' }}
>
  <sn-button slot="sidebar-actions" variant="icon" title="${tPortal('review.back')}" ${{ onclick: 'onBack' }}>
    <span class="material-symbols-outlined">arrow_back</span>
  </sn-button>
  <sn-button slot="sidebar-actions" variant="icon" title="${tPortal('review.refresh')}" ${{ onclick: 'onRefresh' }}>
    <span class="material-symbols-outlined">refresh</span>
  </sn-button>
  <div slot="list" class="review-list" ${{ '@aria-busy': 'busyAttr' }}>
    <p class="list-status" role="status" ${{ '@hidden': '!statusText' }}>
      <sn-spinner ${{ '@hidden': '!busy' }}></sn-spinner>
      <span ${{ textContent: 'statusText' }}></span>
    </p>
    <div class="summary" ${{ '@hidden': '!loaded' }}>
      <p class="line">
        <strong ${{ textContent: 'roundText' }}></strong>
        <span ${{ textContent: 'progressText' }}></span>
      </p>
      <p class="publication" ${{ '@hidden': '!publicationText', '@data-state': 'publicationState' }}>
        <span ${{ textContent: 'publicationText' }}></span>
        <a target="_blank" rel="noopener" ${{ '@href': 'publicationLink', '@hidden': '!publicationLink' }}>${tPortal('review.publication.open')}</a>
        <sn-button ${{ '@hidden': '!canRetry', onclick: 'onRetry' }}>${tPortal('review.publication.retry')}</sn-button>
      </p>
      <p class="head-update" ${{ '@hidden': '!headUpdateText' }}>
        <span ${{ textContent: 'headUpdateText' }}></span>
        <sn-button ${{ onclick: 'onUseHead' }}>${tPortal('review.useHead')}</sn-button>
      </p>
      <p class="head">
        <label>
          <span>${tPortal('review.headLabel')}</span>
          <input ref="headInput" type="text" spellcheck="false" ${{ onkeydown: 'onHeadKeydown' }}>
        </label>
        <sn-button ${{ onclick: 'onApplyHead' }}>${tPortal('review.applyHead')}</sn-button>
      </p>
      <p class="actions">
        <sn-checkbox ref="sinceToggle" ${{ '@hidden': '!canFilterSince', '@checked': 'sinceOnly' }}>${tPortal('review.sinceLastReview')}</sn-checkbox>
        <sn-button variant="primary" ${{ onclick: 'onSubmit' }}>${tPortal('review.submit')}</sn-button>
      </p>
    </div>
    <div class="entries" ${{ itemize: 'entries', 'item-tag': 'pg-review-entry' }}></div>
  </div>
  <div slot="detail" class="review-detail" ${{ '@aria-busy': 'detailBusyAttr' }}>
    <div class="toolbar">
      <sn-button variant="icon" title="${tPortal('review.prevFile')}" ${{ onclick: 'onPrevFile' }}>
        <span class="material-symbols-outlined">arrow_upward</span>
      </sn-button>
      <sn-button variant="icon" title="${tPortal('review.nextFile')}" ${{ onclick: 'onNextFile' }}>
        <span class="material-symbols-outlined">arrow_downward</span>
      </sn-button>
      <sn-button variant="icon" title="${tPortal('review.prevChange')}" ${{ onclick: 'onPrevChange' }}>
        <span class="material-symbols-outlined">keyboard_arrow_up</span>
      </sn-button>
      <sn-button variant="icon" title="${tPortal('review.nextChange')}" ${{ onclick: 'onNextChange' }}>
        <span class="material-symbols-outlined">keyboard_arrow_down</span>
      </sn-button>
      <sn-checkbox ref="viewedToggle" ${{ '@checked': 'currentViewed' }}>${tPortal('review.viewed')}</sn-checkbox>
      <span class="views" role="group" aria-label="${tPortal('review.view')}" ${{ itemize: 'views', '@hidden': '!hasViews' }}>
        <template>
          <sn-button process-inner-html="false" ${{ '@aria-pressed': 'pressed', '@data-commit': 'commit', onclick: '^onViewChoice' }}><span ${{ textContent: 'label' }}></span></sn-button>
        </template>
      </span>
    </div>
    <p class="commit-note" ${{ '@hidden': '!commitView' }}>${tPortal('review.commitViewNote')}</p>
    <sn-banner process-inner-html="false" variant="warning" ${{ hidden: '!diffNotice' }}>{{diffNotice}}</sn-banner>
    <sn-empty-state process-inner-html="false" ${{ hidden: '!diffEmptyText' }}>{{diffEmptyText}}</sn-empty-state>
    <sn-source-diff readonly commentable ref="diff" ${{ hidden: '!hasDiff' }}></sn-source-diff>
    <pg-review-comments ref="comments"></pg-review-comments>
  </div>
  <sn-empty-state process-inner-html="false" slot="detail-empty">${tPortal('review.selectFile')}</sn-empty-state>
</sn-list-detail-shell>
<pg-review-submit ref="submit"></pg-review-submit>
`;
