/**
 * Project scope of a panel inside a `pg-workspace`. The workspace provides `workspaceProjectId` in its state; a panel
 * reads it through the Symbiote ancestor context (`^workspaceProjectId`), so every workspace keeps its own project's
 * data while it is hidden.
 */

export const WORKSPACE_PROJECT_KEY = '^workspaceProjectId';

/**
 * The project of the workspace that holds a panel: its id, null for the Global workspace, undefined outside a
 * workspace (a detached or standalone panel).
 * @param {{ has?: (prop: string) => boolean, $?: Record<string, any> } | null | undefined} panel
 * @returns {string | null | undefined}
 */
export function panelWorkspaceProject(panel) {
  if (!panel?.has?.(WORKSPACE_PROJECT_KEY)) return undefined;
  return panel.$[WORKSPACE_PROJECT_KEY] ?? null;
}

/**
 * Whether a panel may show data of a project: a panel in a workspace shows only its workspace's project; a panel
 * outside any workspace shows whatever is active.
 * @param {{ has?: (prop: string) => boolean, $?: Record<string, any> } | null | undefined} panel
 * @param {string | null | undefined} projectId
 * @returns {boolean}
 */
export function panelShowsProject(panel, projectId) {
  let own = panelWorkspaceProject(panel);
  return own === undefined || own === (projectId || null);
}

/**
 * The project a panel shows: its workspace's project, or the active project outside a workspace.
 * @param {{ has?: (prop: string) => boolean, $?: Record<string, any> } | null | undefined} panel
 * @param {string | null | undefined} activeProjectId
 * @returns {string | null}
 */
export function panelProjectId(panel, activeProjectId) {
  let own = panelWorkspaceProject(panel);
  return own === undefined ? activeProjectId || null : own;
}
