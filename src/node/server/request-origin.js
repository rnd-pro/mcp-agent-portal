import os from 'node:os';

import { isLocalRequest } from './network-auth.js';

const SAFE_METHODS = new Set([
  'GET',
  'HEAD',
  'OPTIONS',
]);
const BROWSER_OWN_SITE = new Set([
  'same-origin',
  'none',
]);
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;

/** Env list of extra host names (reverse proxies, machine aliases) the portal answers to. */
export const ALLOWED_HOSTS_ENV = 'AGENT_PORTAL_ALLOWED_HOSTS';

/** @param {string} hostname */
function bareHostname(hostname) {
  return String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
}

/** @param {string} hostname */
export function isLoopbackHostname(hostname) {
  let name = bareHostname(hostname);
  return name === 'localhost'
    || name.endsWith('.localhost')
    || name === '::1'
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name);
}

/** An IP literal cannot be rebound by DNS. @param {string} hostname */
function isIpLiteral(hostname) {
  let name = bareHostname(hostname);
  return IPV4_RE.test(name) || name.includes(':');
}

/** @param {string|undefined} hostHeader */
function hostnameOfHost(hostHeader) {
  try {
    return bareHostname(new URL(`http://${hostHeader}`).hostname);
  } catch {
    return '';
  }
}

/**
 * Cross-site protection for the portal's HTTP and WebSocket surface.
 *
 * - A request with an `Origin` may change state or open a WebSocket only from a trusted origin: a loopback
 *   host (`localhost`, `*.localhost`, `127.x`, `::1`, any port), the desktop shell (`tauri:`), a host listed
 *   in AGENT_PORTAL_ALLOWED_HOSTS, or the portal's own address when that is an IP literal (LAN access).
 * - A request without `Origin` comes from a non-browser client (CLI, MCP, agents) and is allowed, unless the
 *   browser marks it cross-site in `Sec-Fetch-Site`.
 * - CORS answers name the trusted origin instead of `*`, so foreign pages cannot read responses.
 * - A local request addressed to an unknown DNS name is refused, so DNS rebinding cannot turn a foreign site
 *   into a same-origin page of the portal.
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {boolean} [options.publicHost] the portal is served under its own public host (demo mode)
 */
export function createRequestGuard({ env = process.env, publicHost = false } = {}) {
  let listedHosts = new Set(String(env[ALLOWED_HOSTS_ENV] || '').split(',').map(bareHostname).filter(Boolean));
  let machine = bareHostname(os.hostname()).replace(/\.local$/, '');
  let machineHosts = new Set(machine ? [
    machine,
    `${machine}.local`,
  ] : []);
  let allowedHosts = new Set([
    ...listedHosts,
    ...machineHosts,
  ]);

  /** @param {string} hostname */
  function trustedHostname(hostname) {
    return isLoopbackHostname(hostname) || allowedHosts.has(bareHostname(hostname));
  }

  /**
   * @param {string|undefined} origin
   * @param {string|undefined} hostHeader
   */
  function isTrustedOrigin(origin, hostHeader) {
    if (!origin || origin === 'null') return false;
    let url;
    try {
      url = new URL(origin);
    } catch {
      return false;
    }
    if (url.protocol === 'tauri:') return true;
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (trustedHostname(url.hostname)) return true;
    return url.host === hostHeader && (isIpLiteral(url.hostname) || publicHost);
  }

  return {
    isTrustedOrigin,

    /** @param {string} method */
    changesState(method) {
      return !SAFE_METHODS.has(String(method || '').toUpperCase());
    },

    /**
     * @param {import('node:http').IncomingMessage} req
     * @returns {string|null} refusal reason, null when the Host header is acceptable
     */
    hostRefusal(req) {
      if (publicHost || !isLocalRequest(req)) return null;
      let hostname = hostnameOfHost(req.headers.host);
      if (!hostname || isIpLiteral(hostname) || trustedHostname(hostname)) return null;
      return `host ${hostname} is not served here; add it to ${ALLOWED_HOSTS_ENV} if it is yours`;
    },

    /**
     * @param {import('node:http').IncomingMessage} req
     * @param {{ sameOriginOnly?: boolean }} [options] for secrets: the browser must call from the portal's own page
     * @returns {string|null} refusal reason, null when allowed
     */
    crossSiteRefusal(req, { sameOriginOnly = false } = {}) {
      let site = req.headers['sec-fetch-site'];
      if (sameOriginOnly && site) return BROWSER_OWN_SITE.has(String(site)) ? null : 'same-origin request required';
      let origin = req.headers.origin;
      if (origin !== undefined) return isTrustedOrigin(String(origin), req.headers.host) ? null : 'cross-site request refused';
      if (site && !BROWSER_OWN_SITE.has(String(site))) return 'cross-site request refused';
      return null;
    },

    /**
     * Server-side authorization of a browser request that changes state or opens a WebSocket: only the
     * portal's own page may send it. A trusted origin is not enough, because a page that another local
     * server (an agent's preview, a dev server) serves on a different port shares the loopback host name.
     * - no `Origin`: a non-browser client (CLI, MCP, agents), unless the browser marks it cross-site;
     * - `Sec-Fetch-Site: same-origin`: the browser itself attests the portal's own page (also behind the
     *   local host proxy, which rewrites Host);
     * - the desktop shell (`tauri:`), a host listed in AGENT_PORTAL_ALLOWED_HOSTS, the portal's own IP;
     * - a loopback or machine host name only on the port this request arrived at.
     * @param {import('node:http').IncomingMessage} req
     * @returns {string|null} refusal reason, null when allowed
     */
    ownPageRefusal(req) {
      let origin = req.headers.origin;
      let site = req.headers['sec-fetch-site'];
      if (origin === undefined) {
        return site && !BROWSER_OWN_SITE.has(String(site)) ? 'cross-site request refused' : null;
      }
      if (!isTrustedOrigin(String(origin), req.headers.host)) return 'cross-site request refused';
      if (site === 'same-origin') return null;
      let url = new URL(String(origin));
      let hostname = bareHostname(url.hostname);
      let sharedHostName = isLoopbackHostname(hostname) || (machineHosts.has(hostname) && !listedHosts.has(hostname));
      if (url.protocol === 'tauri:' || !sharedHostName) return null;
      let originPort = url.port || (url.protocol === 'https:' ? '443' : '80');
      return originPort === String(req.socket?.localPort) ? null : 'request from another local page refused';
    },

    /**
     * CORS headers for a trusted origin, or null.
     * @param {import('node:http').IncomingMessage} req
     * @returns {Record<string, string>|null}
     */
    corsHeaders(req) {
      let origin = req.headers.origin;
      if (!isTrustedOrigin(origin, req.headers.host)) return null;
      return {
        'Access-Control-Allow-Origin': String(origin),
        Vary: 'Origin',
      };
    },
  };
}
