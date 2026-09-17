# AGENTS.md — agent-portal

## Project Identity

- **Layer**: agent host and orchestration shell.
- **Ownership**: chat shell, board policy, model routing, auth, storage, transport, deployment, and operational workflows.

## Boundary Rules

- BLOCK: copying reusable UI, graph, execution, or protocol primitives into portal-specific code.
- BLOCK: importing implementation details from sibling packages instead of public exports.
- REQUIRE: preserve package boundaries for `agent-pool-mcp`, `project-graph-mcp`, `symbiote-ui`, `symbiote-workspace`, and `symbiote-engine`.
- REQUIRE: keep private memory, secrets, tokens, and session data out of tracked public files.
