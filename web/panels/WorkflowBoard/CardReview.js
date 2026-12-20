import { Symbiote, html } from '@symbiotejs/symbiote';
import { buildHash } from 'symbiote-ui/layout';
import 'symbiote-ui/ui/control';
import { tPortal } from '../../common/localization.js';
import { reviewClient } from '../../services/review-sets.js';
import { latestPublication, publicationText } from '../GitChanges/review-view-model.js';

/**
 * The rounds of a card's review as the inspector lists them: decision, publication and Retry for a round that is
 * not published.
 * @param {{ id: string, rounds: Array<object> }} set
 */
function roundRows(set) {
  return set.rounds.map((round) => {
    let publication = round.status === 'submitted' ? latestPublication([round]) : null;
    return {
      setId: set.id,
      number: round.number,
      state: publication?.state || 'open',
      text: round.status === 'submitted'
        ? tPortal('review.card.round', {
          number: round.number,
          decision: tPortal(`review.decision.${round.decision}`),
        })
        : tPortal('review.card.roundOpen', {
          number: round.number,
        }),
      publicationText: publicationText(publication, tPortal),
      link: publication?.link || '',
      canRetry: Boolean(publication && publication.state !== 'published'),
    };
  });
}

// The card's review in its inspector: the link that opens the task's review set in the Changes view, and every
// round with its publication state, the record link once published, and Retry while it is not.
export class CardReview extends Symbiote {
  init$ = {
    openHref: '',
    rounds: [],
    statusText: '',
    onRetry: (event) => this.#retry(/** @type {HTMLElement} */ (event.currentTarget)),
  };

  #cardId = '';
  #cardKey = '';
  #loadId = 0;

  /**
   * Shows a card's review; the rounds are read again when the card changes (a submit replies on the card).
   * @param {any} card
   * @returns {boolean} whether the card has a commit range to review
   */
  setCard(card) {
    let publication = card?.metadata?.publication;
    let available = Boolean(card?.id && publication?.baseRef && publication?.commit);
    let cardKey = [
      card?.id,
      publication?.commit,
      card?.updatedAt,
    ].join('|');
    if (cardKey === this.#cardKey) return available;
    this.#cardKey = cardKey;
    this.#cardId = card?.id || '';
    this.$.openHref = this.#cardId ? `#${buildHash('changes', '', {
      ...(card.projectId ? {
        project: card.projectId,
      } : {}),
      card: this.#cardId,
    })}` : '';
    this.$.statusText = '';
    this.$.rounds = [];
    if (available) this.#load();
    return available;
  }

  async #load() {
    let loadId = ++this.#loadId;
    try {
      let sets = await reviewClient.listForCard(this.#cardId);
      if (loadId !== this.#loadId) return;
      let set = sets.at(-1);
      this.$.rounds = set ? roundRows(set).filter((row) => row.state !== 'open' || set.rounds.length === 1) : [];
    } catch (error) {
      if (loadId !== this.#loadId) return;
      this.$.statusText = tPortal('review.actionFailed', {
        message: error.message,
      });
    }
  }

  /**
   * @param {HTMLElement} button
   */
  async #retry(button) {
    try {
      await reviewClient.retry(button.getAttribute('data-set'), Number(button.getAttribute('data-round')));
    } catch (error) {
      this.$.statusText = tPortal('review.actionFailed', {
        message: error.message,
      });
      return;
    }
    await this.#load();
  }
}

CardReview.template = html`
<p class="open">
  <a ${{ '@href': 'openHref' }}>${tPortal('review.card.open')}</a>
</p>
<ul ${{ itemize: 'rounds' }}>
  <template>
    <li ${{ '@data-state': 'state' }}>
      <span ${{ textContent: 'text' }}></span>
      <span class="publication" ${{ textContent: 'publicationText' }}></span>
      <a target="_blank" rel="noopener" ${{ '@href': 'link', '@hidden': '!link' }}>${tPortal('review.publication.open')}</a>
      <sn-button ${{ '@hidden': '!canRetry', '@data-set': 'setId', '@data-round': 'number', onclick: '^onRetry' }}>${tPortal('review.publication.retry')}</sn-button>
    </li>
  </template>
</ul>
<p class="status" role="status" ${{ textContent: 'statusText', '@hidden': '!statusText' }}></p>
`;

CardReview.rootStyles = `
pg-card-review {
  display: grid;
  gap: var(--sn-step-2);
  font-size: var(--sn-text-xs);

  p,
  ul {
    margin: 0;
    padding: 0;
  }

  ul {
    display: grid;
    gap: var(--sn-step-2);
    list-style: none;
  }

  li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sn-step-3);

    &[data-state="not_published"] .publication {
      color: var(--sn-sys-warning);
    }
  }

  .status {
    color: var(--sn-sys-warning);
  }

  [hidden] {
    display: none;
  }
}
`;

CardReview.reg('pg-card-review');
export default CardReview;
