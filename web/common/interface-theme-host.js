// Mounts an interface theme's container as the workspace host. The present interface (#main-layout) is hidden and
// its workspaces are deactivated; unmount restores it. The theme reuses the Portal workspaces through the router,
// so project data and actions are the same functions; only the layout scope and the default trees differ.
import { parseQuery, getRoute } from 'symbiote-ui/layout';
import { activateRouteWorkspace } from '../workspace-router.js';
import { assertThemeScope } from './layout-key.js';
import { clearInterfaceHost, getPresentHost, getThemeHost, getThemeScope, setInterfaceHost } from './interface-host.js';

/**
 * @param {HTMLElement} container
 * @param {{ themeId: string, trees?: Record<string, object> }} options
 * @returns {void}
 */
export function mountInterfaceTheme(container, { themeId, trees = {} }) {
  assertThemeScope(themeId);
  if (getThemeScope()) {
    throw new Error('An interface theme is already mounted. Unmount it before mounting another one.');
  }
  let present = getPresentHost();
  if (!present) throw new Error('The present interface host #main-layout is missing. The theme was not mounted.');
  setInterfaceHost(container, themeId, trees);
  present.hidden = true;
  try {
    activateRouteWorkspace();
  } catch (error) {
    unmountInterfaceTheme();
    throw new Error(`Interface theme "${themeId}" failed to mount; the present interface is back. ${error.message}`, { cause: error });
  }
}

export function unmountInterfaceTheme() {
  let host = getThemeHost();
  if (!host) return;
  for (let workspace of host.querySelectorAll('pg-workspace')) setWorkspaceActive(workspace, false);
  let present = getPresentHost();
  clearInterfaceHost();
  if (present) present.hidden = false;
  activateRouteWorkspace();
  refreshPresentRouteWorkspace();
  for (let workspace of host.querySelectorAll('pg-workspace')) workspace.remove();
}

function refreshPresentRouteWorkspace() {
  let projectId = parseQuery(getRoute().query).project || null;
  let workspaceId = projectId || 'global';
  let workspace = /** @type {HTMLElement & { refreshCurrentLayout?: () => void } | null} */ (
    getPresentHost()?.querySelector(`pg-workspace[data-workspace-id="${workspaceId}"]`)
  );
  workspace?.refreshCurrentLayout?.();
}

function setWorkspaceActive(workspace, active) {
  if (workspace.$ && workspace.$.active !== active) workspace.$.active = active;
}
