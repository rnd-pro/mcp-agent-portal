import { promises as fs } from 'node:fs';
import path from 'node:path';
import { getAgentPortalConfig } from '../../config-store.js';
import { PUBLIC_CONTENT_PATTERNS } from '../../public-content-patterns.js';
import { getTeamMemoryRoot } from '../../../../packages/agent-pool-mcp/src/runtime/paths.js';
import {
  buildDevelopmentMap,
  parseTaskStateResult,
} from '../../proxy/orchestration-development-map.js';
import { getStateGraph } from '../../state-graph.js';
import { assertRealPathInside } from '../project-containment.js';
import { runCallerAction } from '../caller-audit.js';
import { agentWriteChangesLimits } from '../agent-file-limits.js';
import { json, parseBody } from './http.js';

const LOCAL_AGENT_PORTAL_NAMES = new Set([
  'active_context.json',
  'board-state.json',
  'group-states.json',
  'groups.json',
  'messages',
  'runs',
  'schedule.json',
  'scheduled-results',
  'scheduler.pid',
  'runtime',
]);
const WRITABLE_AGENT_PORTAL_DIRS = new Set([
  'agents',
  'contexts',
  'pipelines',
  'resources',
  'rules',
  'skills',
  'workflows',
  'workspace',
]);
const WRITABLE_AGENT_PORTAL_EXTS = new Set(['.md', '.json']);
const TREE_MAX_DEPTH = 8;
const TREE_MAX_NODES = 1000;

function getAgentPortalRoot() {
  return getTeamMemoryRoot();
}

function getOpenLibraryRoot() {
  let configured = getAgentPortalConfig().openLibraryPath
    || process.env.AGENT_PORTAL_OPEN_LIBRARY_DIR
    || '';
  return configured ? path.resolve(configured) : null;
}

function isPublicAgentPortalPath(relativePath = '') {
  let [first] = String(relativePath || '').split(/[\\/]+/).filter(Boolean);
  return !first || !LOCAL_AGENT_PORTAL_NAMES.has(first);
}

function resolveAgentPortalPath(relativePath = '') {
  let root = getAgentPortalRoot();
  if (!root) {
    throw new Error(
      'Team memory is not configured. Set agentPortal.teamMemoryRoot or AGENT_PORTAL_MEMORY_ROOT.',
    );
  }
  let cleanPath = String(relativePath || '').replace(/^[/\\]+/, '');
  if (!isPublicAgentPortalPath(cleanPath)) {
    throw new Error('Path is local portal state, not public team-memory content');
  }
  let targetPath = path.resolve(root, cleanPath);
  if (targetPath !== root && !targetPath.startsWith(root + path.sep)) {
    throw new Error('Path must stay inside team memory');
  }
  return { root, targetPath, cleanPath };
}

function resolveOpenLibraryPath(relativePath = '') {
  let root = getOpenLibraryRoot();
  if (!root) {
    throw new Error(
      'Open Library source is not configured. Set agentPortal.openLibraryPath or '
      + 'AGENT_PORTAL_OPEN_LIBRARY_DIR.',
    );
  }
  let cleanPath = String(relativePath || '').replace(/^[/\\]+/, '');
  let targetPath = path.resolve(root, cleanPath);
  if (targetPath !== root && !targetPath.startsWith(root + path.sep)) {
    throw new Error('Path must stay inside Open Library');
  }
  return { root, targetPath, cleanPath };
}

function assertWritableAgentPortalPath(relativePath = '') {
  let parts = String(relativePath || '').split(/[\\/]+/).filter(Boolean);
  let [first] = parts;
  if (!first || !WRITABLE_AGENT_PORTAL_DIRS.has(first)) {
    throw new Error('Path is not editable public team-memory content');
  }
  if (parts.some(part => part.startsWith('.'))) {
    throw new Error('Hidden paths are not editable');
  }
  if (!WRITABLE_AGENT_PORTAL_EXTS.has(path.extname(parts.at(-1) || '').toLowerCase())) {
    throw new Error('Only markdown and JSON files are editable');
  }
}

function assertPublicAgentPortalContent(content = '') {
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(content)) {
    throw new Error('Content contains control characters');
  }
  for (let { label, pattern } of PUBLIC_CONTENT_PATTERNS) {
    if (pattern.test(content)) {
      throw new Error(`Content contains ${label}; public team-memory files must not store secrets or local paths`);
    }
  }
}

