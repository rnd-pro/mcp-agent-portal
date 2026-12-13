import { spawn } from 'node:child_process';
import { openSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserMcpCallRefusal } from '../browser-tool-policy.js';
import { knownProjectRoots, portalContainmentContext, resolveContainedPath } from '../project-containment.js';
import { lintFile } from '../lint-service.js';
import { findInRegistry } from '../marketplace-registry.js';
import { json, parseBody } from './http.js';

let __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * @param {{ proxyManager: any, projectRoot: string }} ctx
 * @returns {Record<string, (req: any, res: any) => void | Promise<void>>}
 */
export function createOperationRoutes(ctx) {
  let { proxyManager, projectRoot, getServerAddress } = ctx;
  let containmentContext = () => portalContainmentContext(ctx);

  return {
    'POST /api/stop': (_req, res) => {
      json(res, { ok: true });
      setTimeout(() => process.exit(0), 200);
    },

    'POST /api/restart': (_req, res) => {
      json(res, { ok: true, message: 'Restarting...' });
      setTimeout(async () => {
        let { removePortFile } = await import('../backend-lifecycle.js');
        let backendScript = path.join(__dirname, '..', 'backend.js');
        let currentAddress = typeof getServerAddress === 'function' ? getServerAddress() : null;
        let currentPort = currentAddress?.port || null;
        proxyManager.stopAll();
        removePortFile(projectRoot);
        let gwDir = path.join(homedir(), '.local-gateway');
        try { unlinkSync(path.join(gwDir, 'gateway.pid')); } catch {}
        let logFile = path.join(gwDir, 'restart.log');
        let logFd = openSync(logFile, 'a');
        let restartCommand = [
          'sleep 2 && exec',
          JSON.stringify(process.execPath),
          JSON.stringify(backendScript),
          JSON.stringify(path.resolve(projectRoot)),
        ].join(' ');
        spawn('/bin/sh', ['-c', restartCommand], {
          detached: true,
          stdio: ['ignore', logFd, logFd],
          env: {
            ...process.env,
            PORTAL_BACKEND: '1',
            ...(currentPort ? { AGENT_PORTAL_PORT: String(currentPort) } : {}),
          },
        }).unref();
        setTimeout(() => process.exit(0), 300);
      }, 200);
    },

    'POST /api/mcp-call': async (req, res) => {
      try {
        let { serverName, method, params } = await parseBody(req);
        let refusal = await browserMcpCallRefusal({ serverName, method, params }, containmentContext());
        if (refusal) {
          console.error(`[mcp-call] refused: ${refusal}`);
          json(res, { error: refusal, refused: true }, 403);
          return;
        }
        if (!serverName || !method) {
          res.writeHead(400);
          res.end('Missing serverName or method');
          return;
        }
        let result = await proxyManager.requestFromChild(serverName, method, params || {});
        json(res, result);
      } catch (err) {
        json(res, { error: err.message }, 500);
      }
    },

    'POST /api/marketplace/install': async (req, res) => {
      try {
        let { name } = await parseBody(req);
        if (!name) throw new Error('Missing server name');
        let entry = findInRegistry(name);
        if (!entry) throw new Error(`"${name}" not found in registry`);
        proxyManager.addServer(name, { command: entry.command, args: entry.args });
        json(res, { ok: true, name, hot: true });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/marketplace/install-custom': async (req, res) => {
      try {
        let { name, command, args, env } = await parseBody(req);
        if (!name || !command) throw new Error('Missing name or command');
        let def = { command, args: args || [], ...(env ? { env } : {}) };
        proxyManager.addServer(name, def);
        json(res, { ok: true, name, hot: true });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/marketplace/remove': async (req, res) => {
      try {
        let { name } = await parseBody(req);
        if (!name) throw new Error('Missing server name');
        proxyManager.removeServer(name);
        json(res, { ok: true, name, hot: true });
      } catch (err) {
        json(res, { error: err.message }, 400);
      }
    },

    'POST /api/lint-file': async (req, res) => {
      try {
        let { filePath } = await parseBody(req);
        if (!filePath) {
          json(res, { error: 'Missing filePath' }, 400);
          return;
        }
        let context = containmentContext();
        let contained = await resolveContainedPath(filePath, {
          roots: knownProjectRoots(context),
          base: projectRoot,
        });
        if (!contained.ok) {
          json(res, { error: `filePath: ${contained.reason}`, refused: true }, 403);
          return;
        }
        let results = await lintFile(contained.path, { projectRoot: contained.root });
        json(res, results);
      } catch (err) {
        json(res, { error: err.message }, 500);
      }
    },

    'POST /api/adapter/run': async (req, res) => {
      try {
        let { type, prompt, cwd, model, timeout, reasoningEffort, serviceTier } = await parseBody(req, 10 * 1024 * 1024);
        if (!type || !prompt) {
          json(res, { error: 'Missing type or prompt' }, 400);
          return;
        }
        // Waits (no model calls) for a free adapter and host capacity, while the client stays connected.
        let clientGone = false;
        res.on('close', () => { clientGone = true; });
        let {
          adapter,
          refusal,
        } = await proxyManager.adapterPool?.acquireWhenAdmitted(type, {
          isCancelled: () => clientGone,
        }) ?? {};
        if (refusal?.terminal) {
          json(res, {
            error: refusal.message,
            routing: {
              refused: true,
              kind: 'provider',
              reason: refusal.reason,
              provider: type,
            },
          }, 403);
          return;
        }
        if (!adapter) {
          let error = refusal ? refusal.message : `Adapter ${type} is not available.`;
          let admission = refusal ? {
            notStarted: true,
            ...refusal,
          } : null;
          json(res, {
            error,
            admission,
          }, 503);
          return;
        }
        try {
          let result = await adapter.run({ prompt, cwd, model, timeout, reasoningEffort, serviceTier });
          json(res, result);
        } finally {
          proxyManager.adapterPool.release(adapter);
        }
      } catch (err) {
        if (err.routing) {
          json(res, {
            error: err.message,
            routing: err.routing,
          }, 403);
          return;
        }
        json(res, { error: err.message }, 500);
      }
    },
  };
}
