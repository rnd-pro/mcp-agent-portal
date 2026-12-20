import { tPortal } from '../../common/localization.js';

/** The globe of the Global tab and of the top bar in the Global context. */
export const GLOBAL_WORKSPACE_ICON = 'public';

/**
 * The Global tab of the tab strip.
 * @returns {{homeLabel: string, homeIcon: string}}
 */
export function globalTabOptions() {
  return {
    homeLabel: tPortal('workspace.global'),
    homeIcon: GLOBAL_WORKSPACE_ICON,
  };
}
