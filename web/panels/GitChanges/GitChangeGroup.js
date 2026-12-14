import { Symbiote, html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import './GitChangeItem.js';
import 'symbiote-ui/ui/display';

// The changes of one project's repository: an optional heading (project and repository, on the Global tab), the
// branch summary, the group's own loading, empty, failed or partial state, and its staged and unstaged files.
export class GitChangeGroup extends Symbiote {
  init$ = {
    projectId: '',
    showHeading: false,
    title: '',
    repositoryLabel: '',
    summaryText: '',
    additionsText: '',
    deletionsText: '',
    busy: false,
    busyAttr: 'false',
    statusText: '',
    statusVariant: 'info',
    noticeText: '',
    stagedFiles: [],
    unstagedFiles: [],
    hasStaged: false,
    hasUnstaged: false,
  };
}

GitChangeGroup.template = html`
<section ${{ '@aria-busy': 'busyAttr', '@aria-label': 'title' }}>
  <header ${{ '@hidden': '!showHeading' }}>
    <span class="title" ${{ textContent: 'title' }}></span>
    <span class="repository" ${{ textContent: 'repositoryLabel', '@hidden': '!repositoryLabel' }}></span>
  </header>
  <p class="summary" ${{ '@hidden': '!summaryText' }}>
    <span ${{ textContent: 'summaryText' }}></span>
    <span class="additions" ${{ textContent: 'additionsText' }}></span>
    <span class="deletions" ${{ textContent: 'deletionsText' }}></span>
  </p>
  <p role="status" ${{ '@data-variant': 'statusVariant', '@hidden': '!statusText' }}>
    <sn-spinner ${{ '@hidden': '!busy' }}></sn-spinner>
    <span ${{ textContent: 'statusText' }}></span>
  </p>
  <p class="notice" ${{ textContent: 'noticeText', '@hidden': '!noticeText' }}></p>
  <div class="area" ${{ '@hidden': '!hasStaged' }}>
    <h4>${tPortal('text.changesStaged')}</h4>
    <div ${{ itemize: 'stagedFiles', 'item-tag': 'pg-git-change-item' }}></div>
  </div>
  <div class="area" ${{ '@hidden': '!hasUnstaged' }}>
    <h4>${tPortal('text.changesUnstaged')}</h4>
    <div ${{ itemize: 'unstagedFiles', 'item-tag': 'pg-git-change-item' }}></div>
  </div>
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

  h4 {
    margin: 0;
    padding: var(--sn-step-2) var(--sn-step-6);
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-xs);
    font-weight: 600;
    text-transform: uppercase;
  }

  .summary,
  p[role="status"],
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

  p[role="status"][data-variant="danger"] {
    color: var(--sn-sys-danger);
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
