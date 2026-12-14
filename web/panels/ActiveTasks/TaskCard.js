import { Symbiote, html } from '@symbiotejs/symbiote';
import { sharedUiStyles as cssShared } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/surface';

export class TaskCard extends Symbiote {
  init$ = {
    id: '',
    shortId: '',
    status: '',
    badgeVariant: 'info',
    slug: '',
    description: '',
    fullDescription: '',
    duration: '0s',
    chatName: '',
    cardTitle: '',
    projectName: '',
    hideCard: true,
    hideProject: true,
    pidLabel: '',
    trackedLabel: '',
    eventsLabel: '',
    cancelText: '',
    finishText: '',
    pid: '',
    events: '',
    trackedChildren: '',
    hidePid: true,
    hideEvents: true,
    hideTracked: true,
    hideCancel: true,
    hideFinish: false,
    busy: false,
  };
}

TaskCard.template = html`
<sn-card process-inner-html="false">
  <div class="task-card-head">
    <div class="task-card-id" ${{ textContent: 'shortId', title: 'id' }}></div>
    <sn-badge ${{ textContent: 'status', '@variant': 'badgeVariant' }}></sn-badge>
  </div>
  <div>
    <div class="task-card-context">
      <span ${{ hidden: 'hideProject', title: 'projectName' }}><span class="material-symbols-outlined task-card-icon">folder</span> <span ${{ textContent: 'projectName' }}></span></span>
      <span ${{ hidden: 'hideCard', title: 'cardTitle' }}><span class="material-symbols-outlined task-card-icon">view_kanban</span> <span ${{ textContent: 'cardTitle' }}></span></span>
    </div>
    <div class="task-card-description" ${{ textContent: 'description', title: 'fullDescription' }}></div>
    <div class="task-card-meta">
      <span><span class="material-symbols-outlined task-card-icon">timer</span> <span ${{ textContent: 'duration' }}></span></span>
      <span ${{ hidden: 'hidePid' }}><span class="material-symbols-outlined task-card-icon">settings</span> <span ${{ textContent: 'pidLabel' }}></span> <span ${{ textContent: 'pid' }}></span></span>
      <span ${{ hidden: 'hideTracked' }}><span class="material-symbols-outlined task-card-icon">account_tree</span> <span ${{ textContent: 'trackedChildren' }}></span> <span ${{ textContent: 'trackedLabel' }}></span></span>
      <span ${{ hidden: 'hideEvents' }}><span ${{ textContent: 'events' }}></span> <span ${{ textContent: 'eventsLabel' }}></span></span>
    </div>
  </div>
  <div slot="footer" class="task-card-actions">
    <sn-button variant="danger" process-inner-html="false" ${{ hidden: 'hideCancel', '@data-task-id': 'id', '@loading': 'busy', onclick: '^onCancelTask' }}><span ${{ textContent: 'cancelText' }}></span></sn-button>
    <sn-button process-inner-html="false" ${{ hidden: 'hideFinish', '@data-task-id': 'id', '@loading': 'busy', onclick: '^onFinishTask' }}><span ${{ textContent: 'finishText' }}></span></sn-button>
  </div>
</sn-card>
`;

TaskCard.rootStyles = cssShared + `
.task-card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: var(--sn-step-6);
}

.task-card-id {
  font-family: var(--sn-font-mono);
  color: var(--sn-sys-on-surface-dim);
}

.task-card-context {
  display: flex;
  gap: var(--sn-step-6);
  flex-wrap: wrap;
  margin-bottom: var(--sn-step-4);
  font-size: var(--sn-text-sm);
  color: var(--sn-sys-on-surface-dim);

  > span {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.task-card-description {
  margin-bottom: var(--sn-step-6);
  line-height: 1.4;
}

.task-card-meta {
  display: flex;
  gap: var(--sn-step-8);
  font-size: var(--sn-text-sm);
  color: var(--sn-sys-on-surface-dim);
  flex-wrap: wrap;
}

.task-card-icon {
  font-size: var(--sn-text-sm);
  vertical-align: middle;
  margin-right: var(--sn-step-1);
}

.task-card-actions {
  display: flex;
  gap: var(--sn-step-4);
  flex-wrap: wrap;
}
`;
TaskCard.reg('at-task-card');

export default TaskCard;
