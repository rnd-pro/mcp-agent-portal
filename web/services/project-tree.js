import { postJson, RequestError } from '../common/http.js';
import { readMcpResult } from '../common/mcp-call.js';

const MAX_TREES = 4;
const MAX_TREE_CHARS = 512 * 1024;

/**
 * Window-local copies are private until a new server read confirms the exact revision.
 * @param {(projectId: string) => string | null} openRoot
 * @param {(projectId?: string) => void} cleared
 * @returns {{ read: (id: string, root: string, signal?: AbortSignal) => Promise<any>,
 *   forget: (id?: string) => void, reconcile: () => void, cancel: () => void }}
 */
export function createProjectTreeReader(openRoot, cleared) {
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
    let { projectId, root, controller } = ticket;
    let { signal } = controller;
    let request = async treeRevision => {
      let reply = await postJson('/api/mcp-call', {
        serverName: 'project-graph',
        method: 'tools/call',
        params: { name: 'get_skeleton', arguments: { projectId, path: root } },
        treeRevision,
      }, { signal });
      signal.throwIfAborted();
      return reply;
    };
    let known = copies.get(projectId);
    let revision = known?.root === root ? known.revision : '';
    let reply = await request(revision);
    if (reply.unchanged) {
      if (revision && reply.treeRevision === revision && copies.get(projectId) === known) return known.tree;
      reply = await request('');
      if (reply.unchanged) throw new RequestError('Missing project tree');
    }
    let tree = readMcpResult(reply);
    if (!tree?.L || !tree.s || tree.error) throw new RequestError('Invalid project tree');
    copies.delete(projectId);
    if (openRoot(projectId) === root) {
      roots.set(projectId, root);
      if (reply.treeRevision && reply.content?.[0]?.text?.length <= MAX_TREE_CHARS) {
        if (copies.size >= MAX_TREES) forget(copies.keys().next().value);
        copies.set(projectId, { root, tree, revision: reply.treeRevision });
      }
    }
    return tree;
  }

  async function read(projectId, root, signal) {
    signal?.throwIfAborted();
    if (pending?.projectId !== projectId || pending.root !== root) {
      cancel();
      let ticket = { projectId, root, controller: new AbortController(), registered: openRoot(projectId) === root, promise: null };
      pending = ticket;
      ticket.promise = load(ticket).catch(error => {
        ticket.controller.signal.throwIfAborted();
        if (error.status === 401 || error.status === 403) forget();
        else forget(projectId);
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
