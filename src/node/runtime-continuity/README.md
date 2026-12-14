# Runtime continuity

How a Portal backend is replaced by a staged release without losing or repeating work.

## Generations

- Every backend start claims the next generation of its state directory (`runtime-continuity/generation.json`): build identity (commit, version, state schema, release folder) and its process identity (PID, start time, name).
- `/api/health` (`runtime`), the port file and `/api/runtime/continuity` report that identity.
- The generation fence refuses tracker row writes of an older generation, so a backend that is still finishing a poll never writes beside its successor.

## Load without false loss

A task the previous backend left running is decided in this order, and only then marked lost:

1. the Agent Pool result store: a finished result is adopted;
2. the agent process identity in the slot ledger: a live agent keeps the task running, and it is checked again until it ends;
3. the checkpoint the run guard recorded: the task is suspended and its session resumes.

## Activation

- The owner activates the release a card carries (`metadata.runtimeCandidate`) through the owner controls (`activate_runtime`). Only a person holds `runtime:activate`. The command is bound to the candidate commit, the snapshot id of its preview and the card revision.
- The running generation drains: admission and tracker intake hold, running agents stop at their next tool call (Agent Pool `suspend_task`), and board runs are queued again for resume. A drain that misses its deadline cancels the activation and kills nothing.
- After the snapshot, a detached one-shot activator (`activator.js`, not a daemon) stops the old generation by process identity, starts the candidate and waits for its health gate. If the gate fails, it starts the previous release again. Every phase is written durably to `runtime-continuity/activations/<id>.json`.

## Offline rollback

With Portal down, start a release again from a shell:

```sh
node <release>/src/node/runtime-continuity/activator.js --state-dir <state dir> --rollback [--release-dir <release>] [--port <port>] [--project-root <dir>]
```

Without `--release-dir` it starts the previous release of the latest activation.

## Limits

- Only Claude Code runs have the checkpoint hook; other runners finish or reach the drain deadline.
- The chat transcript of an adopted result is not replayed into its chat.
- A separate settings profile has its own installation pin. Keep a test profile off the live tracker source.
