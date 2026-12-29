import { promises as fs } from 'node:fs';
import path from 'node:path';
import { readConfig } from '../../config-store.js';
import { getTeamMemoryRoot } from '../../../../packages/agent-pool-mcp/src/runtime/paths.js';
import { assignCloudAgent } from '../../../../packages/agent-pool-mcp/src/tools/groups.js';
import { getFlywheelStats } from '../../mlops/flywheel.js';
import {
  getAgentList,
  getCloudAgentList,
  invalidateAgentList,
  listAdapterTypes,
  prepareCodexMetadata,
} from '../../adapters/index.js';
import { REGISTRY, getRegistryByCategory } from '../marketplace-registry.js';
import { json, parseBody } from './http.js';
import { resolveAgentPoolIdentity, runtimeIdentity } from '../../runtime-continuity/runtime-continuity.js';
import { managedPlaywrightHealth } from '../../browser/managed-playwright.js';

function normalizeAgentSlug(value) {
  let slug = String(value || '').trim();
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(slug)) {
    throw new Error('Invalid agent slug');
  }
  return slug;
}

function normalizeAgentResourceGroup(value) {
  let group = String(value || '').trim();
  if (!group || group === 'none') return null;
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(group)) {
    throw new Error('Invalid resource group');
  }
  return group;
}

function yamlScalar(value) {
  let text = String(value || '');
  return /^[A-Za-z0-9._-]+$/.test(text) ? text : JSON.stringify(text);
}

function setFrontmatterScalar(content, key, value) {
  let marker = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  let line = value ? `${key}: ${yamlScalar(value)}` : null;
  if (!marker) {
    return line ? `---\n${line}\n---\n\n${String(content || '').replace(/^\n+/, '')}` : content;
  }

  let before = content.slice(0, marker.index);
  let body = content.slice(marker.index + marker[0].length);
  let lines = marker[1].split(/\r?\n/);
  let found = false;
  let nextLines = [];
  for (let current of lines) {
    if (new RegExp(`^${key}\\s*:`).test(current)) {
      found = true;
      if (line) nextLines.push(line);
    } else {
      nextLines.push(current);
    }
  }
  if (!found && line) nextLines.push(line);
  return `${before}---\n${nextLines.join('\n').replace(/\n+$/, '')}\n---\n${body}`;
}

async function updateAgentResourceGroup(slug, group) {
  let teamMemoryRoot = getTeamMemoryRoot();
  if (!teamMemoryRoot) {
    throw new Error(
      'Team memory is not configured. Set agentPortal.teamMemoryRoot or AGENT_PORTAL_MEMORY_ROOT.',
    );
  }
  let agentsDir = path.join(teamMemoryRoot, 'agents');
  let agentPath = path.join(agentsDir, `${slug}.md`);
  let realDir = await fs.realpath(agentsDir);
  let targetDir = await fs.realpath(path.dirname(agentPath));
  if (targetDir !== realDir) throw new Error('Agent path must stay inside team-memory agents');
  let stat = await fs.lstat(agentPath);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Agent file is not editable');
  let content = await fs.readFile(agentPath, 'utf8');
  let nextContent = setFrontmatterScalar(content, 'resource_group', group);
  await fs.writeFile(agentPath, nextContent, 'utf8');
  invalidateAgentList();
  return { slug, resourceGroup: group };
}

/**
 * @param {{ proxyManager: any, projectRoot: string, readManagedPlaywrightHealth?: () => any }} ctx
 * @returns {Record<string, (req: any, res: any) => void>}
 */
export function createCoreRoutes(ctx) {
  let { proxyManager, projectRoot, getNetworkAccessStatus } = ctx;
  let readManagedPlaywrightHealth = ctx.readManagedPlaywrightHealth || managedPlaywrightHealth;
  return {
    'GET /api/instances': (_req, res) => {
      json(res, proxyManager.getInstances());
    },

    'GET /api/project-info': (_req, res) => {
      let networkAccess = typeof getNetworkAccessStatus === 'function' ? getNetworkAccessStatus() : null;
      json(res, {
        name: 'mcp-agent-portal',
        path: projectRoot,
        agents: proxyManager.servers.size,
        pid: process.pid,
        networkAccess,
      });
    },

    'GET /api/server-status': (_req, res) => {
      json(res, {
        uptime: Math.round(process.uptime()),
        agents: proxyManager.servers.size,
        monitors: proxyManager.monitors.size,
        shutdownAt: null,
      });
    },

    'GET /api/marketplace': (_req, res) => {
      let config = readConfig();
      json(res, {
        installed: config.mcpServers || {},
        available: REGISTRY,
        categories: getRegistryByCategory(),
        managed: {
          playwright: readManagedPlaywrightHealth(),
        },
      });
    },

    'GET /api/health': (_req, res) => {
      let identity = runtimeIdentity();
      json(res, {
        ...proxyManager.getHealthStatus(),
        runtime: {
          ...identity,
          agentPool: resolveAgentPoolIdentity(proxyManager),
        },
      });
    },

    'GET /api/adapter/status': (_req, res) => {
      json(res, proxyManager.adapterPool?.getStatus() || { adapters: {} });
    },

    'GET /api/flywheel/stats': (_req, res) => {
      json(res, getFlywheelStats());
    },

    'GET /api/adapter/types': async (_req, res) => {
      await prepareCodexMetadata();
      json(res, listAdapterTypes());
    },

    'GET /api/agents': async (_req, res) => {
      try {
        let agents = getTeamMemoryRoot() ? getAgentList() : await getCloudAgentList();
        json(res, { agents });
      } catch (error) {
        json(res, { error: error.message }, 503);
      }
    },

    'POST /api/agents/resource-group': async (req, res) => {
      try {
        let body = await parseBody(req);
        let slug = normalizeAgentSlug(body.agent || body.agentSlug || body.slug);
        let resourceGroup = normalizeAgentResourceGroup(body.resourceGroup || body.resource_group);
        let agent;
        if (getTeamMemoryRoot()) {
          agent = await updateAgentResourceGroup(slug, resourceGroup);
        } else {
          let column = Object.hasOwn(body, 'column') ? normalizeAgentResourceGroup(body.column) : undefined;
          assignCloudAgent(process.cwd(), slug, resourceGroup, column);
          agent = { slug, resourceGroup, column };
        }
        json(res, { ok: true, agent });
      } catch (error) {
        json(res, { error: error.message }, 400);
      }
    },
  };
}
