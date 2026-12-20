import { Symbiote, html } from '@symbiotejs/symbiote';
import { bindListItemSelect, syncListItem } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/list';

export const STATUS_ICONS = {
  added: 'add',
  copied: 'content_copy',
  deleted: 'remove',
  modified: 'edit',
  renamed: 'drive_file_rename_outline',
  typechange: 'swap_horiz',
  unmerged: 'warning',
  untracked: 'add',
};

export const STATUS_COLORS = {
  added: 'var(--sn-sys-success)',
  copied: 'var(--sn-sys-info)',
  deleted: 'var(--sn-sys-danger)',
  modified: 'var(--sn-sys-warning)',
  renamed: 'var(--sn-sys-info)',
  typechange: 'var(--sn-sys-warning)',
  unmerged: 'var(--sn-sys-danger)',
  untracked: 'var(--sn-sys-success)',
};

export class GitChangeItem extends Symbiote {
  init$ = {
    key: '',
    name: '',
    folder: '',
    status: 'modified',
    statusLabel: '',
    additionsText: '',
    deletionsText: '',
    isActive: false,
  };

  renderCallback() {
    for (let key of [
      'name',
      'folder',
      'status',
      'statusLabel',
      'isActive',
    ]) {
      this.sub(key, () => this.#syncListItem(), false);
    }
    this.#syncListItem();
    bindListItemSelect(this, 'git-change-select', () => ({
      key: this.$.key,
    }));
  }

  #syncListItem() {
    syncListItem(this, {
      label: this.$.name,
      description: this.$.folder,
      icon: STATUS_ICONS[this.$.status] || STATUS_ICONS.modified,
      active: this.$.isActive,
    }, {
      active: this.$.isActive,
      iconColor: STATUS_COLORS[this.$.status] || STATUS_COLORS.modified,
    });
    this.ref.listItem.title = this.$.statusLabel;
  }
}

// No whitespace inside sn-list-item: a text node would fill its default slot and replace the label.
// The row shows a status icon ligature, a file name and a folder, none of them copy: data-no-localize keeps the page
// localizer from turning the "edit" ligature into the translation of the catalog text "edit".
GitChangeItem.template = html`
<sn-list-item ref="listItem" process-inner-html="false" data-no-localize><span slot="suffix" class="stats"><span class="additions" ${{ textContent: 'additionsText' }}></span><span class="deletions" ${{ textContent: 'deletionsText' }}></span></span></sn-list-item>
`;

GitChangeItem.rootStyles = `
pg-git-change-item {
  display: block;

  sn-list-item {
    --sn-list-item-radius: 0;
    --sn-list-item-padding: 4px 12px;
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
}
`;

GitChangeItem.reg('pg-git-change-item');
export default GitChangeItem;
