import Symbiote, { html } from '@symbiotejs/symbiote';

export class TaskStageItem extends Symbiote {
  init$ = {
    runId: '',
    summary: '',
    label: '',
    href: '',
    isOpen: false,
  };
}

TaskStageItem.template = html`
  <details ${{ '@data-run': 'runId', '@open': 'isOpen' }}>
    <summary>{{summary}}</summary>
    <a ${{ '@href': 'href' }}>{{label}}</a>
  </details>
`;
TaskStageItem.rootStyles = /* css */ `
pg-task-stage-item {
  display: contents;
}
`;
TaskStageItem.reg('pg-task-stage-item');