async function listAgentPortalTree(root, dir = '', state = { nodes: 0 }, depth = 0) {
  if (depth > TREE_MAX_DEPTH) return [];
  let targetPath = path.resolve(root, dir);
  if (targetPath !== root && !targetPath.startsWith(root + path.sep)) {
    throw new Error('Path must stay inside team memory');
  }
  let entries = await fs.readdir(targetPath, { withFileTypes: true });
  let nodes = [];
  for (let entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    if (!isPublicAgentPortalPath(path.posix.join(dir.split(path.sep).join('/'), entry.name))) continue;
    state.nodes += 1;
    if (state.nodes > TREE_MAX_NODES) throw new Error('Tree is too large');
    let relPath = path.posix.join(dir.split(path.sep).join('/'), entry.name);
    if (entry.isDirectory()) {
      nodes.push({
        name: entry.name,
        path: relPath,
        type: 'dir',
        children: await listAgentPortalTree(root, path.join(dir, entry.name), state, depth + 1),
      });
    } else if (entry.isFile()) {
      nodes.push({
        name: entry.name,
        path: relPath,
        type: 'file',
        ext: path.extname(entry.name).slice(1),
      });
    }
  }
  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return nodes;
}

async function listPublicTree(root, dir = '', state = { nodes: 0 }, depth = 0) {
  if (depth > TREE_MAX_DEPTH) return [];
  let targetPath = path.resolve(root, dir);
  if (targetPath !== root && !targetPath.startsWith(root + path.sep)) {
    throw new Error('Path must stay inside library root');
  }
  let entries = await fs.readdir(targetPath, { withFileTypes: true });
  let nodes = [];
  for (let entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    state.nodes += 1;
    if (state.nodes > TREE_MAX_NODES) throw new Error('Tree is too large');
    let relPath = path.posix.join(dir.split(path.sep).join('/'), entry.name);
    if (entry.isDirectory()) {
      nodes.push({
        name: entry.name,
        path: relPath,
        type: 'dir',
        children: await listPublicTree(root, path.join(dir, entry.name), state, depth + 1),
      });
    } else if (entry.isFile()) {
      nodes.push({
        name: entry.name,
        path: relPath,
        type: 'file',
        ext: path.extname(entry.name).slice(1),
      });
    }
  }
  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return nodes;
}

async function writeTextAtomic(filePath, content) {
  let dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  let tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  await fs.writeFile(tmpPath, content, 'utf8');
  await fs.rename(tmpPath, filePath);
}

