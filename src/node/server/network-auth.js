import crypto from 'node:crypto';
import { renderNetworkApprovalPage } from 'symbiote-ui/display/network-approval-page';
import { json, parseBody } from './routes/http.js';
import { createRequestGuard } from './request-origin.js';

const COOKIE_NAME = 'ap_lan_session';
const PENDING_TTL_MS = 5 * 60 * 1000;

function now() {
  return Date.now();
}

export function isLocalRequest(req) {
  let address = req.socket?.remoteAddress || '';
  return address === '127.0.0.1'
    || address === '::1'
    || address === '::ffff:127.0.0.1'
    || address === 'localhost';
}

let pageGuard = null;

const approvedNetworkRequests = new WeakSet();

/**
 * A request whose session cookie a network-auth controller accepted in this process: the person approved this
 * browser on the portal. Set only by the controller, never from the request payload.
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function isApprovedNetworkRequest(req) {
  return Boolean(req) && approvedNetworkRequests.has(req);
}

/**
 * Refusal for a request that acts for the person at this machine and must come from the portal's own page.
 * @param {import('node:http').IncomingMessage} req
 * @returns {string|null} refusal reason, null when allowed
 */
export function pageSameOriginRefusal(req) {
  pageGuard ||= createRequestGuard();
  return pageGuard.crossSiteRefusal(req, { sameOriginOnly: true });
}

/**
 * A request that acts for the person at this machine (their Google account, a native dialog, a stored credential)
 * must come from this machine and from the portal's own page: a cross-site page in the same browser could otherwise
 * trigger it. The local host proxy rewrites Host, so the check relies on the browser's Sec-Fetch-Site, else on a
 * trusted Origin.
 * @param {import('node:http').IncomingMessage} req
 * @returns {string|null} refusal reason, null when allowed
 */
export function localPageRefusal(req) {
  if (!isLocalRequest(req)) return 'loopback client required';
  // Created on first use: request-origin.js imports this module.
  pageGuard ||= createRequestGuard();
  return pageGuard.crossSiteRefusal(req, { sameOriginOnly: true });
}

/**
 * `localPageRefusal` for a write that carries a JSON body.
 * @param {import('node:http').IncomingMessage} req
 * @returns {string|null} refusal reason, null when allowed
 */
export function localPageWriteRefusal(req) {
  if (!isLocalRequest(req)) return 'loopback client required';
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) return 'JSON body required';
  return localPageRefusal(req);
}

