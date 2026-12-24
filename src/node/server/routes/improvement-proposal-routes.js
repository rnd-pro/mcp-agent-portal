import { hasPageHeaders } from '../network-auth.js';
import { markVerdict } from '../caller-verdict.js';
import { json, parseBody } from './http.js';

/**
 * Routes of the permanent discussion card's items, part of the workflow board routes.
 * @param {object} board
 * @param {() => Record<string, any>} board.resolveService
 * @param {(req: import('node:http').IncomingMessage) => {principal: {kind: string}}} board.mutationContext
 * @returns {Record<string, Function>}
 */
export function createImprovementProposalRoutes({ resolveService, mutationContext }) {
  let service = () => resolveService().improvementProposals;

  // An owner decision comes from a person's session and from the Portal page: a request without any browser origin
  // (a command line or an agent's script on this machine) is refused, although it has the local owner's address.
  let ownerDecision = decide => async (req, res) => {
    let context = mutationContext(req);
    if (context.principal.kind !== 'human' || !hasPageHeaders(req)) {
      return json(res, { ok: false, error: 'Owner session required.' }, 403);
    }
    try {
      let result = await decide(await parseBody(req), context);
      markVerdict(res, result);
      json(res, { ok: true, ...result });
    } catch (error) {
      json(res, { ok: false, error: error.message }, 400);
    }
  };

  return {
    'GET /api/workflow-board/proposals': (req, res) => {
      try {
        json(res, { ok: true, ...service().list(mutationContext(req), {
          since: Number(new URL(req.url, 'http://localhost').searchParams.get('since')) || 0,
        }) });
      } catch (error) {
        json(res, { ok: false, error: error.message }, 400);
      }
    },

    // A refused item answers with its code and its current text, so the view can show what changed.
    'POST /api/workflow-board/proposals/approve': ownerDecision((body, context) => {
      if (!Array.isArray(body.items) || !body.items.length) throw new Error('Choose the proposals to approve.');
      return service().approve(body, context);
    }),

    'POST /api/workflow-board/proposals/decide': ownerDecision((body, context) => ({
      results: [
        {
          id: body.id,
          ...service().decide(body, context),
        },
      ],
    })),
  };
}
