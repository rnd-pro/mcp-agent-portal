# app.js

## Notes
- Main browser entrypoint for Agent Portal: wiring only.
- Registers panels, quick-open, project tabs, the monitor sockets and the project runtime API, then starts routing.
- `explorer-context.js` holds the Explorer state, event bus and `api()`, the browser-side endpoint adapter that resolves relative paths against the active project before calling project-graph tools. Panels import it, never app.js.
- `workspace-router.js` routes the hash: it activates the project workspace, switches the project data and keeps the topbar path. A global tool route that carries a project is rewritten to Home before other hashchange listeners read it.

## Follow-ups
- Keep endpoint mapping in sync with project-graph tool contracts.

## Decisions
- Browser panels call `api(endpoint, params)` instead of calling MCP tools directly.
- Layout and UI preferences persist through `common/ui-state.js`.
