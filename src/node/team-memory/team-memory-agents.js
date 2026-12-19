import { readConfig } from '../config-store.js';
import { pluginServices } from '../plugins/plugin-services.js';
import { createCloudTeamMemory, createWorkspaceDocReader, createWorkspaceRevisionReader, TeamMemoryError } from './cloud-team-memory.js';

/** @type {{ entryPoint: string, workspace: object, metadataCatalog: string|null, memory: ReturnType<typeof createCloudTeamMemory> } | null} */
let current = null;

/**
 * The installation's Team Memory in Google Workspace (`agentPortal.teamMemory.entryPoint` in the portal config,
 * the entry point document's URL or id), read with the google-workspace plugin's identity. Null when the entry
 * point is not configured: agents then resolve from the local `teamMemoryRoot`, if any.
 * @param {object} [options]
 * @param {object} [options.config] portal config
 * @param {{ get: (name: string) => any }} [options.services]
 * @returns {ReturnType<typeof createCloudTeamMemory> | null}
 */
export function cloudTeamMemory(options = {}) {
  let config = options.config ?? readConfig();
  let entryPoint = config.agentPortal?.teamMemory?.entryPoint;
  if (!entryPoint) return null;
  let workspace = (options.services ?? pluginServices).get('googleWorkspace');
  if (!workspace) {
    throw new TeamMemoryError('unavailable', 'Team Memory lives in Google Workspace, but the google-workspace plugin is not running.');
  }
  let metadataCatalog = config.agentPortal?.teamMemory?.metadataCatalog ?? null;
  if (current?.entryPoint !== entryPoint || current.workspace !== workspace || current.metadataCatalog !== metadataCatalog) {
    current = {
      entryPoint,
      workspace,
      metadataCatalog,
      memory: createCloudTeamMemory({
        entryPoint,
        metadataCatalog,
        readDocument: createWorkspaceDocReader(workspace),
        readRevision: createWorkspaceRevisionReader(workspace),
      }),
    };
  }
  return current.memory;
}

/**
 * The assembled prompt of a Team Memory agent for a delegation, or null when Team Memory is not in Google
 * Workspace. A configured but unreadable Team Memory, or a missing agent or skill, throws a `TeamMemoryError`
 * that names the gap.
 * @param {string} slug
 * @param {object} [options] see `cloudTeamMemory`
 * @param {object} [options.config] portal config
 * @param {{ get: (name: string) => any }} [options.services]
 * @param {string[]} [options.stageSkills] skills of the work stage, added after the role's own skills
 * @returns {Promise<string | null>}
 */
export async function teamMemoryAgentPrompt(slug, { stageSkills = [], ...options } = {}) {
  let memory = cloudTeamMemory(options);
  if (!memory) return null;
  try {
    return (await memory.resolveAgent(slug, {
      stageSkills,
    })).prompt;
  } catch (error) {
    let reason = error instanceof TeamMemoryError ? error.message : `Google Workspace refused the request: ${error.message}`;
    let message = `Agent '${slug}' could not be resolved from Team Memory in Google Workspace. ${reason}`;
    throw new TeamMemoryError(error.code ?? 'unavailable', message, {
      transient: error.transient === true,
    });
  }
}
