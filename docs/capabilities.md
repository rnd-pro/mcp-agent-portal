# Workflow capabilities

A workflow step names a capability (`image.generate`, `speech.transcribe`, `vision.analyze`, `custom.<namespace>.<name>`), not a tool or a provider. The installation's capability policy decides which resource performs it. Agent Pool's invocation core admits the call through the host's operation leases and returns content-addressed artifact references with an invocation record. Domain rules stay in the workflow's skills.

This page covers the boundaries that are implemented and how to use them. The contract, resolver and invocation core are described in `packages/agent-pool-mcp/src/capabilities/README.md`.

## Policy and editor

- `agentPortal.capabilities` in `agent-portal.json` holds resources, credential references, custom contracts, extension descriptors and the route layers: global, project, workflow defaults and workflow step. The run layer comes from the caller.
- Selections take the most specific layer. Ceilings (`allow`, `maxCost`, `roles`, `effects`) only narrow. Pins are kept unless an override record replaces them. A paid resource needs its own authorization record.
- The Capabilities card of the resource editor edits the layers and previews each route with its sources and rejection reasons (`/api/settings/capabilities`). Resources, credentials and paid authorizations are edited in the file.

## Grants at task intake

At every intake (`src/node/team-memory/delegation-context.js`), the Portal resolves the task's capability grant beside its role, skills and context (`src/node/resource-policy/capability-grant.js`).

- Granted: each capability a layer of the task names, or the intake caller asks for, whose route resolves for the task's role. The intake caller passes `capability_request: { workflowId, stepId, capabilities }` with the delegation. The bare catalog grants nothing, and `*` entries set ceilings only.
- Denied capabilities are listed in the grant with their reason. A read-only task gets read capabilities only.
- A delegated chat never holds more than the grant its delegating chat received.
- The grant is part of the task scope (`task-scope/v1`, field `capabilities`). The run preparation record keeps it (`runPreparations/<chatId>.capabilityGrant`) with a summary in `scope.capabilities`.
- Agent Pool binds the scope to the per-task secret on the server. The agent carries only the secret, so it can neither change the grant nor present another task's grant.
- A consultation of the task inherits the grant read-only.

Without `agentPortal.capabilities` no grant is made and the task scope is unchanged.

## The capability door on the MCP hub

The `capabilities` plugin (on by default; `plugins.capabilities.enabled: false` turns it off) registers an in-process server on the hub (`src/node/resource-policy/capability-hub.js`). Agents connected with their task secret see two tools:

- `capability_list`: the capabilities of the caller's grant with their input schemas, allowed resources, cost ceiling and pin, and the denied ones with their reasons. An unverified connection gets an empty list.
- `capability_invoke` `{ capability, input, request_id?, resource?, quality? }`: runs a granted capability and returns artifact references with their local paths, the state, the route summary and the queue and execution times. `request_id` makes a repeat return the first result.

The hub takes the caller's identity and grant from the connection's task secret (`callerRoute`), never from the arguments.

## Enforcement and refusals

Every call goes through Agent Pool's `invokeCapability`, which checks the grant before the contract, the route, any lease or any dispatch. These cases are refused as `permission_denied` and recorded with `error.details.reason`:

- `no_grant`: no verified task secret, an unknown or forged secret, or a task started without a grant;
- `not_granted`: the capability is outside the grant (for one denied at intake, with that reason);
- `forged_arguments`: arguments outside the tool contract, such as a claimed `grant`, `task_id` or scope;
- `run_layer_not_permitted`: run settings other than `resource` and `quality`;
- `grant_scope_mismatch`: another project, workflow or step than the grant.

The grant's resources and cost class become run-layer ceilings. A resource outside them is refused, and a later policy change cannot widen a running task's grant. Granted calls are admitted through operation leases (resource concurrency as exclusive keys) and keep queue and execution time apart. In an isolated run, a process adapter whose child would leave isolation is not started. Records live in the ledger's `capability-invocations/` folder and artifacts in the artifact store, each manifest naming the invocations that produced it.

## Extensions

A capability that is not built in plugs in through a descriptor (`capability-extension/v1`) and an adapter, listed by absolute path in `agentPortal.capabilities.extensions`. The descriptor declares `custom.<id>.<name>` contracts, adapter modules and the sha256 of every shipped file. A changed file, a path outside the descriptor's folder or a shadowing adapter name skips the descriptor. Resources name the extension adapter like a built-in one. Example: `packages/agent-pool-mcp/examples/capability-extensions/clay-forest/`, an offline soundscape render from code.

## Demo

`node scripts/diagnostics/capability-grant-demo.js --port <free port> [--out <dir>]` runs on a synthetic isolated profile, without a model, a paid resource or network beyond loopback. It shows:

- intake for two tasks;
- the hub's capability tools over MCP HTTP with the per-task secrets;
- two soundscape renders, one waiting in the host queue for the other;
- a deduplicated repeat;
- seven refusals before dispatch.

It exits non-zero if a check fails. With `--out`, it writes `trace.json` (intake grants, hub calls, invocation records, leases, artifact manifests, cue sheets) and the two rendered WAV files. Nothing is played.

## Not covered

- An agent's own shell can run Agent Pool's capability CLI or a provider CLI directly. Grants govern the hub door only. Closing that path needs OS isolation (a sandbox profile).
- The board and the chat delegations do not yet send `capability_request`. Their tasks are granted what the global and project layers name for their role.
- The editor does not show grants or invocation records yet. Resource and credential editing, paid authorization controls and run-layer priorities are deferred.
