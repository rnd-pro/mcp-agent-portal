import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/display';
import { tPortal } from '../../common/localization.js';
import { createLatest, loadInto } from '../../common/request-scope.js';
import { listArtifacts } from '../../services/artifacts.js';
import '../Artifacts/ArtifactList.js';

/** The results of a card and of the cards split from it. */
export class CardArtifacts extends Symbiote {
  #requests = createLatest();
  #cardId = '';
  #cardKey = '';

  /**
   * Shows a card's results; they are read again when the card changes.
   * @param {any} card
   */
  setCard(card) {
    let cardKey = `${card.id}|${card.updatedAt}`;
    if (cardKey === this.#cardKey) return;
    this.#cardKey = cardKey;
    this.#cardId = card.id;
    this.#load();
  }

  initCallback() {
    this.ref.region.addEventListener('async-state-retry', () => this.#load());
  }

  destroyCallback() {
    this.#requests.dispose();
  }

  #load() {
    return loadInto(this.ref.region, this.#requests, {
      project: 'global',
      tab: 'workspace',
      panel: 'card-artifacts',
      operation: `list:${this.#cardId}`,
    }, ({ signal }) => listArtifacts({
      cardId: this.#cardId,
    }, signal), {
      clear: () => this.ref.list.setArtifacts([]),
      isEmpty: (artifacts) => !artifacts.length,
      apply: (artifacts) => this.ref.list.setArtifacts(artifacts, this.#cardId),
    });
  }
}

CardArtifacts.template = html`
<sn-async-state
  ref="region"
  process-inner-html="false"
  empty-text="${tPortal('artifacts.empty')}"
  failed-text="${tPortal('artifacts.failed')}"
  retry-text="${tPortal('text.retry')}">
  <pg-artifact-list ref="list"></pg-artifact-list>
</sn-async-state>
`;

CardArtifacts.reg('pg-card-artifacts');
export default CardArtifacts;
