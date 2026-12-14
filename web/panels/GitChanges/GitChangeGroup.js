import { Symbiote, html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import './GitChangeItem.js';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/layout';

// The changes of one project's repository: an optional heading (project and repository, on the Global tab), the
// branch summary, why it lists nothing, and its staged and unstaged files inside the group's own load region.
export class GitChangeGroup extends Symbiote {
  init$ = {
    projectId: '',
    showHeading: false,
    title: '',
    repositoryLabel: '',
    summaryText: '',
    additionsText: '',
    deletionsText: '',
    regionState: 'idle',
    failedText: '',
    errorText: '',
    regionStatusText: '',
    statusText: '',
    noticeText: '',
    stagedFiles: [],
    unstagedFiles: [],
    hasStaged: false,
    hasUnstaged: false,
  };
}

GitChangeGroup.template = html`
<section ${{ '@aria-label': 'title' }}>
  <header ${{ '@hidden': '!showHeading' }}>
    <span class="title" ${{ textContent: 'title' }}></span>
    <span class="repository" ${{ textContent: 'repositoryLabel', '@hidden': '!repositoryLabel' }}></span>
  </header>
  <p class="summary" ${{ '@hidden': '!summaryText' }}>
    <span ${{ textContent: 'summaryText' }}></span>
    <span class="additions" ${{ textContent: 'additionsText' }}></span>
    <span class="deletions" ${{ textContent: 'deletionsText' }}></span>
  </p>
  <p class="status" ${{ textContent: 'statusText', '@hidden': '!statusText' }}></p>
  <p class="notice" ${{ textContent: 'noticeText', '@hidden': '!noticeText' }}></p>
  <sn-async-state
    process-inner-html="false"
    retry-text="${tPortal('text.retry')}"
    ${{ '@state': 'regionState', '@failed-text': 'failedText', '@error-text': 'errorText', '@status-text': 'regionStatusText' }}>
    <div class="area" ${{ '@hidden': '!hasStaged' }}>
      <sn-section-header heading="${tPortal('text.changesArea.staged')}"></sn-section-header>
      <div ${{ itemize: 'stagedFiles', 'item-tag': 'pg-git-change-item' }}></div>
    </div>
    <div class="area" ${{ '@hidden': '!hasUnstaged' }}>
      <sn-section-header heading="${tPortal('text.changesArea.unstaged')}"></sn-section-header>
      <div ${{ itemize: 'unstagedFiles', 'item-tag': 'pg-git-change-item' }}></div>
    </div>
  </sn-async-state>
</section>
`;

GitChangeGroup.rootStyles = `
pg-git-change-group {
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

    .repository {
      color: var(--sn-sys-on-surface-dim);
      font-family: var(--sn-code-font-family, monospace);
      font-size: var(--sn-text-xs);
    }
  }

  sn-section-header {
    padding: var(--sn-step-2) var(--sn-step-6);
  }

  .summary,
  .status,
  .notice {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sn-step-3);
    margin: 0;
    padding: 0 var(--sn-step-6);
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-xs);
  }

  .additions {
    color: var(--sn-sys-success);
  }

  .deletions {
    color: var(--sn-sys-danger);
  }

  [hidden] {
    display: none;
  }
}
`;

GitChangeGroup.reg('pg-git-change-group');
export default GitChangeGroup;
