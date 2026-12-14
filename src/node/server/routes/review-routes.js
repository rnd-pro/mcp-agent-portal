import { getStateGraph } from '../../state-graph.js';
import { getWorkflowBoardService } from '../../workflow-board-service.js';
import { createWorkspaceReviewPublisher } from '../../review/review-publication.js';
import { createReviewService } from '../../review/review-service.js';
import { isLocalRequest } from '../network-auth.js';
import { derivePrincipal } from '../principal.js';
import { json, parseBody } from './http.js';

const STATUS_BY_CODE = {
  invalid: 400,
  forbidden: 403,
  not_found: 404,
  not_delivered: 409,
};

/**
 * Review sets of agent tasks (plan P2). Every route needs a person: the loopback owner or a verified network session
 * (a public demo host has neither). The person's identity also signs the card reply of a submit.
 * @param {{ projectRoot?: string, proxyManager?: any, stateGraph?: any, networkAuth?: any, reviewService?: any }} ctx
 * @returns {Record<string, (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>>}
 */
export function createReviewRoutes(ctx = {}) {
  let service = null;
  let resolveService = () => {
    if (ctx.reviewService) return ctx.reviewService;
    let stateGraph = ctx.stateGraph ?? ctx.proxyManager?.stateGraph ?? getStateGraph();
    let projectRoot = ctx.projectRoot ?? ctx.proxyManager?.projectRoot;
    service ??= createReviewService({
      stateGraph,
      projectRoot,
      board: getWorkflowBoardService(ctx.proxyManager, {
        stateGraph,
        projectRoot,
      }),
      publisher: createWorkspaceReviewPublisher(),
    });
    return service;
  };

  let principalOf = (req) => {
    if (isLocalRequest(req)) return derivePrincipal({ channel: 'loopback' });
    if (ctx.networkAuth?.isAuthorized?.(req)) return derivePrincipal({ channel: 'http-session', human: true, label: 'human' });
    return derivePrincipal({ channel: 'unknown' });
  };

  let personOf = (req) => {
    let principal = principalOf(req);
    if (principal.kind !== 'human') throw Object.assign(new Error('Only a person at this Portal can open a review.'), { code: 'forbidden' });
    return principal;
  };

  let fail = (res, error) => json(res, {
    ok: false,
    error: error.message,
    code: error.code ?? 'invalid',
  }, STATUS_BY_CODE[error.code] ?? 400);

  /**
   * @param {(params: URLSearchParams) => Promise<any>|any} handler
   */
  let read = (handler) => async (req, res) => {
    try {
      personOf(req);
      let url = new URL(req.url, 'http://localhost');
      json(res, {
        ok: true,
        result: await handler(url.searchParams),
      });
    } catch (error) {
      fail(res, error);
    }
  };

  /**
   * @param {(body: any, context: { principal: object, proxyManager: any }) => Promise<any>|any} handler
   */
  let change = (handler) => async (req, res) => {
    try {
      let principal = personOf(req);
      let body = await parseBody(req, 256 * 1024);
      json(res, {
        ok: true,
        result: await handler(body ?? {}, {
          principal,
          proxyManager: ctx.proxyManager,
        }),
      });
    } catch (error) {
      fail(res, error);
    }
  };

  return {
    'GET /api/review/sets': read((params) => resolveService().listSets({ cardId: params.get('cardId') })),
    'GET /api/review/set': read((params) => resolveService().describe(params.get('id'))),
    'GET /api/review/diff': read((params) => resolveService().readDiff(params.get('id'), {
      entry: params.get('entry'),
      path: params.get('path'),
      commit: params.get('commit'),
    })),
    'POST /api/review/sets': change((body) => (body.cardId
      ? resolveService().openForCard({ cardId: String(body.cardId) })
      : resolveService().createManual({
        projectId: body.projectId ?? null,
        base: body.base,
        head: body.head,
        title: body.title,
      }))),
    'POST /api/review/commit': change((body) => resolveService().setCommitIncluded(body.id, body)),
    'POST /api/review/head': change((body) => resolveService().setHead(body.id, body)),
    'POST /api/review/viewed': change((body) => resolveService().setViewed(body.id, body)),
    'POST /api/review/comment': change((body, context) => resolveService().addComment(body.id, body, context)),
    'POST /api/review/comment/resolve': change((body) => resolveService().resolveComment(body.id, body)),
    'POST /api/review/comment/remove': change((body) => resolveService().removeComment(body.id, body)),
    'POST /api/review/preview': change((body) => resolveService().previewRound(body.id, body)),
    'POST /api/review/submit': change((body, context) => resolveService().submitRound(body.id, body, context)),
    'POST /api/review/retry': change((body) => resolveService().retryPublication(body.id, body)),
  };
}
