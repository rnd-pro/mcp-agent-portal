import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import { tPortal } from '../../common/localization.js';

// One improvement proposal: the revision the owner reads, its sources, its task, and the decisions it can take.
// The decisions and the choice for a common approval go to the list as events with that revision.
export class ProposalItem extends Symbiote {
  init$ = {
    proposalId: '',
    revision: 0,
    state: '',
    finding: '',
    stateText: '',
    stateVariant: 'neutral',
    metaText: '',
    proposedChange: '',
    expectedBenefit: '',
    criteria: [],
    hasCriteria: false,
    sourcesHeader: '',
    sources: [],
    taskCardId: '',
    failureText: '',
    recurrenceText: '',
    missingText: '',
    noticeText: '',
    selected: false,
    approvable: false,
    canDefer: false,
    canReject: false,
    canReopen: false,
    onApprove: () => this.#emit('proposal-approve'),
    onDecide: (event) => this.#emit('proposal-decide', {
      decision: event.currentTarget.getAttribute('data-decision'),
    }),
    onOpenTask: () => this.dispatchEvent(new CustomEvent('wci-execution-link', {
      bubbles: true,
      detail: {
        type: 'card',
        id: this.$.taskCardId,
      },
    })),
  };

  renderCallback() {
    this.ref.choice.addEventListener('sn-control-change', (event) => {
      event.stopPropagation();
      this.#emit('proposal-choose', {
        chosen: Boolean(/** @type {CustomEvent} */ (event).detail?.checked),
      });
    });
  }

  /**
   * @param {string} type
   * @param {object} [detail]
   */
  #emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, {
      bubbles: true,
      detail: {
        id: this.$.proposalId,
        revision: this.$.revision,
        ...detail,
      },
    }));
  }
}

ProposalItem.template = html`
<article ${{ '@data-state': 'state', '@aria-label': 'finding' }}>
  <header>
    <sn-checkbox ref="choice" process-inner-html="false" ${{ '@hidden': '!approvable', '@checked': 'selected', '@disabled': '^busy' }}><span class="finding" ${{ textContent: 'finding' }}></span></sn-checkbox>
    <span class="finding" ${{ textContent: 'finding', '@hidden': 'approvable' }}></span>
    <sn-badge role="none" process-inner-html="false" ${{ '@variant': 'stateVariant' }}><span ${{ textContent: 'stateText' }}></span></sn-badge>
  </header>
  <p class="meta" ${{ textContent: 'metaText' }}></p>
  <p class="notice" ${{ textContent: 'noticeText', '@hidden': '!noticeText' }}></p>
  <p class="notice" ${{ textContent: 'failureText', '@hidden': '!failureText' }}></p>
  <p class="notice" ${{ textContent: 'recurrenceText', '@hidden': '!recurrenceText' }}></p>
  <dl>
    <dt>${tPortal('proposals.change')}</dt>
    <dd ${{ textContent: 'proposedChange' }}></dd>
    <dt ${{ '@hidden': '!expectedBenefit' }}>${tPortal('proposals.benefit')}</dt>
    <dd ${{ textContent: 'expectedBenefit', '@hidden': '!expectedBenefit' }}></dd>
    <dt ${{ '@hidden': '!hasCriteria' }}>${tPortal('proposals.criteria')}</dt>
    <dd ${{ '@hidden': '!hasCriteria' }}>
      <ul ${{ itemize: 'criteria' }}>
        <template><li ${{ textContent: 'text' }}></li></template>
      </ul>
    </dd>
  </dl>
  <details>
    <summary ${{ textContent: 'sourcesHeader' }}></summary>
    <ul ${{ itemize: 'sources' }}>
      <template>
        <li>
          <span ${{ textContent: 'type' }}></span>
          <code ${{ textContent: 'ref', '@hidden': '!ref' }}></code>
          <a target="_blank" rel="noopener noreferrer" ${{ '@href': 'href', textContent: 'href', '@hidden': '!href' }}></a>
          <span ${{ textContent: 'note', '@hidden': '!note' }}></span>
        </li>
      </template>
    </ul>
  </details>
  <p class="meta" ${{ textContent: 'missingText', '@hidden': '!missingText' }}></p>
  <footer>
    <sn-button variant="primary" size="sm" ${{ '@hidden': '!approvable', '@disabled': '^busy', onclick: 'onApprove' }}>${tPortal('proposals.approve')}</sn-button>
    <sn-button size="sm" data-decision="reopen" ${{ '@hidden': '!canReopen', '@disabled': '^busy', onclick: 'onDecide' }}>${tPortal('proposals.reopen')}</sn-button>
    <sn-button size="sm" data-decision="defer" ${{ '@hidden': '!canDefer', '@disabled': '^busy', onclick: 'onDecide' }}>${tPortal('proposals.defer')}</sn-button>
    <sn-button size="sm" data-decision="reject" ${{ '@hidden': '!canReject', '@disabled': '^busy', onclick: 'onDecide' }}>${tPortal('proposals.reject')}</sn-button>
    <sn-button size="sm" ${{ '@hidden': '!taskCardId', onclick: 'onOpenTask' }}>${tPortal('proposals.openTask')}</sn-button>
  </footer>
</article>
`;

ProposalItem.rootStyles = `
pg-proposal-item {
  display: block;

  article {
    display: grid;
    gap: var(--sn-step-3);
    padding: var(--sn-step-5);
    border: 1px solid var(--sn-sys-outline);
    border-radius: var(--sn-radius-md);
  }

  header {
    display: flex;
    align-items: start;
    justify-content: space-between;
    gap: var(--sn-step-3);
  }

  .finding {
    min-width: 0;
    color: var(--sn-sys-on-surface);
    font-size: var(--sn-text-sm);
    overflow-wrap: anywhere;
  }

  sn-checkbox {
    --sn-selection-border: var(--sn-sys-on-surface-dim);
  }

  sn-badge {
    flex: none;
  }

  p,
  dl,
  dd,
  ul {
    margin: 0;
    padding: 0;
  }

  .meta,
  summary,
  dt {
    color: var(--sn-sys-on-surface-dim);
  }

  .notice {
    color: var(--sn-sys-warning);
    overflow-wrap: anywhere;
  }

  dl {
    display: grid;
    gap: var(--sn-step-1);
  }

  dd {
    margin-block-end: var(--sn-step-2);
    overflow-wrap: anywhere;

    &:not(:has(ul)) {
      white-space: pre-line;
    }
  }

  ul {
    display: grid;
    gap: var(--sn-step-1);
    padding-inline-start: var(--sn-step-6);
  }

  summary {
    cursor: pointer;
  }

  li {
    overflow-wrap: anywhere;
  }

  footer {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sn-step-3);
  }
}
`;

ProposalItem.reg('pg-proposal-item');
export default ProposalItem;
