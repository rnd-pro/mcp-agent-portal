# Workspace lifecycle

Managed, disposable workspaces under `<projectsRoot>/.agent-workspaces/` (`worktrees/<project-id>/<task-id>/`, `previews/`, `artifacts/`, `cache/`, `trash/`), their read-only inventory and a guarded cleanup.

- `layout.js`: the managed folder, identifier validation, per-host and per-executor root overrides, nested-root refusal.
- `settings.js`: the `workspaceLifecycle` Portal setting (paths, numbers and one switch only; unknown keys are refused so a credential cannot be stored).
- `worktree.js`: the checked path for a new worktree, for those made here and for [card copies](../../../docs/autonomous-board-worktrees.md#one-worktree--branch-per-card).
- `managed-folders.js`: the folders of an existing root. A missing root is reported and never created; a pass goes on with the others.
- `exclusion.js`: the one predicate that project open, Project Graph calls and any watcher use to skip managed paths, the card copies a repository holds, and links into either.
- `registry.js`: the record of environments the Portal created. Only registered entries can ever be acted on; a path alone never proves ownership.
- `inventory.js`: read-only facts for a git copy (branch, unique commits, dirty, untracked, ignored, size, owner marker) with an `uncertainty` list.
- `protection.js`: the ordered rules that keep an entry (original, shared cache, pinned, lease, process, dependents, unclear owner, status not Done, reproducible review preview, unverified outcome, unpublished work).
- `deliverables.js`: where the audited [result files of a card](../../../docs/autonomous-board-worktrees.md#output-files-outside-git) are kept, `artifacts/<repository folder>/<card>/`. No cleanup takes anything from a card's folder there.
- `stored-results.js`: large tool results and full run reports of a card, `artifacts/<repository folder>/<card>+results/{tools,reports}/`. Its own cleanup is the only one that removes anything there: `tools/` 30 days after the card was closed or deleted. An open or held card, or one whose state cannot be read, keeps them; reports stay. `quarantine.js` and `protection.js` refuse every path in `artifacts/`.
- `conversations.js`: packs the saved Claude conversations of cards that were finished a day ago, one archive each with its sub-agent files, in `conversation-archive/` of the state folder. Every record that names the session must belong to a finished card; an active run, an open chat, an orchestrator with open work or an unknown owner keeps it. The original goes only after the archive was unpacked and compared. Agent Pool unpacks it before it resumes the session; archives are never deleted. `conversationArchive` in the setting is `null` (on once a root is configured), `true` or `false`.
- `quarantine.js`: moves a safe previews directory into `trash/` with a content digest; restore and purge re-verify the digest.
- `service.js`: inventory, dry run, quarantine, restore, purge and the single `reconcile` pass used on task completion, startup and the periodic timer. Every action re-evaluates the entry from the live filesystem, leases and card status first.
- `runtime.js`: wires the service to the state graph, the Agent Pool lease ledger and git.

HTTP: `GET /api/workspaces`, `GET /api/workspaces/dry-run`, `GET|POST /api/workspaces/settings`, `POST /api/workspaces/{pin,quarantine,restore,reconcile}`. UI: Runtime Control, Workspaces.

Git worktrees made through this module are inventoried and protected but never moved by it, and card copies are not in its record; removing one stays with the existing worktree reaper ([rules](../../../docs/autonomous-board-worktrees.md#reaping-each-drive-pass)). Branches are never deleted.
