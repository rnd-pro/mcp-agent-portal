import { Symbiote, html } from '@symbiotejs/symbiote';
import { bindListItemSelect, syncListItem } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/list';
import { STATUS_COLORS, STATUS_ICONS } from './GitChangeItem.js';

const VIEWED_ICON = 'check_circle';

// One file of a review set: name, folder, line counts, a viewed mark in place of the status icon, and a note for a
// file changed since it was viewed, changed since the last round, mixed with an excluded commit or with comments.
export class ReviewFile extends Symbiote {
  init$ = {
    key: '',
    path: '',
    name: '',
    folder: '',
    status: 'modified',
    viewed: false,
    viewedLabel: '',
    note: '',
    touchedText: '',
    additionsText: '',
    deletionsText: '',
    attention: false,
    isActive: false,
  };

  renderCallback() {
    for (let key of [
      'name',
      'folder',
      'status',
      'viewed',
      'isActive',
    ]) {
      this.sub(key, () => this.#syncListItem(), false);
    }
    this.#syncListItem();
    bindListItemSelect(this, 'review-file-select', () => ({
      key: this.$.key,
    }));
  }

  #syncListItem() {
    this.toggleAttribute('viewed', this.$.viewed);
    syncListItem(this, {
      label: this.$.name,
      description: this.$.folder,
      icon: this.$.viewed ? VIEWED_ICON : STATUS_ICONS[this.$.status] || STATUS_ICONS.modified,
      active: this.$.isActive,
    }, {
      active: this.$.isActive,
      iconColor: this.$.viewed ? 'var(--sn-sys-on-surface-dim)' : STATUS_COLORS[this.$.status] || STATUS_COLORS.modified,
    });
    this.ref.listItem.title = [
      this.$.path,
      this.$.touchedText,
    ].filter(Boolean).join('\n');
  }
}

// No whitespace inside sn-list-item: a text node would fill its default slot and replace the label.
// Icon ligature, file name and folder are data: data-no-localize as in GitChangeItem.
ReviewFile.template = html`
<sn-list-item ref="listItem" process-inner-html="false" data-no-localize><span slot="suffix" class="stats"><span class="additions" ${{ textContent: 'additionsText' }}></span><span class="deletions" ${{ textContent: 'deletionsText' }}></span></span></sn-list-item>
<p class="note" ${{ textContent: 'note', '@hidden': '!note', '@data-attention': 'attention' }}></p>
`;

ReviewFile.rootStyles = `
pg-review-file {
  display: block;

  sn-list-item {
    --sn-list-item-radius: 0;
    --sn-list-item-padding: 4px 12px;
  }

  &[viewed] sn-list-item {
    opacity: 0.75;
  }

  .stats {
    display: inline-flex;
    gap: var(--sn-step-3);
    font-family: var(--sn-code-font-family, monospace);
    font-size: var(--sn-text-xs);
  }

  .additions {
    color: var(--sn-sys-success);
  }

  .deletions {
    color: var(--sn-sys-danger);
  }

  .note {
    margin: 0;
    padding: 0 var(--sn-step-6) var(--sn-step-2) calc(var(--sn-step-6) * 2);
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-xs);

    &[data-attention] {
      color: var(--sn-sys-warning);
    }

    &[hidden] {
      display: none;
    }
  }
}
`;

ReviewFile.reg('pg-review-file');
export default ReviewFile;
