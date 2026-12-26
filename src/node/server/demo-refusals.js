// Paths the public demo refuses. The interface theme routes are refused with the MCP and Anthropic gateway paths:
// a demo visitor must not install or select a local theme.
const DEMO_REFUSED_PREFIXES = ['/anthropic/', '/api/interface-themes', '/interface-themes/'];

/**
 * @param {string} pathname
 * @param {(pathname: string) => boolean} isMcpHttpPath
 * @returns {boolean}
 */
export function isDemoRefusedPath(pathname, isMcpHttpPath) {
  return isMcpHttpPath(pathname) || DEMO_REFUSED_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}
