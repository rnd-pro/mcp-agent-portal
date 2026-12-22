import { html } from '@symbiotejs/symbiote';

export default html`
<div class="chat-shell">
  <chat-sidebar></chat-sidebar>

  <div class="task-chat-view">
    <nav class="task-stage-history" ref="stageHistory" aria-label="Task stages" ${{ '@hidden': 'stageHistoryHidden' }}>
      <strong>{{stageHistoryHeading}}</strong>
      <div class="task-stage-list" itemize="stageHistoryItems" item-tag="pg-task-stage-item"></div>
    </nav>
    <chat-workspace class="chat-workspace-view" ref="workspace" sidebar="hidden"></chat-workspace>
  </div>
  <div class="composer-action-menu" ref="composerActionMenu" hidden>
    <div class="composer-action-menu-surface">
      <sn-button process-inner-html="false" class="composer-action-item" data-action="planning" aria-pressed="false" ${{ onclick: 'onComposerActionClick' }}>
        <span class="material-symbols-outlined">checklist</span>
        <span class="composer-action-label">{{actionMenuPlanningTitle}}</span>
        <span class="composer-action-switch" data-active="false">
          <span></span>
        </span>
      </sn-button>
      <sn-button process-inner-html="false" class="composer-action-item" data-action="goal" aria-pressed="false" ${{ onclick: 'onComposerActionClick' }}>
        <span class="material-symbols-outlined">track_changes</span>
        <span class="composer-action-label">{{actionMenuGoalTitle}}</span>
        <span class="composer-action-switch" data-active="false">
          <span></span>
        </span>
      </sn-button>
    </div>
  </div>
  <div class="goal-status" ref="goalStatus" hidden>
    <div class="goal-status-surface">
      <span class="material-symbols-outlined goal-status-icon" ref="goalStatusIcon">track_changes</span>
      <span class="goal-status-main">
        <span class="goal-status-title" ref="goalStatusTitle"></span>
        <span class="goal-status-meta" ref="goalStatusMeta"></span>
        <span class="goal-status-workflow" ref="goalWorkflowMeta" hidden></span>
      </span>
      <div class="goal-status-queue" ref="goalQueuePanel" hidden>
        <span class="goal-status-queue-label" ref="goalQueueLabel"></span>
        <sn-button variant="icon" size="sm" class="goal-status-action mode" data-goal-action="queue-goal" ref="goalQueueNowButton" aria-pressed="false" process-inner-html="false" ${{ '@title': 'goalQueueNowTitle', onclick: 'onGoalLifecycleClick' }}>
          <span class="material-symbols-outlined">bolt</span>
        </sn-button>
        <sn-button variant="icon" size="sm" class="goal-status-action mode" data-goal-action="queue-after" ref="goalQueueAfterButton" aria-pressed="true" process-inner-html="false" ${{ '@title': 'goalQueueAfterTitle', onclick: 'onGoalLifecycleClick' }}>
          <span class="material-symbols-outlined">playlist_add</span>
        </sn-button>
        <sn-button variant="icon" size="sm" class="goal-status-action" data-goal-action="clear-queue" ref="goalQueueClearButton" process-inner-html="false" ${{ '@title': 'goalQueueClearTitle', onclick: 'onGoalLifecycleClick' }}>
          <span class="material-symbols-outlined">playlist_remove</span>
        </sn-button>
      </div>
      <div class="goal-status-actions">
        <sn-button variant="icon" size="sm" class="goal-status-action" data-goal-action="open-workflow-board" ref="goalWorkflowButton" process-inner-html="false" ${{ '@title': 'goalWorkflowTitle', onclick: 'onGoalLifecycleClick' }}>
          <span class="material-symbols-outlined">view_kanban</span>
        </sn-button>
        <sn-button variant="icon" size="sm" class="goal-status-action" data-goal-action="cancel-intent" ref="goalCancelButton" process-inner-html="false" ${{ '@title': 'goalCancelTitle', onclick: 'onGoalLifecycleClick' }}>
          <span class="material-symbols-outlined">close</span>
        </sn-button>
        <sn-button variant="icon" size="sm" class="goal-status-action" data-goal-action="pause" ref="goalPauseButton" process-inner-html="false" ${{ '@title': 'goalPauseTitle', onclick: 'onGoalLifecycleClick' }}>
          <span class="material-symbols-outlined">pause</span>
        </sn-button>
        <sn-button variant="icon" size="sm" class="goal-status-action" data-goal-action="resume" ref="goalResumeButton" process-inner-html="false" ${{ '@title': 'goalResumeTitle', onclick: 'onGoalLifecycleClick' }}>
          <span class="material-symbols-outlined">play_arrow</span>
        </sn-button>
        <sn-button variant="icon" size="sm" class="goal-status-action" data-goal-action="stop" ref="goalStopButton" process-inner-html="false" ${{ '@title': 'goalStopTitle', onclick: 'onGoalLifecycleClick' }}>
          <span class="material-symbols-outlined">stop</span>
        </sn-button>
        <sn-button variant="icon" size="sm" class="goal-status-action danger" data-goal-action="delete" ref="goalDeleteButton" process-inner-html="false" ${{ '@title': 'goalDeleteTitle', onclick: 'onGoalLifecycleClick' }}>
          <span class="material-symbols-outlined">delete</span>
        </sn-button>
      </div>
    </div>
  </div>
</div>
`;
