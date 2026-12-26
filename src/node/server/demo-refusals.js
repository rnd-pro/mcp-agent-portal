// Paths the public demo refuses. The interface theme actions and files are refused with the MCP and Anthropic gateway
// paths: a demo visitor must not install or select a local theme. The theme list itself answers empty (demo-mode.js).
const DEMO_REFUSED_PREFIXES = ['/anthropic/', '/api/interface-themes/', '/interface-themes/'];

/**
 * @param {string} pathname
 * @param {(pathname: string) => boolean} isMcpHttpPath
 * @returns {boolean}
 */
export function isDemoRefusedPath(pathname, isMcpHttpPath) {
  return isMcpHttpPath(pathname) || DEMO_REFUSED_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}
