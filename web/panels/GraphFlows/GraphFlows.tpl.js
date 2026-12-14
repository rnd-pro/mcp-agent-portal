import { tPortal } from '../../common/localization.js';

export default `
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
    <div class="flows-list" ref="storyList"></div>
  </sn-async-state>
  <section class="flows-beat" ref="beatPanel" hidden>
    <div class="flows-beat-kicker" ref="beatKicker"></div>
    <h3 ref="beatTitle"></h3>
    <p ref="beatNarrative"></p>
    <div class="flows-tags" ref="beatTags"></div>
    <footer>
      <sn-button ref="prevBtn" title="Previous beat">
        <span class="material-symbols-outlined">chevron_left</span>
        Prev
      </sn-button>
      <sn-button variant="primary" ref="attachBtn" title="Attach beat to chat">
        <span class="material-symbols-outlined">add_comment</span>
        Attach
      </sn-button>
      <sn-button ref="nextBtn" title="Next beat">
        Next
        <span class="material-symbols-outlined">chevron_right</span>
      </sn-button>
    </footer>
  </section>
</div>
`;
