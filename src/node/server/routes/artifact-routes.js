import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { createArtifactIndex } from '../../artifacts/artifact-index.js';
import { getStateGraph } from '../../state-graph.js';
import { HIDDEN } from '../../preview-publication/preview-content.js';
import { isSecretPath } from '../../workflow-commit-policy.js';
import { isLocalRequest } from '../network-auth.js';
import { isPathInside, resolveContainedPath, resolveProjectDir } from '../project-containment.js';
import { imageType, sendFile } from './file-response.js';
import { json } from './http.js';

const MAX_IMAGE_BYTES = 64 * 1024 * 1024;

/**
 * Results of agent tasks and images of a project, for a person at this Portal: the loopback owner or a verified
 * network session.
 * @param {{ projectRoot?: string, stateGraph?: any, networkAuth?: any }} ctx
 * @returns {Record<string, (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>>}
 */
export function createArtifactRoutes(ctx = {}) {
  let context = () => ({
    stateGraph: ctx.stateGraph ?? getStateGraph(),
    projectRoot: ctx.projectRoot ?? process.cwd(),
  });

  /**
   * @param {(params: URLSearchParams, res: import('node:http').ServerResponse, req: import('node:http').IncomingMessage) => Promise<void>} handler
   */
  let forPerson = handler => async (req, res) => {
    if (!isLocalRequest(req) && !ctx.networkAuth?.isAuthorized?.(req)) {
      json(res, { ok: false, error: 'Only a person at this Portal can open results.' }, 403);
      return;
    }
    try {
      await handler(new URL(req.url, 'http://localhost').searchParams, res, req);
    } catch (error) {
      json(res, { ok: false, error: error.message }, 400);
    }
  };

  let notFound = res => json(res, { ok: false, error: 'Not found.' }, 404);

  async function projectImage(params) {
    let { stateGraph, projectRoot } = context();
    let root = resolveProjectDir(params.get('projectId'), { stateGraph, projectRoot });
    // An image named in a Markdown file is addressed from the folder of that file: `docs/../images/a.png`.
    let requested = path.posix.normalize(params.get('path') || '');
    let place = await resolveContainedPath(requested, { roots: [root], base: root });
    if (!place.ok || !isPathInside(place.root, place.path)) return null;
    let name = place.path.slice(place.root.length + 1);
    if (!imageType(name) || HIDDEN.test(name) || isSecretPath(name)) return null;
    let stat = await fs.stat(place.path).catch(() => null);
    if (!stat?.isFile() || stat.size > MAX_IMAGE_BYTES) return null;
    return { name: name.split('/').at(-1), bytes: await fs.readFile(place.path) };
  }

  return {
    'GET /api/artifacts': forPerson(async (params, res, req) => {
      let artifacts = await createArtifactIndex(context()).list({
        projectId: params.get('projectId'),
        cardId: params.get('cardId'),
      });
      let etag = `"${crypto.createHash('sha256').update(JSON.stringify(artifacts)).digest('base64url')}"`;
      res.setHeader('ETag', etag);
      if (req.headers['if-none-match'] !== etag) return json(res, { ok: true, artifacts });
      res.writeHead(304);
      res.end();
    }),
    'GET /api/artifacts/content': forPerson(async (params, res) => {
      let file = await createArtifactIndex(context()).read({
        cardId: params.get('cardId') ?? '',
        id: params.get('id') ?? '',
      });
      if (!file) return notFound(res);
      sendFile(res, { ...file, download: params.has('download') });
    }),
    'GET /api/image': forPerson(async (params, res) => {
      let file = await projectImage(params);
      if (!file) return notFound(res);
      sendFile(res, file);
    }),
  };
}
