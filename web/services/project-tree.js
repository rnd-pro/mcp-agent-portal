import { postJson, RequestError } from '../common/http.js';
import { readMcpResult } from '../common/mcp-call.js';

const MAX_TREES = 4;
const MAX_TREE_CHARS = 512 * 1024;

/** @typedef {{ root: string, tree: any, revision: string, imports: boolean }} TreeCopy */

/**
 * The copy a read may revalidate: the same root, and a copy with imports when imports are requested.
 * @param {TreeCopy | undefined} known
 * @param {string} root
 * @param {boolean} imports
 * @returns {TreeCopy | null}
 */
function reusableCopy(known, root, imports) {
  return known?.root === root && (known.imports || !imports) ? known : null;
}

/**
 * An imports read waits for a pending compact read of the same project and root.
 * @param {{ projectId: string, root: string, imports: boolean } | null} pending
 * @param {string} projectId
 * @param {string} root
 * @param {boolean} imports
 */
function waitsForCompact(pending, projectId, root, imports) {
  return pending?.projectId === projectId && pending.root === root && imports && !pending.imports;
}

/**
 * Window-local copies are private until a new server read confirms the exact revision. A copy is either compact or
 * carries file imports (`imports`); each variant is revalidated only with its own revision and arguments.
 * @param {(projectId: string) => string | null} openRoot
 * @param {(projectId?: string) => void} cleared
 * @returns {{ read: (id: string, root: string, signal?: AbortSignal, imports?: boolean) => Promise<any>,
 *   forget: (id?: string) => void, reconcile: () => void, cancel: () => void }}
 */
export function createProjectTreeReader(openRoot, cleared) {
  /** @type {Map<string, TreeCopy>} */
  let copies = new Map();
  // An oversized tree may still be rendered by a mounted panel without a reusable copy.
  let roots = new Map();
  let pending;

  function cancel() {
    pending?.controller.abort();
    pending = null;
  }

  function forget(projectId) {
    if (projectId === undefined || pending?.projectId === projectId) cancel();
    if (projectId === undefined) {
      copies.clear();
      roots.clear();
    } else {
      copies.delete(projectId);
      roots.delete(projectId);
    }
    cleared(projectId);
  }

  function reconcile() {
    for (let [id, root] of roots) {
      if (root !== openRoot(id)) forget(id);
    }
    if (pending?.registered && pending.root !== openRoot(pending.projectId)) forget(pending.projectId);
  }

  async function load(ticket) {
    let { projectId, root, controller, imports } = ticket;
    let { signal } = controller;
    let known = copies.get(projectId);
    let reuse = reusableCopy(known, root, imports);
    let withImports = imports || reuse?.imports === true;
    let request = async treeRevision => {
      let reply = await postJson('/api/mcp-call', {
        serverName: 'project-graph',
        method: 'tools/call',
        params: {
          name: 'get_skeleton',
          arguments: {
            projectId,
            path: root,
            include: withImports ? ['imports'] : [],
          },
        },
        treeRevision,
      }, { signal });
      signal.throwIfAborted();
      return reply;
    };
    let revision = reuse?.revision ?? '';
    let reply = await request(revision);
    if (reply.unchanged) {
      if (reuse && reply.treeRevision === revision && copies.get(projectId) === reuse) return reuse.tree;
      reply = await request('');
      if (reply.unchanged) throw new RequestError('Missing project tree');
    }
    let tree = readMcpResult(reply);
    if (!tree?.L || !tree.s || tree.error) throw new RequestError('Invalid project tree');
    if (withImports) tree.I ??= {};
    let previous = copies.get(projectId);
    let registered = openRoot(projectId) === root;
    let storable = registered && Boolean(reply.treeRevision) && reply.content?.[0]?.text?.length <= MAX_TREE_CHARS;
    let keepCompact = !storable && withImports && registered && previous?.root === root && !previous.imports;
    if (!keepCompact) copies.delete(projectId);
    if (registered) {
      roots.set(projectId, root);
      if (storable) {
        if (copies.size >= MAX_TREES) forget(copies.keys().next().value);
        copies.set(projectId, { root, tree, revision: reply.treeRevision, imports: withImports });
      }
    }
    return tree;
  }

  /**
   * An imports read never aborts a pending compact read: it waits for that read and then upgrades it.
   * If the compact read was aborted, or failed, that outcome ends this read; a failed compact read is not
   * requested again. A compact read joins a pending imports read. A failed imports read clears nothing unless
   * access was denied, because the compact tree stays valid without it.
   * @param {string} projectId
   * @param {string} root
   * @param {AbortSignal} [signal]
   * @param {boolean} [imports]
   */
  async function read(projectId, root, signal, imports = false) {
    signal?.throwIfAborted();
    if (waitsForCompact(pending, projectId, root, imports)) {
      let waited = pending;
      await waited.promise;
      waited.controller.signal.throwIfAborted();
      signal?.throwIfAborted();
      return read(projectId, root, signal, imports);
    }
    if (pending?.projectId !== projectId || pending.root !== root) {
      cancel();
      let ticket = {
        projectId,
        root,
        imports,
        controller: new AbortController(),
        registered: openRoot(projectId) === root,
        promise: null,
      };
      pending = ticket;
      ticket.promise = load(ticket).catch(error => {
        ticket.controller.signal.throwIfAborted();
        if (error.status === 401 || error.status === 403) forget();
        else if (!imports) forget(projectId);
        throw error;
      }).finally(() => {
        if (pending === ticket) pending = null;
      });
    }
    let current = pending;
    let tree = await current.promise;
    current.controller.signal.throwIfAborted();
    signal?.throwIfAborted();
    return tree;
  }

  return { read, forget, reconcile, cancel };
}
