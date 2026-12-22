import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/layout';
import { tPortal } from '../../common/localization.js';
import { createLatest, loadInto } from '../../common/request-scope.js';
import { proposalsClient } from '../../services/improvement-proposals.js';
import { commentRows, keptSelection, proposalLists, refusalText, trackerNotices } from './improvement-proposals-view-model.js';
import './ProposalItem.js';

// The owner's view of the permanent discussion card in the card inspector: the items with their decisions, the
// collapsed rejected list and the discussion. An approval names the revisions on screen; an item that changed
// meanwhile is refused by the server and shown with its new text.
export class ImprovementProposals extends Symbiote {
  init$ = {
    current: [],
    rejected: [],
    hasRejected: false,
    rejectedHeader: '',
    noCurrent: false,
    trackerNotices: [],
    hasTrackerNotices: false,
    comments: [],
    noComments: true,
    busy: false,
    hasSelection: false,
    approveSelectedText: '',
    statusText: '',
    onApproveSelected: () => this.#approve([...this.#selection].map(([id, revision]) => ({
      id,
      revision,
    }))),
    onComment: () => this.#comment(),
  };

  #cardId = '';
  #cardVersion = null;
  #requests = createLatest();
  #items = [];
  /** @type {Map<string, number>} */
  #selection = new Map();
  /** @type {Map<string, string>} */
  #notices = new Map();

  renderCallback() {
    this.ref.region.addEventListener('async-state-retry', () => this.#load());
    this.addEventListener('proposal-choose', (event) => {
      let { id, revision, chosen } = /** @type {CustomEvent} */ (event).detail;
      if (chosen) this.#selection.set(id, revision);
      else this.#selection.delete(id);
      this.#render();
    });
    this.addEventListener('proposal-approve', (event) => {
      let { id, revision } = /** @type {CustomEvent} */ (event).detail;
      this.#approve([
        {
          id,
          revision,
        },
      ]);
    });
    this.addEventListener('proposal-decide', (event) => {
      this.#decide(() => proposalsClient.decide(/** @type {CustomEvent} */ (event).detail));
    });
  }

  destroyCallback() {
    this.#requests.dispose();
  }

  /**
   * Shows the discussion card; its version moves with every item and comment, so an open view stays current.
   * @param {{ id: string, version?: number }} card
   */
  setCard(card) {
    if (this.#cardId === card.id && this.#cardVersion === card.version) return;
    this.#cardId = card.id;
    this.#cardVersion = card.version;
    this.#load();
  }

  #load() {
    return loadInto(this.ref.region, this.#requests, {
      project: 'global',
      tab: 'inspector',
      panel: 'improvement-proposals',
      operation: 'list',
    }, ({ signal }) => Promise.all([
      proposalsClient.list(signal),
      proposalsClient.comments(this.#cardId, signal),
    ]), {
      apply: ([{ items, trackerRows }, comments]) => {
        let changed = this.#items.filter((shown) => items.some((item) => item.id === shown.id && item.revision !== shown.revision));
        for (let { id } of changed) {
          if (this.#selection.has(id)) this.#notices.set(id, refusalText({ error: 'stale_revision' }));
        }
        this.#items = items;
        this.#selection = keptSelection(this.#selection, items);
        this.$.trackerNotices = trackerNotices(trackerRows);
        this.$.hasTrackerNotices = this.$.trackerNotices.length > 0;
        this.$.comments = commentRows(comments);
        this.$.noComments = !comments.length;
        this.#render();
      },
    });
  }

  #render() {
    let { current, rejected } = proposalLists(this.#items, {
      selection: this.#selection,
      notices: this.#notices,
    });
    this.$.current = current;
    this.$.rejected = rejected;
    this.$.noCurrent = !current.length;
    this.$.hasRejected = rejected.length > 0;
    this.$.rejectedHeader = tPortal('proposals.rejectedList', {
      count: rejected.length,
    });
    this.$.hasSelection = this.#selection.size > 0;
    this.$.approveSelectedText = tPortal('proposals.approveSelected', {
      count: this.#selection.size,
    });
  }

  /**
   * @param {{ id: string, revision: number }[]} items
   */
  #approve(items) {
    return this.#decide(async () => {
      let results = await proposalsClient.approve(items);
      let started = results.filter((result) => result.ok).length;
      if (started) {
        this.$.statusText = tPortal('proposals.started', {
          count: started,
        });
      }
      return results;
    });
  }

  /**
   * One owner decision at a time; the refused items keep their reason until the next decision.
   * @param {() => Promise<({ id: string, ok: boolean, error?: string, message?: string })[]>} send
   */
  async #decide(send) {
    if (this.$.busy) return;
    this.$.busy = true;
    this.$.statusText = '';
    this.#notices.clear();
    try {
      for (let result of await send()) {
        if (!result.ok) this.#notices.set(result.id, refusalText(result));
      }
    } catch (error) {
      this.#showFailure(error);
    }
    await this.#load();
    this.$.busy = false;
  }

  async #comment() {
    let body = this.ref.comment.value.trim();
    if (!body || this.$.busy) return;
    this.$.busy = true;
    this.$.statusText = '';
    try {
      await proposalsClient.comment(this.#cardId, body);
      this.ref.comment.value = '';
    } catch (error) {
      this.#showFailure(error);
    }
    await this.#load();
    this.$.busy = false;
  }

  #showFailure(error) {
    this.$.statusText = tPortal('proposals.failed', {
      message: error.message,
    });
  }
}

