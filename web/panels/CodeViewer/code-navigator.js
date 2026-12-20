// Code navigation of one Code panel: definition, references, calls, outline and changed files through Project Graph,
// with back and forward over the locations a jump leaves. Results are approximate (Project Graph matches names), and
// the result list says so. Locations open through the shared `file-selected` event, so the tree and the route follow.
import { getRoute, parseQuery } from 'symbiote-ui/layout';
import { api, emit, state, getActiveRouteProjectId, skeletonMatchesProject } from '../../explorer-context.js';
import { getJson } from '../../common/http.js';
import { tPortal } from '../../common/localization.js';
import { changedNodes, createNavigationHistory, fileOutline } from '../../common/code-navigation.js';

/** @typedef {import('../../common/code-navigation.js').CodeLocation} CodeLocation */
/** @typedef {{ path?: string, line?: number | null, symbol?: string }} NavTarget */

const MENU_GROUP = {
  group: 'code-navigate',
  groupOrder: 20,
};

const MENU_ACTIONS = [
  ['back', 'arrow_back'],
  ['forward', 'arrow_forward'],
  ['definition', 'start'],
  ['references', 'format_list_bulleted'],
  ['calls', 'call_split'],
  ['outline', 'segment'],
  ['changed', 'difference'],
];

/**
 * @param {unknown} error
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

export class CodeNavigator {
  history = createNavigationHistory();
  /** @type {number | null} the line the panel last revealed */
  shownLine = null;

  /**
   * @param {{
   *   viewer: () => any,
   *   list: () => any,
   *   current: () => { path: string, projectId: string | null, text: string } | null,
   *   onChange: () => void,
   * }} host
   */
  constructor(host) {
    this.host = host;
  }

  /** @returns {CodeLocation | null} */
  currentLocation() {
    let current = this.host.current();
    if (!current?.path) return null;
    let viewer = this.host.viewer();
    let line = viewer?.positionAt?.()?.line || viewer?.getSelection?.()?.startLine || this.shownLine || 1;
    return {
      projectId: current.projectId,
      path: current.path,
      line,
    };
  }

  /**
   * A request from the source viewer (F12, Shift+F12, Cmd/Ctrl+click) or from the panel menu.
   * @param {{ kind: string, symbol: string, path: string, line: number }} request
   */
  handleRequest(request) {
    if (request.kind === 'references') return this.references(request);
    return this.definition(request);
  }

  /**
   * @param {string} kind definition, references or calls
   */
  requestAtCursor(kind) {
    let request = this.host.viewer()?.navigationRequest?.(kind === 'references' ? 'references' : 'definition');
    if (!request) {
      this.showMessage(tPortal('nav.noSymbol'));
      return null;
    }
    if (kind === 'calls') return this.calls(request);
    return this.handleRequest(request);
  }

  async definition(request) {
    let from = {
      projectId: this.host.current()?.projectId ?? null,
      path: request.path,
      line: request.line,
    };
    try {
      let target = await this.resolveSymbol(request.symbol);
      if (!target) {
        this.showMessage(tPortal('nav.notFound', { symbol: request.symbol }));
        return;
      }
      this.history.push(from);
      this.go(target);
    } catch (error) {
      this.showMessage(tPortal('nav.failed', { message: errorMessage(error) }));
    }
  }

  async references(request) {
    try {
      let usages = await this.usages(request.symbol);
      this.show({
        heading: tPortal('nav.referencesHeading', {
          symbol: request.symbol,
          count: usages.length,
        }),
        note: tPortal('nav.approximate'),
        items: usages.map((usage) => this.usageItem(usage)),
      });
    } catch (error) {
      this.showMessage(tPortal('nav.failed', { message: errorMessage(error) }));
    }
  }

  async calls(request) {
    try {
      let [usages, expanded] = await Promise.all([
        this.usages(request.symbol),
        api('/api/expand', { symbol: request.symbol }),
      ]);
      let callees = Array.isArray(expanded?.calls) ? expanded.calls : [];
      this.show({
        heading: tPortal('nav.callsHeading', { symbol: request.symbol }),
        note: tPortal('nav.approximate'),
        items: [
          {
            group: tPortal('nav.callersHeading', { count: usages.length }),
          },
          ...usages.map((usage) => this.usageItem(usage)),
          {
            group: tPortal('nav.calleesHeading', { count: callees.length }),
          },
          ...callees.map((name) => ({
            label: name,
            target: {
              symbol: name,
            },
          })),
        ],
      });
    } catch (error) {
      this.showMessage(tPortal('nav.failed', { message: errorMessage(error) }));
    }
  }

  outline() {
    let current = this.host.current();
    if (!current?.path) {
      this.showMessage(tPortal('nav.noFile'));
      return;
    }
    let items = fileOutline(this.skeleton(current.projectId), current.path, current.text).map((symbol) => ({
      label: symbol.name,
      detail: symbol.line ? tPortal('nav.line', { line: symbol.line }) : '',
      target: {
        path: current.path,
        line: symbol.line,
        symbol: symbol.line ? undefined : symbol.name,
      },
    }));
    this.show({
      heading: tPortal('nav.outlineHeading', {
        file: current.path.split('/').pop(),
        count: items.length,
      }),
      note: tPortal('nav.outlineNote'),
      items,
    });
  }

  async changed() {
    let projectId = this.host.current()?.projectId ?? getActiveRouteProjectId();
    let [base, head] = String(parseQuery(getRoute().query || '').range || '').split('..');
    let params = new URLSearchParams();
    if (projectId) params.set('projectId', projectId);
    if (base) params.set('base', base);
    if (head) params.set('head', head);
    try {
      let result = await getJson(`/api/project-graph/changed-files?${params}`);
      let nodes = changedNodes(this.skeleton(projectId), result.files || []);
      this.show({
        heading: tPortal('nav.changedHeading', {
          range: head ? `${base}..${head}` : tPortal('nav.worktree'),
          count: nodes.length,
        }),
        note: tPortal('nav.changedNote'),
        items: nodes.map((node) => ({
          label: node.path,
          detail: node.symbols.length ? node.symbols.join(', ') : tPortal('nav.noSymbols'),
          target: {
            path: node.path,
          },
        })),
      });
    } catch (error) {
      this.showMessage(tPortal('nav.failed', { message: errorMessage(error) }));
    }
  }

  /**
   * Opens a result item; a callee without a location is resolved by name first.
   * @param {NavTarget} target
   */
  async open(target) {
    if (!target.path && target.symbol) {
      return this.definition({
        symbol: target.symbol,
        ...this.currentLocation(),
      });
    }
    let resolved = target;
    if (!target.line && target.symbol) resolved = await this.resolveSymbol(target.symbol) || target;
    this.history.push(this.currentLocation());
    this.go(resolved);
  }

  back() {
    let target = this.history.back(this.currentLocation());
    if (target) this.go(target);
  }

  forward() {
    let target = this.history.forward(this.currentLocation());
    if (target) this.go(target);
  }

  /**
   * @param {NavTarget & { projectId?: string | null }} target
   */
  go(target) {
    let projectId = target.projectId ?? this.host.current()?.projectId ?? getActiveRouteProjectId();
    state.activeFile = target.path;
    emit('file-selected', {
      path: target.path,
      line: target.line || null,
      projectId,
      source: 'code-navigation',
    });
    this.host.onChange();
  }

  /**
   * @param {string} symbol
   * @returns {Promise<{ path: string, line: number } | null>}
   */
  async resolveSymbol(symbol) {
    let result = await api('/api/expand', { symbol });
    if (!result?.file) return null;
    return {
      path: result.file,
      line: Number(result.line) || 1,
    };
  }

  /**
   * @param {string} symbol
   * @returns {Promise<Array<{ file: string, line: number, context?: string }>>}
   */
  async usages(symbol) {
    let result = await api('/api/usages', { symbol });
    return Array.isArray(result) ? result : [];
  }

  usageItem(usage) {
    return {
      label: `${usage.file}:${usage.line}`,
      detail: usage.context || '',
      target: {
        path: usage.file,
        line: usage.line,
      },
    };
  }

  skeleton(projectId) {
    return state.skeletonProjectId === projectId && skeletonMatchesProject(state.skeleton, projectId)
      ? state.skeleton
      : null;
  }

  show(content) {
    this.host.list()?.show({
      ...content,
      label: tPortal('nav.results'),
      closeLabel: tPortal('nav.close'),
    });
  }

  showMessage(heading) {
    this.show({
      heading,
      items: [],
    });
  }

  /** @returns {object[]} the Navigate group of the panel menu */
  menuActions() {
    let disabled = {
      back: !this.history.canBack(),
      forward: !this.history.canForward(),
    };
    return MENU_ACTIONS.map(([id, icon]) => ({
      id: `code-nav:${id}`,
      label: tPortal(`nav.${id}`),
      title: tPortal(`nav.${id}Title`),
      icon,
      disabled: Boolean(disabled[id]),
      groupLabel: tPortal('nav.group'),
      ...MENU_GROUP,
    }));
  }

  /**
   * @param {string} actionId
   * @returns {boolean} whether the action was a navigation action
   */
  runMenuAction(actionId) {
    let [prefix, id] = String(actionId || '').split(':');
    if (prefix !== 'code-nav') return false;
    let commands = {
      back: () => this.back(),
      forward: () => this.forward(),
      definition: () => this.requestAtCursor('definition'),
      references: () => this.requestAtCursor('references'),
      calls: () => this.requestAtCursor('calls'),
      outline: () => this.outline(),
      changed: () => this.changed(),
    };
    commands[id]?.();
    return Boolean(commands[id]);
  }
}
