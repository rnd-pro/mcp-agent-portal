import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/list';

export class FlowStoryItem extends Symbiote {
  init$ = {
    storyIndex: 0,
    label: '',
    description: '',
    countText: '',
    isActive: false,
  };

  onSelect() {
    this.dispatchEvent(new CustomEvent('flow-story-select', {
      bubbles: true,
      detail: { index: this.$.storyIndex },
    }));
  }
}

FlowStoryItem.template = html`
  <sn-list-item
    process-inner-html="false"
    class="flows-story"
    ${{ '@data-story-index': 'storyIndex', '@data-active': 'isActive', onclick: 'onSelect' }}
  >
    <span class="flows-story-title" ${{ textContent: 'label' }}></span>
    <span class="flows-story-desc" ${{ textContent: 'description' }}></span>
    <span class="flows-story-count" ${{ textContent: 'countText' }}></span>
  </sn-list-item>
`;
FlowStoryItem.reg('pg-flow-story-item');

export class FlowTagItem extends Symbiote {
  init$ = {
    label: '',
  };
}

FlowTagItem.template = html`
  <sn-badge process-inner-html="false" class="flows-tag" ${{ '@title': 'label' }}>
    <span ${{ textContent: 'label' }}></span>
  </sn-badge>
`;
FlowTagItem.reg('pg-flow-tag-item');
