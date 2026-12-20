import { Symbiote, html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/surface';

const DECISIONS = {
  changes: 'changes_requested',
  approve: 'approved',
};

// The submit dialog of a round: the decision, then the exact message the card's agent receives (one per round,
// owner decision D6) and the section the review record gets (D3), both read from the server before anything is sent.
export class ReviewSubmit extends Symbiote {
  init$ = {
    title: '',
    message: '',
    section: '',
    noRecord: false,
    statusText: '',
    busy: false,
    onSend: () => this.#send(),
    onCancel: () => this.ref.dialog.close(),
  };

  #decision = DECISIONS.changes;
  /** @type {{ preview: (decision: string) => Promise<any>, submit: (decision: string) => Promise<any> }|null} */
  #actions = null;
  #previewId = 0;

  renderCallback() {
    this.addEventListener('sn-control-change', (event) => {
      let detail = /** @type {CustomEvent} */ (event).detail;
      if (detail?.control !== 'radio' || !detail.checked) return;
      this.#decision = detail.value;
      this.#loadPreview();
    });
  }

  /**
   * @param {number} round
   * @param {{ preview: (decision: string) => Promise<any>, submit: (decision: string) => Promise<any> }} actions
   */
  open(round, actions) {
    this.#actions = actions;
    this.#decision = DECISIONS.changes;
    for (let radio of this.querySelectorAll('sn-radio')) {
      /** @type {any} */ (radio).checked = radio.getAttribute('value') === this.#decision;
    }
    this.$.title = tPortal('review.submit.title', {
      number: round,
    });
    this.$.statusText = '';
    this.ref.dialog.show();
    this.#loadPreview();
  }

  async #loadPreview() {
    let previewId = ++this.#previewId;
    this.$.message = tPortal('text.loadingDots');
    this.$.section = '';
    try {
      let preview = await this.#actions.preview(this.#decision);
      if (previewId !== this.#previewId) return;
      this.$.message = preview.message;
      this.$.section = preview.section;
      this.$.noRecord = !preview.documentId;
    } catch (error) {
      if (previewId !== this.#previewId) return;
      this.$.message = '';
      this.$.statusText = tPortal('review.submit.failed', {
        message: error.message,
      });
    }
  }

  async #send() {
    if (this.$.busy) return;
    this.$.busy = true;
    this.$.statusText = tPortal('review.submit.sending');
    try {
      await this.#actions.submit(this.#decision);
      this.$.statusText = '';
      this.ref.dialog.close();
    } catch (error) {
      this.$.statusText = tPortal('review.submit.failed', {
        message: error.message,
      });
    }
    this.$.busy = false;
  }
}

ReviewSubmit.template = html`
<sn-dialog ref="dialog" process-inner-html="false" ${{ '@label': 'title' }}>
  <div class="submit-body">
    <fieldset>
      <legend>${tPortal('review.submit.decision')}</legend>
      <sn-radio name="review-decision" value="${DECISIONS.changes}" checked>${tPortal('review.submit.changes')}</sn-radio>
      <sn-radio name="review-decision" value="${DECISIONS.approve}">${tPortal('review.submit.approve')}</sn-radio>
    </fieldset>
    <h4>${tPortal('review.submit.message')}</h4>
    <pre ${{ textContent: 'message' }}></pre>
    <h4>${tPortal('review.submit.record')}</h4>
    <p class="note" ${{ '@hidden': '!noRecord' }}>${tPortal('review.submit.noRecord')}</p>
    <pre ${{ textContent: 'section', '@hidden': '!section' }}></pre>
    <p class="status" role="status" ${{ textContent: 'statusText', '@hidden': '!statusText' }}></p>
  </div>
  <sn-button slot="footer" ${{ onclick: 'onCancel' }}>${tPortal('review.submit.cancel')}</sn-button>
  <sn-button slot="footer" variant="primary" ${{ onclick: 'onSend', '@disabled': 'busy' }}>${tPortal('review.submit.send')}</sn-button>
</sn-dialog>
`;

ReviewSubmit.rootStyles = `
pg-review-submit {
  display: contents;

  sn-dialog {
    --sn-dialog-max-width: min(760px, 96vw);
  }

  .submit-body {
    display: grid;
    gap: var(--sn-step-3);
  }

  fieldset {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sn-step-6);
    margin: 0;
    padding: 0;
    border: 0;

    legend {
      margin-bottom: var(--sn-step-2);
      font-size: var(--sn-text-xs);
      font-weight: 600;
    }
  }

  h4 {
    margin: 0;
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-xs);
    font-weight: 600;
  }

  pre {
    max-block-size: 30vh;
    margin: 0;
    padding: var(--sn-step-3);
    overflow: auto;
    background: var(--sn-sys-surface-sunken);
    font-family: var(--sn-code-font-family, monospace);
    font-size: var(--sn-text-xs);
    white-space: pre-wrap;
  }

  .note,
  .status {
    margin: 0;
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-xs);
  }

  [hidden] {
    display: none;
  }
}
`;

ReviewSubmit.reg('pg-review-submit');
export default ReviewSubmit;
