// Project tabs: the visible project workspaces of the Portal and the identity of the project a piece of work
// belongs to. A tab is the registry record `projects/<id>` (`open` is the visible flag) plus `projects/<id>.tab`:
// order, pinned, who opened or hid it and when, the assignments that opened it and when the owner last looked.
//
// Rules:
// - MAIN opens a tab in the background for a distinct new assignment (a new task, a reassignment or a new
//   claim); a duplicate event, a retry, a reconnect, a revision or a status change never reopens a hidden tab.
// - An IDE connection registers its roots and shows a tab only while the owner has not hidden it.
// - Opening or hiding a tab only writes this state: runs, chats, sessions and history are untouched, and no
//   work starts.
// - Identity is never guessed: an ambiguous or unregistered project stays unresolved for MAIN to decide, and
//   nothing is registered on MAIN's behalf.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RECENT_ASSIGNMENTS = 50;
const SEEN_RECEIPT_LIMIT = 512;
const SOURCE = 'project-tabs';

function textOrNull(value) {
  let text = String(value ?? '').trim();
  return text || null;
}

function realPath(dir) {
  let resolved = path.resolve(dir);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function git(dir, args) {
  try {
    return execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      stdio: [
        'ignore',
        'pipe',
        'ignore',
      ],
      timeout: 3000,
    }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * The main checkout of a repository or one of its worktrees (the parent of the common git dir).
 * @param {string} dir
 * @returns {string|null}
 */
function defaultMainCheckout(dir) {
  let common = git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common || path.basename(common) !== '.git') return null;
  return realPath(path.dirname(common));
}

/**
 * A comparable form of a git remote URL: host and path, lowercase, without user, scheme or `.git`.
 * @param {string|null} url
 * @returns {string|null}
 */
export function normalizeGitRemote(url) {
  let text = textOrNull(url);
  if (!text) return null;
  let value = text
    .replace(/^[a-z+]+:\/\//i, '')
    .replace(/^[^@/]+@/, '')
    .replace(/^([^/:]+):(?!\d+\/)/, '$1/')
    .replace(/\.git\/?$/i, '')
    .replace(/\/+$/, '');
  return value.toLowerCase() || null;
}

function defaultRemote(dir) {
  return normalizeGitRemote(git(dir, ['config', '--get', 'remote.origin.url']));
}

/**
 * @typedef {object} ProjectIdentity
 * @property {'resolved'|'unresolved'} status
 * @property {string|null} projectId the registry id when resolved
 * @property {'id'|'key'|'name'|'repository'|'remote'|null} via
 * @property {string|null} reason why it is unresolved: `ambiguous_name`, `name_conflicts_repository`,
 *   `ambiguous_repository`, `ambiguous_remote`, `unregistered_repository` or `no_match`
 * @property {string[]} candidates registry ids that matched when several did
 */

/**
 * @param {object} options
 * @param {object} options.stateGraph
 * @param {() => number} [options.now]
 * @param {(dir: string) => string|null} [options.mainCheckoutOf] the main checkout of a worktree
 * @param {(dir: string) => string|null} [options.remoteOf] the normalized origin remote of a repository
 */
export function createProjectTabs({
  stateGraph,
  now = () => Date.now(),
  mainCheckoutOf = defaultMainCheckout,
  remoteOf = defaultRemote,
}) {
  let checkoutCache = new Map();
  let remoteCache = new Map();

  function cached(cache, key, compute) {
    if (!cache.has(key)) cache.set(key, compute(key));
    return cache.get(key);
  }

  function projects() {
    return Object.entries(stateGraph.get('projects') ?? {})
      .filter(([, project]) => project && typeof project === 'object')
      .map(([id, project]) => ({
        id,
        ...project,
      }));
  }

  function isRegistered(id) {
    return typeof id === 'string' && Object.hasOwn(stateGraph.get('projects') ?? {}, id);
  }

  function project(id) {
    let value = isRegistered(id) ? stateGraph.get(`projects/${id}`) : null;
    return value && typeof value === 'object' ? value : null;
  }

  function tabOf(id) {
    return project(id)?.tab ?? {};
  }

  // The checkouts a directory stands for: itself and, for a worktree, its main checkout.
  function checkoutsOf(dir) {
    let own = realPath(dir);
    let main = fs.existsSync(own) ? cached(checkoutCache, own, mainCheckoutOf) : null;
    return new Set([
      own,
      main,
    ].filter(Boolean));
  }

  function unresolved(reason, candidates = []) {
    return {
      status: 'unresolved',
      projectId: null,
      via: null,
      reason,
      candidates,
    };
  }

  function resolved(projectId, via) {
    return {
      status: 'resolved',
      projectId,
      via,
      reason: null,
      candidates: [],
    };
  }

  /**
   * The registry project of a piece of work: its registry id; else a project name. The name means the one project with
   * that stored Team Memory key, without such a key the one of that name (both case-insensitive), as long as no repository
   * match contradicts it, or without a repository match the folder name of exactly one, which is also its Team Memory
   * workspace name. Else the registry project of its repository (a worktree counts as its main checkout); else the one
   * registry project with the same origin remote. Anything else is unresolved.
   * @param {{projectId?: string|null, cwd?: string|null, repoRoot?: string|null}} work
   * @returns {ProjectIdentity}
   */
  function resolveProjectIdentity({ projectId = null, cwd = null, repoRoot = null } = {}) {
    let all = projects();
    let text = textOrNull(projectId);
    if (text && all.some(item => item.id === text)) return resolved(text, 'id');

    let repo = textOrNull(repoRoot) ?? textOrNull(cwd);
    let repoMatches = [];
    if (repo) {
      let checkouts = checkoutsOf(repo);
      repoMatches = all.filter(item => textOrNull(item.path) && checkouts.has(realPath(item.path)));
    }

    if (text) {
      let key = text.toLowerCase();
      let keyed = all.filter(item => textOrNull(item.teamMemoryKey)?.toLowerCase() === key);
      let named = keyed.length ? keyed : all.filter(item => textOrNull(item.name)?.toLowerCase() === key);
      if (!named.length && !repoMatches.length) {
        named = all.filter(item => textOrNull(item.path) && path.basename(item.path).toLowerCase() === key);
      }
      if (named.length > 1) return unresolved('ambiguous_name', named.map(item => item.id));
      if (named.length === 1) {
        let conflict = repoMatches.find(item => item.id !== named[0].id);
        if (conflict) return unresolved('name_conflicts_repository', [named[0].id, conflict.id]);
        return resolved(named[0].id, keyed.length ? 'key' : 'name');
      }
    }
    if (repoMatches.length === 1) return resolved(repoMatches[0].id, 'repository');
    if (repoMatches.length > 1) return unresolved('ambiguous_repository', repoMatches.map(item => item.id));
    if (!repo) return unresolved('no_match');

    let remote = fs.existsSync(repo) ? cached(remoteCache, realPath(repo), remoteOf) : null;
    if (remote) {
      let sameRemote = all.filter(item => textOrNull(item.path)
        && fs.existsSync(item.path)
        && cached(remoteCache, realPath(item.path), remoteOf) === remote);
      if (sameRemote.length === 1) return resolved(sameRemote[0].id, 'remote');
      if (sameRemote.length > 1) return unresolved('ambiguous_remote', sameRemote.map(item => item.id));
    }
    return unresolved(fs.existsSync(repo) ? 'unregistered_repository' : 'no_match');
  }

  // Tracker data names a remote, never a directory to discover or clone.
  // Inspect only registered checkouts approved by the local administrator.
  function projectForRemote(url, allowedRoots) {
    let remote = normalizeGitRemote(url);
    if (!remote) return null;
    let roots = new Set(allowedRoots.filter(root => typeof root === 'string' && path.isAbsolute(root))
      .map(root => path.resolve(root)));
    let matches = projects().filter(item => item.path && roots.has(path.resolve(item.path))
      && fs.existsSync(item.path) && remoteOf(item.path) === remote);
    return matches.length === 1 ? matches[0] : null;
  }

  function nextOrder() {
    let orders = projects().map(item => Number(item.tab?.order)).filter(Number.isFinite);
    return orders.length ? Math.max(...orders) + 1 : 0;
  }

  function write(id, values, tab, source) {
    stateGraph.merge(`projects/${id}`, {
      ...values,
      tab: {
        ...tabOf(id),
        ...tab,
      },
    }, source);
  }

  function openFields(id, by) {
    let tab = tabOf(id);
    return {
      hiddenAt: null,
      hiddenBy: null,
      openedBy: by,
      openedAt: now(),
      order: Number.isFinite(tab.order) ? tab.order : nextOrder(),
    };
  }

  /**
   * Show a tab (the owner opened it, navigated to it or picked it from the project list).
   * @param {string} id
   * @param {{by?: string, source?: string}} [options]
   * @returns {boolean} whether the project exists
   */
  function open(id, { by = 'owner', source = SOURCE } = {}) {
    if (!project(id)) return false;
    write(id, {
      open: true,
    }, openFields(id, by), source);
    return true;
  }

  /**
   * Hide a tab. Everything of the project keeps running and stays reachable from Home and the project list.
   * @param {string} id
   * @param {{by?: string, source?: string}} [options]
   * @returns {boolean}
   */
  function hide(id, { by = 'owner', source = SOURCE } = {}) {
    if (!project(id)) return false;
    write(id, {
      open: false,
    }, {
      hiddenAt: now(),
      hiddenBy: by,
    }, source);
    return true;
  }

  /**
   * MAIN accepted an assignment for a piece of work: the project's tab opens in the background unless this
   * assignment key was already seen. The owner's selection is never changed.
   * @param {object} assignment
   * @param {string} assignment.key stable per task and claim: the same key is a duplicate
   * @param {string|null} [assignment.projectId]
   * @param {string|null} [assignment.cwd]
   * @param {string|null} [assignment.repoRoot]
   * @param {string|null} [assignment.cardId]
   * @returns {{identity: ProjectIdentity, opened: boolean, duplicate: boolean}}
   */
  function noteAssignment({ key, projectId = null, cwd = null, repoRoot = null, cardId = null }) {
    let identity = resolveProjectIdentity({
      projectId,
      cwd,
      repoRoot,
    });
    if (identity.status !== 'resolved') {
      return {
        identity,
        opened: false,
        duplicate: false,
      };
    }
    let id = identity.projectId;
    let tab = tabOf(id);
    let recent = Array.isArray(tab.assignments) ? tab.assignments : [];
    if (recent.includes(key)) {
      return {
        identity,
        opened: false,
        duplicate: true,
      };
    }
    let wasOpen = Boolean(project(id).open);
    write(id, wasOpen ? {} : {
      open: true,
    }, {
      ...(wasOpen ? {} : openFields(id, 'main')),
      lastAssignment: key,
      lastAssignmentAt: now(),
      lastAssignmentCardId: cardId,
      assignments: [
        ...recent,
        key,
      ].slice(-RECENT_ASSIGNMENTS),
    }, 'main');
    return {
      identity,
      opened: !wasOpen,
      duplicate: false,
    };
  }

  /**
   * An IDE connected with a workspace root: the root is registered as before, and its tab shows unless the
   * owner hid it.
   * @param {string} rootPath
   * @returns {{id: string, opened: boolean}}
   */
  function ideConnect(rootPath) {
    let { id } = stateGraph.addProject({
      path: rootPath,
    }, 'ide');
    let record = project(id);
    if (record.open || tabOf(id).hiddenAt) {
      return {
        id,
        opened: false,
      };
    }
    write(id, {
      open: true,
    }, openFields(id, 'ide'), 'ide');
    return {
      id,
      opened: true,
    };
  }

  /**
   * Pin or unpin a tab.
   * @param {string} id
   * @param {boolean} pinned
   * @returns {boolean}
   */
  function setPinned(id, pinned) {
    if (!project(id)) return false;
    write(id, {}, {
      pinned: Boolean(pinned),
    }, SOURCE);
    return true;
  }

  /**
   * Store the owner's tab order (the visible tabs in their new order).
   * @param {string[]} ids
   * @returns {string[]} the ids that exist
   */
  function reorder(ids) {
    let known = (Array.isArray(ids) ? ids : []).filter(id => typeof id === 'string' && project(id));
    let ops = known.map((id, index) => ({
      op: 'merge',
      path: `projects/${id}`,
      value: {
        tab: {
          ...tabOf(id),
          order: index,
        },
      },
    }));
    if (ops.length) stateGraph.commit(ops, SOURCE);
    return known;
  }

  // The command and its original acknowledgement share one durable graph transaction.
  function markSeen(id, requestId, identity = 'local', lookup = false) {
    if (!isRegistered(id)) return false;
    if (requestId === undefined && !lookup) {
      write(id, {}, { seenAt: now() }, SOURCE);
      return true;
    }
    if (!identity) throw new Error('A project owner identity is required.');
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(requestId)) {
      throw new Error('Invalid requestId for marking a project seen.');
    }
    let key = createHash('sha256').update(JSON.stringify(['markSeen', identity, requestId])).digest('hex');
    let receipts = stateGraph.get('projectSeenReceipts') ?? {};
    let receipt = receipts[key];
    if (receipt && receipt.id !== id) {
      throw Object.assign(new Error('This requestId was used for another project.'), { status: 409 });
    }
    if (receipt || lookup) return receipt ?? null;
    let seenAt = now();
    let record = { id, seenAt };
    let keys = Object.keys(receipts);
    let expired = keys.slice(0, Math.max(0, keys.length + 1 - SEEN_RECEIPT_LIMIT));
    stateGraph.commit([
      { op: 'set', path: `projects/${id}/tab/seenAt`, value: seenAt },
      { op: 'set', path: `projectSeenReceipts/${key}`, value: record },
      ...expired.map(old => ({ op: 'delete', path: `projectSeenReceipts/${old}` })),
    ], SOURCE, { durable: true });
    return record;
  }

  /**
   * Visible tabs in display order: pinned first, then by stored order, then by registration.
   * @returns {string[]}
   */
  function openIds() {
    return projects()
      .map((item, index) => ({
        item,
        index,
      }))
      .filter(({ item }) => item.open)
      .sort((a, b) => Number(Boolean(b.item.tab?.pinned)) - Number(Boolean(a.item.tab?.pinned))
        || (Number.isFinite(a.item.tab?.order) ? a.item.tab.order : Infinity) - (Number.isFinite(b.item.tab?.order) ? b.item.tab.order : Infinity)
        || a.index - b.index)
      .map(({ item }) => item.id);
  }

  let watchingChildren = false;

  /**
   * A child card created in another project than its parent's (a cross-project decomposition) is an
   * assignment to that project: its tab opens in the background once per child.
   */
  function watchChildCards() {
    if (watchingChildren || typeof stateGraph.on !== 'function') return;
    watchingChildren = true;
    let known = new Set(Object.keys(stateGraph.get('workflowCards') ?? {}));
    stateGraph.on('commit', ({ ops }) => {
      for (let op of ops) {
        if (op.op !== 'set' || !op.path.startsWith('workflowCards/')) continue;
        let id = op.path.slice('workflowCards/'.length);
        if (id.includes('/') || known.has(id)) continue;
        known.add(id);
        let card = op.value;
        let parent = card?.parentCardId ? stateGraph.get(`workflowCards/${card.parentCardId}`) : null;
        if (!parent) continue;
        let work = {
          projectId: card.projectId ?? null,
          cwd: card.cwd ?? null,
          repoRoot: card.metadata?.worktree?.repoRoot ?? null,
        };
        let identity = resolveProjectIdentity(work);
        if (identity.status !== 'resolved' || identity.projectId === parent.projectId) continue;
        // Not inside the commit that created the card.
        queueMicrotask(() => noteAssignment({
          key: `child:${id}`,
          cardId: id,
          ...work,
        }));
      }
    });
  }

  return {
    checkoutsOf,
    resolveProjectIdentity,
    projectForRemote,
    noteAssignment,
    watchChildCards,
    ideConnect,
    open,
    hide,
    setPinned,
    reorder,
    markSeen,
    openIds,
  };
}

let instances = new WeakMap();

/**
 * The project tabs of a state graph (one per graph, so the git lookups are cached once).
 * @param {object} stateGraph
 * @returns {ReturnType<typeof createProjectTabs>}
 */
export function projectTabsFor(stateGraph) {
  if (!instances.has(stateGraph)) {
    instances.set(stateGraph, createProjectTabs({
      stateGraph,
    }));
  }
  return instances.get(stateGraph);
}
