import { Symbiote, html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

export class WorkflowStep extends Symbiote {
  init$ = {
    id: '',
    name: '',
    description: '',
    toolsText: '',
    isExpanded: false,
    contentLoaded: false,
    hasCodeContent: false,
    contentVariant: '',
    contentMessage: tPortal('text.loadingContent'),
  };

  renderCallback() {
    this.sub('isExpanded', (val) => {
      this.toggleAttribute('expanded', Boolean(val));
      this.ref.header.setAttribute('aria-expanded', String(Boolean(val)));
    });
  }
}

// The step header is a disclosure button: keyboard reachable, announced with its expanded state.
WorkflowStep.template = html`
<div class="step-card">
  <sn-button process-inner-html="false" class="step-header" ref="header" ${{ onclick: '^onStepToggle' }}>
    <span class="step-title">
      <span class="material-symbols-outlined" aria-hidden="true">psychology</span>
      <span ${{ textContent: 'name', title: 'name' }}></span>
    </span>
    <span class="node-id" ${{ textContent: 'id' }}></span>
  </sn-button>
  <div class="step-content">
    <div class="step-description" ${{ textContent: 'description' }}></div>
    <div class="step-tools" ${{ textContent: 'toolsText', hidden: '!toolsText' }}></div>
    <div class="step-markdown-container" ref="markdownContainer">
      <sn-empty-state process-inner-html="false" ${{ '@hidden': 'hasCodeContent', '@variant': 'contentVariant' }}>
        <span ${{ textContent: 'contentMessage' }}></span>
      </sn-empty-state>
      <code-block ref="codeBlock" mode-markdown ${{ '@hidden': '!hasCodeContent' }}></code-block>
    </div>
  </div>
</div>
`;

WorkflowStep.rootStyles = `
we-workflow-step {
  display: block;
  color: var(--sn-sys-on-surface);
  font-family: var(--sn-font);

  .step-card {
    margin-bottom: var(--sn-step-6);
    overflow: hidden;
    border: 1px solid var(--sn-sys-outline);
    border-radius: var(--sn-radius-md, 6px);
    background: var(--sn-sys-surface-raised);
  }

  .step-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sn-step-6);
    box-sizing: border-box;
    width: 100%;
    padding: var(--sn-step-6) var(--sn-step-8);
    border: 0;
    background: var(--sn-accent-bg-subtle);
    color: inherit;
    font: inherit;
    font-weight: var(--sn-header-section-title-weight);
    text-align: start;
    cursor: pointer;

    &:hover {
      background: color-mix(in oklch, var(--sn-sys-accent) var(--sn-sys-state-hover-mix), var(--sn-accent-bg-subtle));
    }

    &:focus-visible {
      outline: var(--sn-sys-focus-ring-width, 2px) solid var(--sn-sys-focus-ring, var(--sn-sys-accent));
      outline-offset: -2px;
    }
  }

  .step-title {
    display: flex;
    align-items: center;
    gap: var(--sn-step-4);
    min-width: 0;

    & > span:last-child {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .material-symbols-outlined {
      color: var(--sn-cat-server);
      font-size: var(--sn-header-section-icon-size);
    }
  }

  .step-content {
    display: none;
    padding: var(--sn-step-8);
    border-top: 1px solid var(--sn-sys-outline);
  }

  &[expanded] {
    .step-content {
      display: block;
    }

    .step-header {
      background: color-mix(in oklch, var(--sn-sys-accent) var(--sn-sys-state-selected-mix), var(--sn-accent-bg-subtle));
    }
  }

  .step-description {
    margin-bottom: var(--sn-step-6);
    color: var(--sn-sys-on-surface-dim);
  }

  .step-tools {
    margin-bottom: var(--sn-step-6);
    color: var(--sn-sys-on-surface-dim);
    font-family: var(--sn-font-mono);
    font-size: var(--sn-text-xs);
  }

  .step-markdown-container sn-empty-state[hidden],
  .step-markdown-container code-block[hidden] {
    display: none;
  }

  .node-id {
    flex-shrink: 0;
    padding: var(--sn-step-1) var(--sn-step-3);
    border-radius: var(--sn-radius-sm, 4px);
    background: var(--sn-accent-bg-subtle);
    color: var(--sn-sys-on-surface-dim);
    font-family: var(--sn-font-mono);
    font-size: var(--sn-text-xs);
  }
}
`;

WorkflowStep.reg('we-workflow-step');
export default WorkflowStep;