/**
 * Whether a request carries the headers a browser adds for a page. An agent's script or a command line on this
 * machine has the local owner's address too, but sends neither header unless it forges one.
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function hasPageHeaders(req) {
  return Boolean(req.headers.origin || req.headers['sec-fetch-site']);
}

function parseCookies(header = '') {
  let cookies = new Map();
  for (let part of String(header).split(';')) {
    let [name, ...rest] = part.trim().split('=');
    if (!name) continue;
    cookies.set(name, decodeURIComponent(rest.join('=')));
  }
  return cookies;
}

function requestIdentity(req) {
  return {
    address: req.socket?.remoteAddress || '',
    userAgent: String(req.headers['user-agent'] || '').slice(0, 180),
    host: String(req.headers.host || ''),
  };
}

function serializePublicRequest(item) {
  return {
    id: item.id,
    address: item.address,
    userAgent: item.userAgent,
    host: item.host,
    createdAt: item.createdAt,
    approvedAt: item.approvedAt || null,
    rejectedAt: item.rejectedAt || null,
  };
}

function renderPendingPage(item) {
  return renderNetworkApprovalPage({
    requestId: item.id,
    address: item.address,
    text: {
      title: 'Agent Portal Network Approval',
      message: 'This network browser must be approved from an already authorized local Agent Portal browser.',
      approvedStatus: 'Approved. Opening Agent Portal...',
    },
  });
}

function normalizePublicPaths(value) {
  let raw = Array.isArray(value) ? value : String(value || '').split(',');
  return raw
    .map((item) => String(item).trim())
    .filter((item) => item.startsWith('/'));
}

function isPublicPath(pathname, publicPaths) {
  return publicPaths.some((item) => {
    if (item.endsWith('/*')) return pathname.startsWith(item.slice(0, -1));
    if (item.endsWith('/')) return pathname.startsWith(item);
    return pathname === item;
  });
}

export function createNetworkAuthController(options = {}) {
  let publicPaths = normalizePublicPaths(options.publicPaths || process.env.AGENT_PORTAL_NETWORK_AUTH_PUBLIC_PATHS);
  let pending = new Map();
  let sessions = new Map();

  function cleanup() {
    let cutoff = now() - PENDING_TTL_MS;
    for (let [id, item] of pending) {
      if (item.createdAt < cutoff || item.rejectedAt) pending.delete(id);
    }
  }

  function createPending(req) {
    cleanup();
    let identity = requestIdentity(req);
    for (let item of pending.values()) {
      if (!item.approvedAt && !item.rejectedAt && item.address === identity.address && item.userAgent === identity.userAgent) {
        return item;
      }
    }
    let item = {
      id: crypto.randomUUID(),
      createdAt: now(),
      ...identity,
    };
    pending.set(item.id, item);
    return item;
  }

  function identityFor(req) {
    if (isLocalRequest(req)) return 'local';
    try {
      let token = parseCookies(req.headers.cookie).get(COOKIE_NAME);
      let id = sessions.get(token)?.id ?? null;
      if (id) approvedNetworkRequests.add(req);
      return id;
    } catch {
      return null;
    }
  }

  function isAuthorized(req) {
    return Boolean(identityFor(req));
  }

  function requireNetworkAuthorization(req, res) {
    if (isAuthorized(req)) return true;
    let url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname === '/api/network-auth/wait') return true;
    if (isPublicPath(url.pathname, publicPaths)) return true;
    let item = createPending(req);
    if (url.pathname.startsWith('/api/')) {
      json(res, { error: 'network approval required', request: serializePublicRequest(item) }, 401);
      return false;
    }
    res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(renderPendingPage(item));
    return false;
  }

  function hasAuthorizedUpgrade(req) {
    return isAuthorized(req);
  }

  function approve(id) {
    cleanup();
    let item = pending.get(id);
    if (!item || item.rejectedAt) return null;
    if (item.approvedAt) return serializePublicRequest(item);
    item.approvedAt = now();
    item.sessionToken = crypto.randomBytes(24).toString('base64url');
    sessions.set(item.sessionToken, serializePublicRequest(item));
    return serializePublicRequest(item);
  }

  function reject(id) {
    // Approved sessions outlive the short polling window of the approval page.
    let item = pending.get(id);
    for (let [token, session] of sessions) {
      if (session.id !== id) continue;
      sessions.delete(token);
      item ??= session;
    }
    if (!item) return null;
    item.rejectedAt = now();
    return serializePublicRequest(item);
  }

  function listPending() {
    cleanup();
    return Array.from(pending.values())
      .filter((item) => !item.approvedAt && !item.rejectedAt)
      .map(serializePublicRequest);
  }

  async function handleWait(req, res) {
    let url = new URL(req.url || '/', 'http://localhost');
    let id = url.searchParams.get('id');
    let item = id ? pending.get(id) : null;
    if (!item) {
      json(res, { ok: false, missing: true }, 404);
      return;
    }
    if (item.rejectedAt) {
      json(res, { ok: false, rejected: true });
      return;
    }
    if (!item.approvedAt || !item.sessionToken) {
      json(res, { ok: false, pending: true });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': `${COOKIE_NAME}=${encodeURIComponent(item.sessionToken)}; Path=/; SameSite=Lax`,
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ ok: true }));
  }

  function routes() {
    return {
      'GET /api/network-auth/pending': (req, res) => {
        if (!isLocalRequest(req)) {
          json(res, { error: 'local approval browser required' }, 403);
          return;
        }
        json(res, { pending: listPending() });
      },
      'POST /api/network-auth/approve': async (req, res) => {
        if (!isLocalRequest(req)) {
          json(res, { error: 'local approval browser required' }, 403);
          return;
        }
        let { id } = await parseBody(req);
        let request = approve(id);
        json(res, request ? { ok: true, request } : { error: 'request not found' }, request ? 200 : 404);
      },
      'POST /api/network-auth/reject': async (req, res) => {
        if (!isLocalRequest(req)) {
          json(res, { error: 'local approval browser required' }, 403);
          return;
        }
        let { id } = await parseBody(req);
        let request = reject(id);
        json(res, request ? { ok: true, request } : { error: 'request not found' }, request ? 200 : 404);
      },
      'GET /api/network-auth/wait': handleWait,
    };
  }

  return {
    approve,
    hasAuthorizedUpgrade,
    identityFor,
    isAuthorized,
    listPending,
    reject,
    requireNetworkAuthorization,
    routes,
  };
}
