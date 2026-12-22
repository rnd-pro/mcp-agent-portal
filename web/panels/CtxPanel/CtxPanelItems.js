import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/list';

function setListItem(item, data) {
  if (!item || !data) return;
  if (typeof item.setItem === 'function') {
    item.setItem(data);
    return;
  }
  customElements.whenDefined('sn-list-item').then(() => item.setItem?.(data));
}

export class CtxOutlineItem extends Symbiote {
  init$ = {
    exportName: '',
    label: '',
  };

  renderCallback() {
    this.sub('exportName', () => this._syncItem());
    this.sub('label', () => this._syncItem());
  }

  _syncItem() {
    let exportName = this.$.exportName;
    if (!exportName) return;
    setListItem(this.ref.item, {
      icon: 'function',
      label: this.$.label || exportName,
      description: exportName,
      item: { exportName },
    });
  }
}

CtxOutlineItem.template = html`
  <sn-list-item class="pg-outline-item" ref="item" ${{ '@title': 'exportName' }}></sn-list-item>
`;
CtxOutlineItem.reg('pg-ctx-outline-item');

export class CtxLineItem extends Symbiote {
  init$ = {
    isSig: false,
    isTest: false,
    isDesc: false,
    text: '',
    icon: '',
    testClass: 'pg-ctx-test',
  };
}

CtxLineItem.template = html`
  <div class="pg-ctx-sig" ${{ '@hidden': '!isSig', textContent: 'text' }}></div>
  <div ${{ '@hidden': '!isTest', className: 'testClass' }}>
    <span class="material-symbols-outlined pg-ctx-test-icon" ${{ textContent: 'icon' }}></span>
    <span ${{ textContent: 'text' }}></span>
  </div>
  <div class="pg-ctx-desc" ${{ '@hidden': '!isDesc', textContent: 'text' }}></div>
`;
CtxLineItem.reg('pg-ctx-line');
