import { Symbiote, html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import './ReviewFile.js';
import 'symbiote-ui/ui/control';

/**
 * @param {HTMLElement} host
 * @param {string} type
 * @param {object} detail
 */
function emit(host, type, detail) {
  host.dispatchEvent(new CustomEvent(type, {
    bubbles: true,
    composed: true,
    detail,
  }));
}

// One repository range of a review set: its title, kind and range, its commits with an include box each (an
// excluded commit asks for the reason), its visible files and the collapsed group of generated, dependency and build
// files (owner decision D13).
export class ReviewEntry extends Symbiote {
  init$ = {
    entryId: '',
    title: '',
    kindText: '',
    rangeText: '',
    noticeText: '',
    commits: [],
    hasCommits: false,
    files: [],
    hiddenFiles: [],
    hiddenText: '',
    hiddenOpen: false,
  };

  renderCallback() {
    this.addEventListener('sn-control-change', (event) => {
      let sha = /** @type {HTMLElement} */ (event.target).closest('[data-sha]')?.getAttribute('data-sha');
      if (!sha) return;
      event.stopPropagation();
      emit(this, 'review-commit-change', {
        entryId: this.$.entryId,
        sha,
        included: Boolean(/** @type {CustomEvent} */ (event).detail?.checked),
      });
    });
    this.addEventListener('change', (event) => {
      let input = /** @type {HTMLInputElement} */ (event.target);
      if (!input.matches?.('input.reason')) return;
      emit(this, 'review-commit-change', {
        entryId: this.$.entryId,
        sha: input.getAttribute('data-sha'),
        included: false,
        reason: input.value,
      });
    });
    this.ref.hidden.addEventListener('toggle', () => {
      emit(this, 'review-hidden-toggle', {
        entryId: this.$.entryId,
        open: this.ref.hidden.open,
      });
    });
  }
}

ReviewEntry.template = html`
<section ${{ '@aria-label': 'title' }}>
  <header>
    <span class="title" ${{ textContent: 'title' }}></span>
    <span class="kind" ${{ textContent: 'kindText' }}></span>
    <span class="range" ${{ textContent: 'rangeText' }}></span>
  </header>
  <p class="notice" ${{ textContent: 'noticeText', '@hidden': '!noticeText' }}></p>
  <details class="commits" open ${{ '@hidden': '!hasCommits' }}>
    <summary>${tPortal('review.commits')}</summary>
    <ul ${{ itemize: 'commits' }}>
      <template>
        <li ${{ '@data-sha': 'sha' }}>
          <sn-checkbox process-inner-html="false" ${{ '@checked': 'included' }}><code ${{ textContent: 'short' }}></code> <span ${{ textContent: 'subject' }}></span></sn-checkbox>
          <input class="reason" type="text" ${{ '@hidden': 'included', '@data-sha': 'sha', '@placeholder': 'reasonLabel', '@aria-label': 'reasonLabel', value: 'reason' }}>
        </li>
      </template>
    </ul>
  </details>
  <div class="files" ${{ itemize: 'files', 'item-tag': 'pg-review-file' }}></div>
  <details class="hidden-files" ref="hidden" ${{ '@hidden': '!hiddenText', '@open': 'hiddenOpen' }}>
    <summary ${{ textContent: 'hiddenText' }}></summary>
    <div ${{ itemize: 'hiddenFiles', 'item-tag': 'pg-review-file' }}></div>
  </details>
</section>
`;

ReviewEntry.rootStyles = `
pg-review-entry {
  display: block;

  section {
    display: grid;
    gap: var(--sn-step-2);
  }

  header {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--sn-step-3);
    padding: var(--sn-step-2) var(--sn-step-6) 0;

    .title {
      color: var(--sn-sys-on-surface);
      font-size: var(--sn-text-sm);
      font-weight: 600;
    }

    .kind,
    .range {
      color: var(--sn-sys-on-surface-dim);
      font-size: var(--sn-text-xs);
    }

    .range {
      font-family: var(--sn-code-font-family, monospace);
    }
  }

  .notice {
    margin: 0;
    padding: 0 var(--sn-step-6);
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-xs);
  }

  details {
    summary {
      padding: var(--sn-step-2) var(--sn-step-6);
      color: var(--sn-sys-on-surface-dim);
      font-size: var(--sn-text-xs);
      font-weight: 600;
      cursor: pointer;
    }
  }

  .commits ul {
    display: grid;
    gap: var(--sn-step-2);
    margin: 0;
    padding: 0 var(--sn-step-6);
    list-style: none;

    li {
      display: grid;
      gap: var(--sn-step-2);
      font-size: var(--sn-text-xs);
    }

    code {
      font-family: var(--sn-code-font-family, monospace);
    }

    input.reason {
      margin-left: var(--sn-step-8);
      padding: var(--sn-step-2) var(--sn-step-3);
      border: 1px solid var(--sn-sys-outline);
      border-radius: var(--sn-radius-sm);
      background: var(--sn-sys-surface);
      color: var(--sn-sys-on-surface);
      font: inherit;
    }
  }

  [hidden] {
    display: none;
  }
}
`;

ReviewEntry.reg('pg-review-entry');
export default ReviewEntry;
