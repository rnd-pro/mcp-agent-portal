import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/list';
import { tPortal } from '../../common/localization.js';

function setListItem(item, data) {
  if (!item || !data) return;
  if (typeof item.setItem === 'function') {
    item.setItem(data);
    return;
  }
  customElements.whenDefined('sn-list-item').then(() => item.setItem?.(data));
}

export class ActiveContextItem extends Symbiote {
  init$ = {
    file: '',
    label: '',
  };

  renderCallback() {
    this.sub('file', () => this._syncItem());
    this.sub('label', () => this._syncItem());
  }

  _syncItem() {
    let file = this.$.file;
    if (!file) return;
    setListItem(this.ref.item, {
      icon: 'insert_drive_file',
      label: this.$.label || file.split('/').pop(),
      description: file,
    });
  }
}

ActiveContextItem.template = html`
  <div class="ctx-file-row">
    <sn-list-item class="ctx-file-item" ref="item" ${{ '@title': 'file' }}></sn-list-item>
    <sn-button
      variant="icon"
      title="${tPortal('text.untrackFile')}"
      aria-label="${tPortal('text.untrackFile')}"
      ${{ '@data-untrack': 'file' }}
    >
      <span class="material-symbols-outlined" aria-hidden="true">close</span>
    </sn-button>
  </div>
`;
ActiveContextItem.reg('pg-active-context-item');
