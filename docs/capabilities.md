# Workflow capabilities

A workflow step names a capability (`image.generate`, `speech.transcribe`, `vision.analyze`, `custom.<namespace>.<name>`), not a tool or a provider. The installation's capability policy decides which resource performs it. Agent Pool's invocation core admits the call through the host's operation leases and returns content-addressed artifact references with an invocation record. Domain rules stay in the workflow's skills.

This page covers the boundaries that are implemented and how to use them. The contract, resolver and invocation core are described in `packages/agent-pool-mcp/src/capabilities/README.md`.

## Policy and editor

- `agentPortal.capabilities` in `agent-portal.json` holds resources, credential references, custom contracts, extension descriptors and the route layers: global, project, workflow defaults and workflow step. The run layer comes from the caller.
- Selections take the most specific layer. Ceilings (`allow`, `maxCost`, `roles`, `effects`) only narrow. Pins are kept unless an override record replaces them. A paid resource needs its own authorization record.
- `roleGrants` names, per role, the capabilities it holds (`grant`) and the ones whose requests it may decide (`decide`). Only a role grant or a decided approval authorizes a capability.
- The Capabilities card of the resource editor edits the layers and the role grants. It previews each route with its sources and rejection reasons, and each role's grant: requested, granted and denied capabilities with source, reason, selected resource and isolation (`/api/settings/capabilities`). It also lists capability requests, where a person approves or rejects them, and the latest invocations. Resources, credentials and paid authorizations are edited in the file.

## Grants at task intake

At every intake (`src/node/team-memory/delegation-context.js`), the Portal resolves the task's capability grant beside its role, skills and context (`src/node/resource-policy/capability-grant.js`).

- Granted: the capabilities of the role's grant whose route resolves for the task. The intake caller passes `capability_request: { workflowId, stepId, capabilities }` with the delegation.
- The workflow (its defaults and step) and the request narrow the role grant: when either names capabilities, the grant keeps only those. Naming a capability, in a layer, a request or a prompt, never grants it. A named capability the role does not hold is denied as `not_role_granted` with the layer that named it.
- Global and project ceilings (`roles`, `allow`, `maxCost`, `effects`) apply to every entry. A read-only task gets read capabilities only.
- Each entry carries its source (`role` or `approval:<request>`), the selected resource and the isolation its operation profile gets (required, effective, or the reason it is blocked). Denied capabilities are listed with their reason.
- A delegated chat never holds more than the grant its delegating chat received.
- The grant is part of the task scope (`task-scope/v1`, field `capabilities`). The run preparation record keeps it (`runPreparations/<chatId>.capabilityGrant`) with a summary in `scope.capabilities`.
- Agent Pool binds the scope to the per-task secret on the server. The agent carries only the secret, so it can neither change the grant nor present another task's grant.
- A consultation of the task inherits the grant read-only.

Without `agentPortal.capabilities` no grant is made and the task scope is unchanged.

## The capability door on the MCP hub

The `capabilities` plugin (on by default; `plugins.capabilities.enabled: false` turns it off) registers an in-process server on the hub (`src/node/resource-policy/capability-hub.js`). Agents connected with their task secret see four tools:

- `capability_list`: what the task asked for, holds and was denied: for each capability its source, selected resource, isolation, input schema, cost ceiling and pin, or its denial reason. It also lists the task's requests. An unverified connection gets an empty list.
- `capability_invoke` `{ capability, input, request_id?, resource?, quality? }`: runs a granted capability and returns artifact references with their local paths, the state, the route summary and the queue and execution times. `request_id` makes a repeat return the first result.
- `capability_request` `{ capability, kind, reason, to_role? }`: proposes an `approval` (use the capability in this task) or a `reassignment` (give the work to a role that holds it).
- `capability_decide` `{ request_id, decision, note? }`: decides another task's request when the caller's role may decide that capability.

## Requests

An agent proposes; it never decides for itself. A request is decided by a person (the editor, or `POST /api/capabilities/requests/decide` from the local machine or a signed-in session, naming who decides) or by an agent whose role grant lists the capability under `decide`. The server refuses:

