/**
 * API route map — declarative HTTP routing for mcp-agent-portal.
 * Each handler receives (req, res) and closes over Portal server context.
 *
 * @module api-routes
 */
import { createAgentPortalRoutes } from './routes/agent-portal-routes.js';
import { createArtifactRoutes } from './routes/artifact-routes.js';
import { createCapabilityRoutes } from './routes/capability-routes.js';
import { createCoreRoutes } from './routes/core-routes.js';
import { createGitChangesRoutes } from './routes/git-changes-routes.js';
import { createGoogleWorkspaceRoutes } from './routes/google-workspace-routes.js';
import { createHostResourcesRoutes } from './routes/host-resources-routes.js';
import { createOperationRoutes } from './routes/operation-routes.js';
import { createProjectGraphRoutes } from './routes/project-graph-routes.js';
import { createSettingsRoutes } from './routes/settings-routes.js';
import { createConfigHistoryRoutes } from './routes/config-history-routes.js';
import { createAudioTranscribeRoutes } from './routes/audio-transcribe-routes.js';
import { createModelPoolRoutes } from './routes/model-pool-routes.js';
import { createProjectRootRoutes } from './routes/project-root-routes.js';
import { createReviewRoutes } from './routes/review-routes.js';
import { createStateRoutes } from './routes/state-routes.js';
import { createTrackerQueueRoutes } from './routes/tracker-queue-routes.js';
import { createInterfaceThemeRoutes } from './routes/interface-theme-routes.js';
import { createWorkflowBoardRoutes } from './routes/workflow-board-routes.js';
import { createRuntimeContinuityRoutes } from './routes/runtime-continuity-routes.js';
import { createWorkspaceLifecycleRoutes } from './routes/workspace-lifecycle-routes.js';
import { createLogsRoutes } from './routes/logs-routes.js';
import { createObserveRoutes } from './routes/observe-routes.js';
import { runHandler } from './routes/http.js';
import { createThemeGalleryRoutes } from './routes/theme-gallery-routes.js';

/**
 * Build the Portal root route map. Accepts context once at init time.
 * @param {{ proxyManager: any, projectRoot: string }} ctx
 * @returns {Record<string, (req: any, res: any) => void | Promise<void>>}
 */
export function createRoutes(ctx) {
  return {
    ...createCoreRoutes(ctx),
    ...createProjectGraphRoutes(ctx),
    ...createSettingsRoutes(ctx),
    ...createConfigHistoryRoutes(),
    ...createCapabilityRoutes(ctx),
    ...createAgentPortalRoutes(ctx),
    ...createOperationRoutes(ctx),
    ...createStateRoutes(ctx),
    ...createWorkflowBoardRoutes(ctx),
    ...createAudioTranscribeRoutes(),
    ...createModelPoolRoutes(),
    ...createProjectRootRoutes(ctx),
    ...createGitChangesRoutes(ctx),
    ...createReviewRoutes(ctx),
    ...createArtifactRoutes(ctx),
    ...createTrackerQueueRoutes(),
    ...createInterfaceThemeRoutes(),
    ...createGoogleWorkspaceRoutes(),
    ...createHostResourcesRoutes(),
    ...createRuntimeContinuityRoutes(),
    ...createWorkspaceLifecycleRoutes(),
    ...createLogsRoutes(),
    ...createObserveRoutes(ctx),
    ...createThemeGalleryRoutes(),
  };
}

/**
 * Dispatch a request to the matching route handler.
 * @param {Record<string, Function>} routes
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @returns {boolean} true if handled
 */
export function dispatch(routes, req, res) {
  let url = new URL(req.url, 'http://localhost');
  let key = `${req.method} ${url.pathname}`;
  let handler = routes[key];
  if (handler) {
    runHandler(handler, req, res);
    return true;
  }
  return false;
}
