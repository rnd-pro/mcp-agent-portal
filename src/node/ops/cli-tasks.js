/**
 * @typedef {object} TaskReport
 * @property {string|null} status status of the task, null when the Portal refused to tell
 * @property {string} text answer of the agent, or why there is none
 */

/** @param {any} result */
function textOf(result) {
  return result?.content?.find(item => item.type === 'text' && item.text)?.text ?? '';
}

/** @param {any} result */
function payloadOf(result) {
  try {
    return JSON.parse(textOf(result));
  } catch {
    return null;
  }
}

/** @param {any} result */
function refusalOf(result) {
  return payloadOf(result)?.error || textOf(result) || 'The Portal gave no answer.';
}

// The tool cuts a long answer; the chat keeps all of it.
async function wholeAnswer(message, readChat) {
  let stored = null;
  try {
    let chat = await readChat(message.chatId);
    stored = chat.messages?.[message.messageIndex];
  } catch {
    // The caller may not read the chat: the cut answer is still worth printing.
  }
  if (stored?.text && stored.taskId === message.taskId) return stored.text;
  return `${message.text}\n[The answer is cut at ${message.limits?.text} characters. All of it is in the chat ${message.chatId}.]`;
}

/**
 * The status of a task and the answer of its agent.
 * @param {string} taskId
 * @param {object} portal
 * @param {(tool: string, args: object) => Promise<any>} portal.callTool
 * @param {(chatId: string) => Promise<any>} portal.readChat
 * @returns {Promise<TaskReport>}
 */
export async function readTask(taskId, { callTool, readChat }) {
  let result = await callTool('get_chat_task_result', { taskId });
  let report = payloadOf(result);
  if (result?.isError || !report?.developmentMap) {
    return {
      status: null,
      text: refusalOf(result),
    };
  }
  let { requestedTask } = report.developmentMap;
  let message = report.finalAgentMessage;
  return {
    status: requestedTask?.status ?? 'not found',
    text: message?.truncated ? await wholeAnswer(message, readChat) : message?.text ?? '',
  };
}

/**
 * Only a task that ended well is a success; a running one is not yet.
 * @param {TaskReport} report
 * @returns {boolean}
 */
export function taskSucceeded(report) {
  return report.status === 'done';
}

/**
 * One line per task, the latest first.
 * @param {any} result answer of get_development_map
 * @returns {{ text: string, error: string|null }}
 */
export function taskList(result) {
  let map = payloadOf(result)?.developmentMap;
  if (result?.isError || !map) {
    return {
      text: '',
      error: refusalOf(result),
    };
  }
  let lines = map.tasks.map(task => [
    task.id,
    task.status,
    [task.provider, task.model].filter(Boolean).join('/'),
  ].filter(Boolean).join('  '));
  return {
    text: lines.join('\n') || 'No tasks',
    error: map.stateError ? `The list may be incomplete: ${map.stateError}` : null,
  };
}
