import { tPortal } from '../../common/localization.js';

// The pane header names the feed and counts its events, so the feed's own header stays hidden.
export default `
  <sn-section-header level="pane" process-inner-html="false" heading="${tPortal('opsPanel.events')}">
    <sn-badge slot="actions" ref="eventCount">0</sn-badge>
  </sn-section-header>
  <sn-event-feed ref="eventFeed"></sn-event-feed>
`;
