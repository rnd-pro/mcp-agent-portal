import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resetLocalization } from 'symbiote-ui/locale';

// The route module shares this state-sync instance through ui-state.js.
const { __stateSyncTest } = await import('../../web/state-sync.js');
const {
  readSectionRoute,
  rememberWorkspaceRoute,
  workspaceRouteFor,
} = await import('../../web/components/ProjectTabs/workspace-routes.js');
const { GLOBAL_WORKSPACE_ICON, globalTabOptions } = await import('../../web/components/ProjectTabs/global-workspace.js');
const { setPortalLocaleMode, tPortal } = await import('../../web/common/localization.js');

const A = 'project-a';
const B = 'project-b';

let posted = [];
let originalFetch = globalThis.fetch;

beforeEach(() => {
  posted = [];
  globalThis.fetch = async (url, options) => {
    posted.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ ok: true }) };
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

/**
 * The UI state the server echoes back: each workspace's last route and its last route per section.
 * @param {Record<string, {routeHash?: string, sectionRoutes?: Record<string, string>}>} workspaces
 */
function serverState(workspaces) {
  __stateSyncTest.applySnapshot({ v: Date.now(), state: { ui: { workspaces } } });
}

describe('workspace routes: section retention between project tabs', () => {
  it('keeps the current section from A to B to A and restores each project its own route there', () => {
    serverState({
      [A]: {
        routeHash: `#explorer/src/a.js?project=${A}`,
        sectionRoutes: {
          explorer: `#explorer/src/a.js?project=${A}`,
          'agent-chat': `#agent-chat?project=${A}&chat=chat-a`,
        },
      },
      [B]: {
        routeHash: `#workflow-board?project=${B}&card=card-b`,
        sectionRoutes: {
          explorer: `#explorer/lib/b.js?project=${B}`,
          'workflow-board': `#workflow-board?project=${B}&card=card-b`,
        },
      },
    });

    // B last used the Board, but switching from A's Explorer opens B's own Explorer file.
    assert.equal(workspaceRouteFor(B, `#explorer/src/a.js?project=${A}`), `#explorer/lib/b.js?project=${B}`);
    assert.equal(workspaceRouteFor(A, `#explorer/lib/b.js?project=${B}`), `#explorer/src/a.js?project=${A}`);
    assert.equal(workspaceRouteFor(A, `#workflow-board?project=${B}&card=card-b`), `#workflow-board?project=${A}`);
    assert.equal(workspaceRouteFor(B, `#agent-chat?project=${A}&chat=chat-a`), `#agent-chat?project=${B}`);
    assert.equal(workspaceRouteFor(A, `#agent-chat?project=${B}`), `#agent-chat?project=${A}&chat=chat-a`);
  });

  it('never carries another project route, file, chat or filter into the destination', () => {
    serverState({
      [B]: {
        sectionRoutes: {
          follow: `#follow/src/a.js?project=${A}&chat=chat-a`,
          explorer: `#agent-chat?project=${B}`,
        },
      },
    });

    for (let [section, route] of [
      ['follow', `#follow/src/a.js?project=${A}&chat=chat-a&filter=open`],
      ['explorer', `#explorer/src/a.js?project=${A}&q=a`],
    ]) {
      let destination = workspaceRouteFor(B, route);
      assert.equal(destination, `#${section}?project=${B}`);
    }
    assert.equal(readSectionRoute(B, 'follow'), '');
  });

  it('returns to the last route when the switch is not between two project tabs', () => {
    serverState({
      global: { routeHash: '#resource-groups' },
      [A]: {
        routeHash: `#workflow-board?project=${A}&card=card-a`,
        sectionRoutes: {
          explorer: `#explorer/src/a.js?project=${A}`,
        },
      },
    });

    assert.equal(workspaceRouteFor(A, '#explorer'), `#workflow-board?project=${A}&card=card-a`);
    assert.equal(workspaceRouteFor(A, '#workflow-board'), `#workflow-board?project=${A}&card=card-a`);
    assert.equal(workspaceRouteFor('global', `#explorer/src/a.js?project=${A}`), '#resource-groups');
    assert.equal(workspaceRouteFor(A, `#explorer/src/a.js?project=${A}`), `#workflow-board?project=${A}&card=card-a`);
    assert.equal(workspaceRouteFor(B, `#explorer?project=${A}`), `#explorer?project=${B}`);
  });

  it('remembers a project route as its last route and its section route; global tools stay on Global', () => {
    rememberWorkspaceRoute(`#agent-chat?project=${A}&chat=chat-a`);
    assert.deepEqual(posted, [
      { path: `ui/workspaces/${A}/routeHash`, value: `#agent-chat?project=${A}&chat=chat-a` },
      { path: `ui/workspaces/${A}/sectionRoutes/agent-chat`, value: `#agent-chat?project=${A}&chat=chat-a` },
    ]);

    posted = [];
    rememberWorkspaceRoute(`#resource-groups?project=${A}`);
    rememberWorkspaceRoute('#');
    assert.deepEqual(posted, []);
  });
});

describe('Global workspace labels', () => {
  afterEach(() => {
    resetLocalization();
  });

  it('names the former Home tab Global with the globe icon and titles the context All projects', () => {
    let expected = {
      en: ['Global', 'Global', 'All projects'],
      ru: ['Все проекты', 'Общие', 'Все проекты'],
      es: ['Global', 'Global', 'Todos los proyectos'],
    };
    for (let [locale, [tab, group, context]] of Object.entries(expected)) {
      setPortalLocaleMode(locale, { storage: null, document: null });
      assert.deepEqual(globalTabOptions(), {
        homeLabel: tab,
        homeIcon: GLOBAL_WORKSPACE_ICON,
      });
      assert.equal(tPortal('workspace.globalGroup'), group);
      assert.equal(tPortal('workspace.allProjects'), context);
    }
    assert.equal(GLOBAL_WORKSPACE_ICON, 'public');
  });
});
