export * from '../../../src/iso/orchestrator-views.js';

export function orchestratorViewControl(value, tasks = []) {
  return {
    id: 'orchestratorView',
    kind: 'select',
    icon: 'account_tree',
    label: '',
    title: 'Orchestrator view',
    value,
    priority: 3,
    options: [
      { value: 'active', label: 'Active tasks' },
      ...tasks.map(task => ({ value: `task:${task.id}`, label: task.title })),
      { value: 'chronology', label: 'Chronology' },
      { value: 'decisions', label: 'Project decisions' },
      { value: 'archive', label: 'Archive' },
    ],
  };
}
