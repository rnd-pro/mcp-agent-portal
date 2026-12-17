// Views of a project orchestrator chat. It is physically one chat with one continuous history; a view only
// selects which messages the UI shows. Views never change the model context and never delete history.
//
// A message belongs to a task by `taskId` or `cardId`. A message without a task, or one that names several
// tasks (`taskIds`), is a project-wide decision.

export const ORCHESTRATOR_VIEWS = ['active', 'task', 'chronology', 'decisions', 'archive'];
export const DEFAULT_ORCHESTRATOR_VIEW = 'active';

function tasksOf(message) {
  let ids = [];
  if (Array.isArray(message?.taskIds)) ids.push(...message.taskIds);
  if (message?.taskId) ids.push(message.taskId);
  if (message?.cardId) ids.push(message.cardId);
  return [...new Set(ids.map(String))];
}

/**
 * Messages of a view, with their original indexes so the transcript keeps its positions.
 * @param {object[]} messages the whole chat history
 * @param {object} options
 * @param {string} [options.view]
 * @param {string|null} [options.taskId] the task of the `task` view
 * @param {Set<string>|string[]} [options.activeTaskIds] tasks that are not finally closed
 * @returns {{message: object, index: number}[]}
 */
export function orchestratorViewMessages(messages, { view = DEFAULT_ORCHESTRATOR_VIEW, taskId = null, activeTaskIds = [] } = {}) {
  let active = new Set([...activeTaskIds].map(String));
  let indexed = (messages || []).map((message, index) => ({ message, index }));
  switch (view) {
    case 'chronology':
      return indexed;
    case 'task':
      return taskId ? indexed.filter(({ message }) => tasksOf(message).includes(String(taskId))) : [];
    case 'decisions':
      return indexed.filter(({ message }) => tasksOf(message).length !== 1);
    case 'archive':
      return indexed.filter(({ message }) => {
        let tasks = tasksOf(message);
        return tasks.length > 0 && tasks.every(id => !active.has(id));
      });
    case 'active':
    default:
      return indexed.filter(({ message }) => {
        let tasks = tasksOf(message);
        return tasks.length === 0 || tasks.some(id => active.has(id));
      });
  }
}

/**
 * Stages of one task for the collapsed view: completed stages fold into one line with their status, the
 * current stage stays expanded.
 * @param {{stage: string, status: string, messages: object[]}[]} stages in order
 * @returns {{stage: string, status: string, collapsed: boolean, count: number, messages: object[]}[]}
 */
export function foldTaskStages(stages) {
  let list = stages || [];
  let current = list.findLastIndex(stage => stage.status !== 'done');
  return list.map((stage, index) => ({
    stage: stage.stage,
    status: stage.status,
    collapsed: stage.status === 'done' && index !== current,
    count: stage.messages?.length ?? 0,
    messages: stage.messages ?? [],
  }));
}

/**
 * The view as a message predicate, for a transcript that filters in place and keeps its indexes.
 * @param {{view?: string, taskId?: string|null, activeTaskIds?: Iterable<string>}} options
 * @returns {(message: object) => boolean}
 */
export function orchestratorViewPredicate({ view = DEFAULT_ORCHESTRATOR_VIEW, taskId = null, activeTaskIds = [] } = {}) {
  let active = new Set([...activeTaskIds].map(String));
  return message => orchestratorViewMessages([message], { view, taskId, activeTaskIds: active }).length > 0;
}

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
