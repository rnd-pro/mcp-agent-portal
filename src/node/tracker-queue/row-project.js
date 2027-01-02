// The Portal project of a tracker row: the approved checkout the row names, and the project name it states. A name
// the registry cannot identify is for MAIN to read (orchestration/project-text.js); it grants no checkout.
import fs from 'node:fs';
import path from 'node:path';

import { projectTabsFor } from '../project-tabs.js';

// Earlier versions asked the owner about such a name at intake, in these words, before MAIN had read the task.
const INTAKE_QUESTION = /^Project "[^]*" (is not a registered Portal project\. Register it, or|matches several registered projects: )/;

/**
 * @param {object} options
 * @param {ReturnType<typeof import('../workflow-board-service.js').createWorkflowBoardService>} options.service
 * @param {string[]} [options.allowedProjectRoots] administrator-approved existing project directories
 * @param {object} options.context the principal context of the dispatcher
 */
export function createRowProjects({
  service,
  allowedProjectRoots = [],
  context,
}) {
  let tabs = () => projectTabsFor(service.orchestration.stateGraph);

  function approvedRoot(taskId, root) {
    if (!root) return null;
    if (path.isAbsolute(root)) {
      let resolved = path.resolve(root);
      let approved = allowedProjectRoots.some(candidate =>
        typeof candidate === 'string' && path.isAbsolute(candidate) && path.resolve(candidate) === resolved);
      if (approved) {
        try {
          if (fs.statSync(resolved).isDirectory()) return fs.realpathSync(resolved);
        } catch {
          // An unavailable approved directory is not safe to use.
        }
      }
    }
    throw new Error(`Unapproved or unavailable project root for task ${taskId}: ${root}`);
  }

  /**
   * @param {string} taskId
   * @param {{root: string, repository: string, projectId?: string}} row
   * @returns {{cwd?: string, projectId?: string}}
   */
  function assignment(taskId, { root, repository, projectId }) {
    let cwd = approvedRoot(taskId, root);
    if (!repository && !cwd) return {};
    if (repository) {
      let project = tabs().projectForRemote(repository, allowedProjectRoots);
      if (!project || (cwd && cwd !== fs.realpathSync(project.path))) {
        throw new Error('Tracker repository must match one approved registered checkout for ' + taskId);
      }
      cwd = fs.realpathSync(project.path);
    }
    let directory = tabs().resolveProjectIdentity({ cwd });
    let declared = projectId ? tabs().resolveProjectIdentity({ projectId }) : null;
    if (directory.candidates.length || declared?.candidates.length
      || (directory.projectId && projectId && directory.projectId !== declared.projectId)) {
      throw new Error('Resolve conflicting tracker project and repository for ' + taskId);
    }
    return { cwd, ...(directory.projectId ? { projectId: directory.projectId } : {}) };
  }

  /**
   * Withdraws the project question an earlier version asked at intake, so that MAIN reads the task. A question of a run
   * is never withdrawn.
   * @param {object} card
   * @returns {boolean} whether the question was withdrawn now
   */
  function withdrawIntakeQuestion(card) {
    let escalation = card.metadata?.escalation;
    let asked = escalation?.kind === 'needs_human' && !escalation.lastRunId
      && INTAKE_QUESTION.test(escalation.detail ?? '') && !service.getRunsForCard(card.id).length;
    if (!asked) return false;
    let reply = service.replyToCard({
      boardId: card.boardId,
      cardId: card.id,
      body: 'The board withdrew its question about the project. This is no answer of the owner: decide from the project text of the task.',
      replyId: `project-question-withdrawn:${escalation.firstAt}`,
    }, context);
    return reply.ok !== false;
  }

  return {
    assignment,
    withdrawIntakeQuestion,
  };
}