ImprovementProposals.template = html`
<sn-async-state ref="region" process-inner-html="false" failed-text="${tPortal('proposals.loadFailed')}" retry-text="${tPortal('text.retry')}">
  <section>
    <div class="tracker" role="status" ${{ itemize: 'trackerNotices', '@hidden': '!hasTrackerNotices' }}>
      <template><p class="body" ${{ textContent: 'text' }}></p></template>
    </div>
    <p class="hint" ${{ '@hidden': '!noCurrent' }}>${tPortal('proposals.empty')}</p>
    <div class="items" ${{ itemize: 'current', 'item-tag': 'pg-proposal-item' }}></div>
    <div class="approve-selected" ${{ '@hidden': '!hasSelection' }}>
      <sn-button variant="primary" size="sm" process-inner-html="false" ${{ '@disabled': 'busy', onclick: 'onApproveSelected' }}><span ${{ textContent: 'approveSelectedText' }}></span></sn-button>
    </div>
    <p class="status" role="status" ${{ textContent: 'statusText', '@hidden': '!statusText' }}></p>
    <details class="rejected" ${{ '@hidden': '!hasRejected' }}>
      <summary ${{ textContent: 'rejectedHeader' }}></summary>
      <div class="items" ${{ itemize: 'rejected', 'item-tag': 'pg-proposal-item' }}></div>
    </details>
  </section>
  <section>
    <sn-section-header heading="${tPortal('proposals.discussion')}"></sn-section-header>
    <p class="hint" ${{ '@hidden': '!noComments' }}>${tPortal('proposals.noComments')}</p>
    <ul class="comments" ${{ itemize: 'comments' }}>
      <template>
        <li>
          <p class="hint"><span ${{ textContent: 'author' }}></span> · <span ${{ textContent: 'time' }}></span></p>
          <p class="body" ${{ textContent: 'body' }}></p>
        </li>
      </template>
    </ul>
    <sn-field process-inner-html="false">
      <textarea ref="comment" rows="3" aria-label="${tPortal('proposals.commentLabel')}" placeholder="${tPortal('proposals.commentPlaceholder')}"></textarea>
    </sn-field>
    <sn-button size="sm" ${{ '@disabled': 'busy', onclick: 'onComment' }}>${tPortal('proposals.addComment')}</sn-button>
  </section>
</sn-async-state>
`;

ImprovementProposals.rootStyles = `
pg-improvement-proposals {
  display: block;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  font-size: var(--sn-text-xs);

  section {
    display: grid;
    gap: var(--sn-step-4);
    padding: var(--sn-step-5);
    border-block-end: 1px solid var(--sn-sys-outline);
  }

  .items,
  .comments {
    display: grid;
    gap: var(--sn-step-4);
    margin: 0;
    padding: 0;
    list-style: none;
  }

  p {
    margin: 0;
  }

  .hint {
    color: var(--sn-sys-on-surface-dim);
  }

  .tracker {
    display: grid;
    gap: var(--sn-step-3);
    color: var(--sn-sys-warning);
  }

  .body {
    white-space: pre-line;
    overflow-wrap: anywhere;
  }

  .approve-selected {
    position: sticky;
    inset-block-end: 0;
    padding-block: var(--sn-step-3);
    background: var(--sn-sys-surface-panel);
  }

  section > sn-button {
    justify-self: start;
  }

  .rejected {
    > summary {
      cursor: pointer;
    }

    &[open] > summary {
      margin-block-end: var(--sn-step-4);
    }
  }
}
`;

ImprovementProposals.reg('pg-improvement-proposals');
export default ImprovementProposals;
