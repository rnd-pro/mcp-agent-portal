import path from 'node:path';

import { getAgentPortalConfig, readConfig } from '../config-store.js';
import { portalStateDir } from '../ops/portal-paths.js';
import { pluginServices } from '../plugins/plugin-services.js';
import { installationRefusal, queueStatus, runsHere } from '../plugins/tracker-queue/index.js';
import { runtimeFence } from '../runtime-continuity/runtime-continuity.js';
import { proposalRowsEnabled } from './recording-trial.js';
import { rowTarget, RowsUnavailable } from './tracker-row-target.js';
import { createTrackerRows } from './tracker-rows.js';

const INTERVAL_MS = 60_000;

/**
 * Keeps the proposals' tracker rows of this backend up to date on its own timer, apart from the board passes and the
 * tracker queue. While the setting is off, a pass only looks at the setting.
 * @param {{service: Record<string, any>, stateGraph: {get: Function, commit: Function}, services?: {get: (name: string) => any}, onAlert?: (alert: import('../tracker-queue/tracker-queue.js').TrackerAlert) => void}} options
 * @returns {() => void} stops the timer
 */
export function startTrackerRows({ service, stateGraph, services = pluginServices, onAlert }) {
  let rows = createTrackerRows({
    stateGraph,
    service,
    onAlert,
    enabled: proposalRowsEnabled,
    held: () => queueStatus().intakePaused !== null || runtimeFence()?.isCurrent() === false,
    items: service.improvementProposals.settledItems,
    lockDir: path.join(portalStateDir(), 'tracker-queue'),
    target() {
      let config = readConfig().plugins?.['tracker-queue'];
      if (config && (!runsHere(config) || installationRefusal())) {
        throw new RowsUnavailable('other_installation', 'Another installation keeps the tracker.');
      }
      return rowTarget({
        config,
        statuses: getAgentPortalConfig().improvementProposals?.trackerRows?.statuses,
        services,
        fence: runtimeFence(),
      });
    },
  });
  let timer = setInterval(rows.sync, INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