async function assertSafeWriteTarget(root, targetPath) {
  await fs.mkdir(root, { recursive: true });
  let dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  await assertRealPathInside(root, dir, 'Path');
  try {
    let stat = await fs.lstat(targetPath);
    if (stat.isSymbolicLink()) {
      throw new Error('Refusing to write through a symbolic link');
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

async function readDevelopmentMapTaskState(proxyManager) {
  if (!proxyManager?.requestFromChild) return { tasks: [], staleProcesses: [] };
  try {
    let result = await proxyManager.requestFromChild('agent-pool', 'tools/call', {
      name: 'list_tasks',
      arguments: {},
    }, 30_000);
    return parseTaskStateResult(result);
  } catch (error) {
    return { tasks: [], staleProcesses: [], error: error.message };
  }
}

/**
 * @param {{ proxyManager?: any, stateGraph?: any }} ctx
 * @returns {Record<string, (req: any, res: any) => Promise<void>>}
 */
export function createAgentPortalRoutes(ctx) {
  let { proxyManager = null, stateGraph = null } = ctx;
  let getGraph = () => stateGraph || proxyManager?.stateGraph || getStateGraph();

  return {
    'GET /api/agent-portal/development-map': async (req, res) => {
      try {
        let url = new URL(req.url, 'http://localhost');
        let chatId = url.searchParams.get('chatId') || url.searchParams.get('chat') || null;
        let taskId = url.searchParams.get('taskId') || null;
        let taskState = await readDevelopmentMapTaskState(proxyManager);
        json(res, {
          ok: true,
          chatId,
          taskId,
          developmentMap: buildDevelopmentMap({
            sg: getGraph(),
            chatId,
            taskId,
            taskState,
          }),
        });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'GET /api/agent-portal/tree': async (_req, res) => {
      try {
        let root = getAgentPortalRoot();
        if (!root) {
          json(res, { ok: true, configured: false, root: null, tree: [] });
          return;
        }
        let tree = await listAgentPortalTree(root);
        json(res, { ok: true, configured: true, root, tree });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'GET /api/agent-portal/open-library/tree': async (_req, res) => {
      try {
        let root = getOpenLibraryRoot();
        if (!root) {
          json(res, { ok: true, configured: false, root: null, tree: [] });
          return;
        }
        let tree = await listPublicTree(root);
        json(res, { ok: true, configured: true, root, tree });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'GET /api/agent-portal/open-library/file': async (req, res) => {
      try {
        let url = new URL(req.url, 'http://localhost');
        let relPath = url.searchParams.get('path') || '';
        if (!relPath) throw new Error('Missing path');
        let { root, targetPath, cleanPath } = resolveOpenLibraryPath(relPath);
        await assertRealPathInside(root, targetPath, 'Path');
        let stat = await fs.stat(targetPath);
        if (!stat.isFile()) throw new Error('Path is not a file');
        let content = await fs.readFile(targetPath, 'utf8');
        json(res, { ok: true, root, path: cleanPath, content });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/agent-portal/open-library/install': async (req, res) => {
      try {
        let body = await parseBody(req, 5 * 1024 * 1024);
        if (!body.sourcePath) throw new Error('Missing sourcePath');
        let source = resolveOpenLibraryPath(body.sourcePath);
        let targetRelPath = body.targetPath || source.cleanPath;
        assertWritableAgentPortalPath(targetRelPath);
        assertWritableAgentPortalPath(source.cleanPath);
        let target = resolveAgentPortalPath(targetRelPath);
        await assertRealPathInside(source.root, source.targetPath, 'Source path');
        await assertSafeWriteTarget(target.root, target.targetPath);
        let stat = await fs.stat(source.targetPath);
        if (!stat.isFile()) throw new Error('Only file installation is supported');
        let content = await fs.readFile(source.targetPath, 'utf8');
        let limited = agentWriteChangesLimits(target.cleanPath, await readStoredText(target.targetPath), content);
        await runCallerAction({
          stateGraph: getStateGraph(),
          req,
          res,
          action: limited ? 'settings.limits' : 'settings.write',
          target: limited ? 'agent-definition' : 'agent-portal.file',
        }, async () => {
          assertPublicAgentPortalContent(content);
          await writeTextAtomic(target.targetPath, content);
          json(res, { ok: true, sourcePath: source.cleanPath, targetPath: target.cleanPath });
        });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'GET /api/agent-portal/file': async (req, res) => {
      try {
        let url = new URL(req.url, 'http://localhost');
        let relPath = url.searchParams.get('path') || '';
        if (!relPath) throw new Error('Missing path');
        let { root, targetPath, cleanPath } = resolveAgentPortalPath(relPath);
        await assertRealPathInside(root, targetPath, 'Path');
        let stat = await fs.stat(targetPath);
        if (!stat.isFile()) throw new Error('Path is not a file');
        let content = await fs.readFile(targetPath, 'utf8');
        json(res, { ok: true, root, path: cleanPath, content });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/agent-portal/file': async (req, res) => {
      try {
        let body = await parseBody(req, 5 * 1024 * 1024);
        if (!body.path) throw new Error('Missing path');
        if (typeof body.content !== 'string') throw new Error('Missing content');
        assertWritableAgentPortalPath(body.path);
        let { root, targetPath, cleanPath } = resolveAgentPortalPath(body.path);
        await assertSafeWriteTarget(root, targetPath);
        let limited = agentWriteChangesLimits(cleanPath, await readStoredText(targetPath), body.content);
        await runCallerAction({
          stateGraph: getStateGraph(),
          req,
          res,
          action: limited ? 'settings.limits' : 'settings.write',
          target: limited ? 'agent-definition' : 'agent-portal.file',
        }, async () => {
          assertPublicAgentPortalContent(body.content);
          await writeTextAtomic(targetPath, body.content);
          json(res, { ok: true, root, path: cleanPath });
        });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },
  };
}

async function readStoredText(targetPath) {
  try {
    return await fs.readFile(targetPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}
