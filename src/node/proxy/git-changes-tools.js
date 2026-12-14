import {
  CHANGE_AREAS,
  MAX_DIFF_LINES,
  listWorkingChanges,
  readWorkingChangeDiff,
} from '../git-working-changes.js';
import { resolveProjectDir } from '../server/project-containment.js';

const PROJECT_ID_PROPERTY = {
  type: 'string',
  description: 'Agent Portal project ID. Defaults to the portal project root.',
};

export const GIT_CHANGES_TOOLS = [
  {
    name: 'list_git_changes',
    description: 'List the uncommitted Git changes of an Agent Portal project (read-only): staged and unstaged files, untracked files counted as added, each with status, area, and added/removed line counts. Paths are relative to the project folder. Use get_git_diff for one file\'s unified diff.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID_PROPERTY,
      },
    },
  },
  {
    name: 'get_git_diff',
    description: `Get the unified diff of one uncommitted file of an Agent Portal project (read-only). Pass path, area, and oldPath for renames as returned by list_git_changes. Long diffs are cut at ${MAX_DIFF_LINES} lines and marked truncated; binary files return binary: true without hunks.`,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID_PROPERTY,
        path: {
          type: 'string',
          description: 'File path relative to the project folder.',
        },
        area: {
          type: 'string',
          enum: CHANGE_AREAS,
          description: 'Which change to show: staged (index vs HEAD), unstaged (working tree vs index), or untracked. Default: unstaged.',
        },
        oldPath: {
          type: 'string',
          description: 'Previous path of a renamed or copied file.',
        },
        maxLines: {
          type: 'number',
          description: `Maximum patch lines to return, up to ${MAX_DIFF_LINES}.`,
        },
      },
      required: ['path'],
    },
  },
];

const GIT_CHANGES_TOOL_NAMES = new Set(GIT_CHANGES_TOOLS.map((tool) => tool.name));

export function isGitChangesTool(toolName = '') {
  return GIT_CHANGES_TOOL_NAMES.has(String(toolName || ''));
}

function textResult(payload, isError = false) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * @param {string} toolName
 * @param {Record<string, any>} args
 * @param {{ stateGraph: any, projectRoot: string }} context
 */
export async function handleGitChangesTool(toolName, args = {}, context) {
  try {
    let projectDir = resolveProjectDir(args.projectId, context);
    if (toolName === 'list_git_changes') {
      return textResult({
        ok: true,
        ...await listWorkingChanges(projectDir),
      });
    }
    return textResult({
      ok: true,
      ...await readWorkingChangeDiff(projectDir, args),
    });
  } catch (err) {
    return textResult({
      ok: false,
      error: err.message,
    }, true);
  }
}
