# Contributing

`mcp-agent-portal` is an MCP control plane for tool aggregation, project tabs, agent chat, workflows, and browser-based operations.

Keep changes close to the owning area:

- MCP startup and package entrypoints: `index.js`, `bin/`, and `src/node/server/`
- Dashboard UI and browser behavior: `src/`, `demo/`, and `scripts/build-web.js`
- Reusable packages inside the workspace: `packages/`
- Public docs: `README.md` and `ARCHITECTURE.md`

Before opening a change, run the relevant checks:

```sh
npm test
npm run test:audit
```

`npm run test:gate` runs the test sets your changes need, waits for free host capacity, and keeps counts, failures and logs. A complete pass of the same committed content is not run again. `npm run test:gate -- fast <files>` runs single test files, `-- show last` prints the last result, `-- --help` lists the rest.

`npm run test:audit` includes `npm run types`, which type-checks `web/` through `jsconfig.json` (TypeScript runs through npx, it is not a dependency) and compares the errors with `scripts/web-types-baseline.json`. New errors fail the check. After fixing errors, lower the baseline with `npm run types -- --update` and commit it.

Do not commit private coordination files, local gateway state, credentials, local paths, session logs, generated package tarballs, or temporary audits.
