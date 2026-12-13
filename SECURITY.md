# Security

Do not publish credentials, private repository URLs, local machine paths, agent session logs, cookies, bearer tokens, local gateway state, or private coordination artifacts.

If a security issue is found, report it through the repository maintainers instead of opening a public issue with exploit details.

Package artifacts must not include private memory files, local configs, temporary audits, session data, or local dashboard state.

## Local server and browser pages

The portal server listens on this machine (and on the LAN only when enabled). Browser pages from other sites can reach it, so the server applies one policy to every route (src/node/server/request-origin.js):

- A request that changes state, and every WebSocket, is accepted from a browser only from the portal's own page: `Sec-Fetch-Site: same-origin`, or an `Origin` on a loopback or machine host name with the port the portal listens on, the desktop shell (`tauri:`), the portal's own address when it is an IP literal (LAN access), or a host listed in `AGENT_PORTAL_ALLOWED_HOSTS` (comma-separated). A page that another local server serves on a different port is refused. Requests without `Origin` (CLI, MCP clients, agents) are accepted unless the browser marks them cross-site.
- The MCP endpoint `/mcp` also accepts trusted loopback tools (an MCP inspector page); tool calls from a browser origin there, and every call through `POST /api/mcp-call`, are limited to the browser allow-list (src/node/server/browser-tool-policy.js): read tools and the actions the Portal UI offers. Project Graph tools that write source files, documentation or settings are not on it. The IDE and remote-server channels (`/mcp-ws`, `/ws/client`) refuse browser pages.
- A path in a request (tool path arguments, `POST /api/lint-file`) must resolve, after symbolic links, inside a registered project root; `..` segments and percent-encoded separators are refused (src/node/server/project-containment.js). Unrouted `/api/` requests are forwarded to backend servers only as reads.
- CORS answers name the trusted origin, never `*`; preflights from other origins are refused.
- A local request addressed to an unknown host name is refused (DNS rebinding). Add reverse-proxy or alias names to `AGENT_PORTAL_ALLOWED_HOSTS`. The public demo mode serves its own host.
- Secret writes (model pool provider keys) additionally require the portal's own page (`Sec-Fetch-Site: same-origin`) and a loopback client.
