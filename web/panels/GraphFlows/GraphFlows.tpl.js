import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

export default html`
<div class="flows-shell">
  <sn-section-header level="pane" process-inner-html="false">
    <sn-button slot="actions" variant="icon" ref="refreshBtn" title="${tPortal('paneHeader.reloadFlows')}" aria-label="${tPortal('paneHeader.reloadFlows')}">
      <span class="material-symbols-outlined" aria-hidden="true">refresh</span>
    </sn-button>
  </sn-section-header>
  <sn-async-state
    class="flows-region"
    ref="region"
    process-inner-html="false"
    empty-text="${tPortal('text.noGraphStories')}"
    retry-text="${tPortal('text.retry')}">
    <div class="flows-list" ref="storyList" ${{ itemize: 'storyItems', 'item-tag': 'pg-flow-story-item' }}></div>
  </sn-async-state>
  <section class="flows-beat" ref="beatPanel" ${{ '@hidden': '!hasBeat' }}>
    <div class="flows-beat-kicker" ref="beatKicker" ${{ textContent: 'beatKicker' }}></div>
    <h3 ref="beatTitle" ${{ textContent: 'beatTitle' }}></h3>
    <p ref="beatNarrative" ${{ textContent: 'beatNarrative' }}></p>
    <div class="flows-tags" ref="beatTags" ${{ itemize: 'beatTagItems', 'item-tag': 'pg-flow-tag-item' }}></div>
    <footer>
      <sn-button ref="prevBtn" title="${tPortal('graphFlows.previousBeat')}">
        <span class="material-symbols-outlined">chevron_left</span>
        ${tPortal('text.prev')}
      </sn-button>
      <sn-button variant="primary" ref="attachBtn" title="${tPortal('graphFlows.attachBeat')}">
        <span class="material-symbols-outlined">add_comment</span>
        ${tPortal('text.attach')}
      </sn-button>
      <sn-button ref="nextBtn" title="${tPortal('graphFlows.nextBeat')}">
        ${tPortal('text.next')}
        <span class="material-symbols-outlined">chevron_right</span>
      </sn-button>
    </footer>
  </section>
</div>
`;