- `self_approval`: the requesting task, or a task with the same grant, decides;
- `delegated_decider`: a task delegated by the requesting task decides;
- `no_decide_authority`: the deciding role may not decide that capability;
- `outside_limits`: an approval the global, project or step limits would not allow for the task's role;
- `target_role_not_granted`: a reassignment to a role that does not hold the capability.

Refused attempts stay in the request. An approval adds the capability to that task's grant at its next invocation, under the limits of that moment. A reassignment is recorded for the delegation and adds nothing to the requesting task. Requests live in the ledger's `capability-requests/` folder; `GET /api/capabilities/requests` lists them.

The hub takes the caller's identity and grant from the connection's task secret (`callerRoute`), never from the arguments.

## Enforcement and refusals

Every call goes through Agent Pool's `invokeCapability`, which checks the grant before the contract, the route, any lease or any dispatch. These cases are refused as `permission_denied` and recorded with `error.details.reason`:

- `no_grant`: no verified task secret, an unknown or forged secret, or a task started without a grant;
- `not_granted`: the capability is outside the grant (for one denied at intake, with that reason);
- `forged_arguments`: arguments outside the tool contract, such as a claimed `grant`, `task_id` or scope;
- `run_layer_not_permitted`: run settings other than `resource` and `quality`;
- `grant_scope_mismatch`: another project, workflow or step than the grant.

The grant's resources and cost class become run-layer ceilings. A resource outside them is refused, and a later policy change cannot widen a running task's grant. Granted calls are admitted through operation leases (resource concurrency as exclusive keys) and keep queue and execution time apart. The record, each attempt and the lease history keep the isolation the run got. An in-process adapter runs in the Portal's own mode, so a profile that requires more is refused before the lease (`isolation_blocked`). In an isolated run, a process adapter whose child would leave isolation is not started. Records live in the ledger's `capability-invocations/` folder and artifacts in the artifact store, each manifest naming the invocations that produced it.

## Extensions

A capability that is not built in plugs in through a descriptor (`capability-extension/v1`) and an adapter, listed by absolute path in `agentPortal.capabilities.extensions`. The descriptor declares `custom.<id>.<name>` contracts, adapter modules and the sha256 of every shipped file. A changed file, a path outside the descriptor's folder or a shadowing adapter name skips the descriptor. Resources name the extension adapter like a built-in one. Example: `packages/agent-pool-mcp/examples/capability-extensions/clay-forest/`, an offline soundscape render from code.

## Demo

`node scripts/diagnostics/capability-grant-demo.js --port <free port> [--out <dir>]` runs on a synthetic isolated profile, without a model, a paid resource or network beyond loopback. It shows:

- intake for four roles under explicit role grants, with the capabilities each task named but does not hold denied;
- the hub's capability tools over MCP HTTP with the per-task secrets;
- two soundscape renders, one waiting in the host queue for the other;
- a deduplicated repeat;
- seven refusals before dispatch;
- an approval request refused when its own task decides it (hub and HTTP) and when a role without decide authority does, then approved by the deciding role and used;
- a person's approval refused outside the global limits, and a reassignment approved.

It exits non-zero if a check fails. With `--out`, it writes `trace.json` (intake grant rows, hub calls, requests, invocation records and leases with their isolation, artifact manifests, cue sheets) and the two rendered WAV files. Nothing is played.

`node scripts/diagnostics/resource-board-demo.js --port <free port>` starts an isolated Portal for the editor and the Resource Groups board: synthetic groups, role grants, two pending requests, two invocations and a partial host profile. Agent Pool is not started at first, so the board shows its error; `SIGUSR1` starts it, and `SIGUSR2` ends it so that the board's next request starts it again.

## Not covered

- An agent's own shell can run Agent Pool's capability CLI or a provider CLI directly. Grants govern the hub door only. Closing that path needs OS isolation (a sandbox profile).
- The board and the chat delegations do not yet send `capability_request`. Their tasks get their role's grant under the global and project limits.
- An approved reassignment is not yet carried out by the board: a person or the delegating chat starts the task for the other role.
- Resource and credential editing, paid authorization controls and run-layer priorities are deferred.
