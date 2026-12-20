import { Symbiote, html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import 'symbiote-ui/ui/control';

/**
 * @param {HTMLElement} host
 * @param {string} type
 * @param {object} detail
 */
function emit(host, type, detail = {}) {
  host.dispatchEvent(new CustomEvent(type, {
    bubbles: true,
    composed: true,
    detail,
  }));
}

/**
 * @param {Event} event
 * @returns {string}
 */
function commentIdOf(event) {
  return /** @type {HTMLElement} */ (event.currentTarget).getAttribute('data-comment-id') || '';
}

// The comments of the shown file and the composer of a new one. The composer opens on a comment request of the diff
// (a gutter marker, a line button or the engine's comment key); Ctrl or Cmd+Enter adds the comment and Escape
// cancels, both returning focus to where the request came from.
export class ReviewComments extends Symbiote {
  init$ = {
    comments: [],
    hasComments: false,
    composing: false,
    composerLabel: '',
    composerStatus: '',
    onAdd: () => this.#submit(),
    onCancel: () => this.closeComposer(),
    onResolve: (event) => emit(this, 'review-comment-resolve', {
      id: commentIdOf(event),
    }),
    onRemove: (event) => emit(this, 'review-comment-remove', {
      id: commentIdOf(event),
    }),
  };

  /** @type {object|null} */
  #anchor = null;
  /** @type {HTMLElement|null} */
  #returnFocus = null;

  renderCallback() {
    this.ref.body.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        this.#submit();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.closeComposer();
      }
    });
  }

  /**
   * @param {Array<object>} rows from commentRows
   */
  setComments(rows) {
    this.$.comments = rows;
    this.$.hasComments = rows.length > 0;
  }

  /**
   * @param {object} anchor entry, path, side, startLine, endLine and hunkHeader of the request
   * @param {string} anchorText
   */
  openComposer(anchor, anchorText) {
    this.#anchor = anchor;
    this.#returnFocus = /** @type {HTMLElement|null} */ (document.activeElement);
    this.$.composerLabel = tPortal('review.comment.new', {
      anchor: anchorText,
    });
    this.$.composerStatus = '';
    this.$.composing = true;
    this.ref.body.value = '';
    this.ref.body.focus();
  }

  closeComposer() {
    let returnFocus = this.#returnFocus;
    this.#anchor = null;
    this.#returnFocus = null;
    this.$.composing = false;
    if (returnFocus?.isConnected) returnFocus.focus();
  }

  /**
   * @param {string} text
   */
  showComposerStatus(text) {
    this.$.composerStatus = text;
  }

  #submit() {
    let body = this.ref.body.value.trim();
    if (!this.#anchor || !body) return;
    emit(this, 'review-comment-submit', {
      anchor: this.#anchor,
      body,
    });
  }
}

ReviewComments.template = html`
<section class="composer" ${{ '@hidden': '!composing', '@aria-label': 'composerLabel' }}>
  <label>
    <span ${{ textContent: 'composerLabel' }}></span>
    <textarea ref="body" rows="4" placeholder="${tPortal('review.comment.placeholder')}"></textarea>
  </label>
  <div class="actions">
    <sn-button variant="primary" ${{ onclick: 'onAdd' }}>${tPortal('review.comment.add')}</sn-button>
    <sn-button ${{ onclick: 'onCancel' }}>${tPortal('review.comment.cancel')}</sn-button>
  </div>
  <p class="status" role="status" ${{ textContent: 'composerStatus', '@hidden': '!composerStatus' }}></p>
</section>
<h4>${tPortal('review.comments')}</h4>
<p class="empty" ${{ '@hidden': 'hasComments' }}>${tPortal('review.commentsNone')}</p>
<ul ${{ itemize: 'comments' }}>
  <template>
    <li ${{ '@data-state': 'state' }}>
      <div class="meta">
        <span class="state" ${{ textContent: 'stateText' }}></span>
        <span ${{ textContent: 'anchorText' }}></span>
        <span ${{ textContent: 'roundText' }}></span>
      </div>
      <p class="body" ${{ textContent: 'body' }}></p>
      <p class="note" ${{ textContent: 'note', '@hidden': '!note' }}></p>
      <pre class="excerpt" ${{ textContent: 'excerpt', '@hidden': '!hasExcerpt' }}></pre>
      <div class="actions">
        <sn-button ${{ '@hidden': '!canResolve', '@data-comment-id': 'id', onclick: '^onResolve' }}>${tPortal('review.comment.resolve')}</sn-button>
        <sn-button ${{ '@hidden': '!canRemove', '@data-comment-id': 'id', onclick: '^onRemove' }}>${tPortal('review.comment.remove')}</sn-button>
      </div>
    </li>
  </template>
</ul>
`;

ReviewComments.rootStyles = `
pg-review-comments {
  display: grid;
  gap: var(--sn-step-3);

  .composer {
    display: grid;
    gap: var(--sn-step-2);
    padding: var(--sn-step-3);
    border: 1px solid var(--sn-sys-outline-focus);
    border-radius: var(--sn-radius-md);

    label {
      display: grid;
      gap: var(--sn-step-2);
      font-size: var(--sn-text-xs);
      font-weight: 600;
    }

    textarea {
      min-block-size: 5em;
      padding: var(--sn-step-2) var(--sn-step-3);
      border: 1px solid var(--sn-sys-outline);
      border-radius: var(--sn-radius-sm);
      background: var(--sn-sys-surface);
      color: var(--sn-sys-on-surface);
      font: inherit;
      font-weight: normal;
      resize: vertical;
    }
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sn-step-2);
  }

  h4 {
    margin: 0;
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-xs);
    font-weight: 600;
    text-transform: uppercase;
  }

  .empty,
  .status {
    margin: 0;
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-xs);
  }

  ul {
    display: grid;
    gap: var(--sn-step-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }

  li {
    display: grid;
    gap: var(--sn-step-2);
    padding: var(--sn-step-3);
    border: 1px solid var(--sn-sys-outline-subtle);
    border-radius: var(--sn-radius-md);

    &[data-state="resolved"] {
      opacity: 0.7;
    }

    &[data-state="outdated"],
    &[data-state="orphaned"] {
      border-color: var(--sn-sys-warning);
    }
  }

  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sn-step-3);
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-xs);

    .state {
      font-weight: 600;
    }
  }

  .body,
  .note {
    margin: 0;
    white-space: pre-wrap;
  }

  .note {
    color: var(--sn-sys-warning);
    font-size: var(--sn-text-xs);
  }

  .excerpt {
    margin: 0;
    padding: var(--sn-step-2);
    overflow-x: auto;
    background: var(--sn-sys-surface-sunken);
    font-family: var(--sn-code-font-family, monospace);
    font-size: var(--sn-text-xs);
  }

  [hidden] {
    display: none;
  }
}
`;

ReviewComments.reg('pg-review-comments');
export default ReviewComments;
