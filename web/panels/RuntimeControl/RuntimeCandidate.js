import { Symbiote, html } from '@symbiotejs/symbiote';
import { sharedUiStyles as cssShared } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/surface';
import './runtime-activation-locales.js';
import { tPortal } from '../../common/localization.js';
import { applyCardControl, previewCardControl } from '../../services/workflow-card-controls.js';
import { reasonText } from './runtime-activation-view.js';
import css from './RuntimeControl.css.js';

const ACTION = 'activate_runtime';

// One staged release a card carries. Activation is the owner command of that card: the preview binds the
// command to the candidate commit, the state snapshot and the card revision it showed.
export class RuntimeCandidate extends Symbiote {
  init$ = {
    cardId: '',
    title: '',
    version: 0,
    commit: '',
    commitShort: '',
    releaseDir: '',
    refusalText: '',
    previewText: '',
    statusText: '',
    snapshotId: '',
    canActivate: false,
    busy: false,
    onPreview: () => this.preview(),
    onActivate: () => this.activate(),
  };

  async preview() {
    this.$.busy = true;
    this.$.canActivate = false;
    this.$.statusText = '';
    try {
      let preview = await previewCardControl({
        cardId: this.$.cardId,
        action: ACTION,
        params: {},
      });
      if (!preview.available) {
        this.$.previewText = '';
        this.$.statusText = tPortal('runtimeActivation.refused', {
          reason: reasonText(preview.reason),
        });
        return;
      }
      this.$.snapshotId = preview.snapshotId;
      this.$.previewText = tPortal('runtimeActivation.previewSummary', {
        ...preview.drain,
        snapshotId: preview.snapshotId,
        commit: this.$.commitShort,
      });
      this.$.canActivate = true;
    } catch (error) {
      this.$.statusText = error.message;
    } finally {
      this.$.busy = false;
    }
  }

  async activate() {
    if (!this.$.canActivate) return;
    this.$.busy = true;
    this.$.canActivate = false;
    try {
      let applied = await applyCardControl({
        cardId: this.$.cardId,
        action: ACTION,
        commandId: globalThis.crypto.randomUUID(),
        expectedVersion: this.$.version,
        params: {
          candidateSha: this.$.commit,
          snapshotId: this.$.snapshotId,
        },
      });
      this.$.statusText = applied.ok
        ? tPortal('runtimeActivation.started', {
          id: applied.detail ?? '',
        })
        : tPortal('runtimeActivation.refused', {
          reason: reasonText(applied.reason ?? applied.status),
        });
      this.dispatchEvent(new CustomEvent('runtime-activation-changed', {
        bubbles: true,
      }));
    } catch (error) {
      this.$.statusText = error.message;
    } finally {
      this.$.busy = false;
    }
  }
}

RuntimeCandidate.template = html`
<sn-card process-inner-html="false" class="rtc-instance">
  <div class="rtc-instance-head">
    <div class="rtc-instance-name" ${{ textContent: 'title', title: 'releaseDir' }}></div>
    <div class="rtc-updated" ${{ textContent: 'commitShort', title: 'commit' }}></div>
  </div>
  <div class="rtc-summary-note" ${{ textContent: 'refusalText', '@hidden': '!refusalText' }}></div>
  <div class="rtc-summary-note" ${{ textContent: 'previewText', '@hidden': '!previewText' }}></div>
  <div class="rtc-summary-note" ${{ textContent: 'statusText', '@hidden': '!statusText' }}></div>
  <div>
    <sn-button ${{ onclick: 'onPreview', '@disabled': 'busy' }}>${tPortal('runtimeActivation.preview')}</sn-button>
    <sn-button variant="primary" ${{ onclick: 'onActivate', '@disabled': '!canActivate' }}>${tPortal('runtimeActivation.activate')}</sn-button>
  </div>
</sn-card>
`;

RuntimeCandidate.rootStyles = cssShared + css;
RuntimeCandidate.reg('rc-runtime-candidate');

export default RuntimeCandidate;
