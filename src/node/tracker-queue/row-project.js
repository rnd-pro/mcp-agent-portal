// The Portal project of a tracker row: the approved checkout the row names, and the project name it states. A name
// the registry cannot identify is asked about before MAIN starts, so no run is spent to find that out.
import fs from 'node:fs';
import path from 'node:path';

import { normalizeWorkflowEscalationState } from '../../iso/workflow-board.js';
import { MAIN_SCOPE } from '../orchestration/checkpoint-fold.js';
import { projectTabsFor } from '../project-tabs.js';

const NOT_REGISTERED = 'is not a registered Portal project. Register it, or answer with the registered project this task belongs to.';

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

  // The names of a row that the registry cannot identify. A row may name several projects for MAIN to coordinate.
  function unresolvedNames(text) {
    let resolves = name => tabs().resolveProjectIdentity({ projectId: name }).status === 'resolved';
    if (!text || resolves(text)) return [];
    return text.split(/[,;\n]/).map(name => name.trim()).filter(name => name && !resolves(name));
  }

  function questionAbout(name) {
    let { candidates } = tabs().resolveProjectIdentity({ projectId: name });
    return candidates.length
      ? `Project "${name}" matches several registered projects: ${candidates.join(', ')}. Answer with the one this task belongs to.`
      : `Project "${name}" ${NOT_REGISTERED}`;
  }

  /**
   * Card metadata that asks the owner about the project of a new MAIN request, or nothing when the row names no
   * project or every name is known. The open question keeps the card from starting a run.
   * @param {object} column the column the card is created in
   * @param {string|undefined} projectId the project text of the row
   * @returns {{escalation?: object}}
   */
  function openQuestion(column, projectId) {
    if (column?.automation?.coordinator !== MAIN_SCOPE) return {};
    let names = unresolvedNames(projectId);
    return names.length ? { escalation: questionState(names) } : {};
  }

  function questionState(names) {
    let at = Date.now();
    return normalizeWorkflowEscalationState({
      lastEscalation: {
        kind: 'needs_human',
        detail: names.map(questionAbout).join(' '),
        raisedBy: context.principal.label,
        raisedAt: at,
      },
      firstAt: at,
      lastAt: at,
    });
  }

  // The card still waits for the answer to the question the intake asked: no run has read it.
  function asksForProject(card) {
    let escalation = card.metadata?.escalation;
    return escalation?.kind === 'needs_human' && !escalation.lastRunId && Boolean(card.metadata?.requestedProject)
      && !service.getRunsForCard(card.id).length;
  }

  /**
   * The project question that stays open after a change of the row, about the project the row names now.
   * @param {object} card
   * @param {string|undefined} projectId the project text of the row now
   * @returns {object|null} the escalation of the card, or null when no question is open or the project is known now
   */
  function stillOpen(card, projectId) {
    if (!asksForProject(card)) return null;
    let names = unresolvedNames(projectId);
    if (!names.length) return null;
    let same = names.join() === unresolvedNames(card.metadata.requestedProject).join();
    return same ? card.metadata.escalation : questionState(names);
  }

  /**
   * Answers the open project question of a card once its project is registered: the same card starts, once.
   * @param {object} card
   * @returns {boolean} whether the question was answered now
   */
  function answerWhenRegistered(card) {
    let requested = card.metadata?.requestedProject;
    if (!asksForProject(card) || unresolvedNames(requested).length) return false;
    let reply = service.replyToCard({
      boardId: card.boardId,
      cardId: card.id,
      body: `Project "${requested}" is registered now.`,
      replyId: `project-registered:${requested}`,
    }, context);
    return reply.ok !== false;
  }

  return {
    asksForProject,
    assignment,
    openQuestion,
    stillOpen,
    answerWhenRegistered,
  };
}
