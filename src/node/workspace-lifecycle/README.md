# Workspace lifecycle

Managed, disposable workspaces under `<projectsRoot>/.agent-workspaces/` (`worktrees/<project-id>/<task-id>/`, `previews/`, `artifacts/`, `cache/`, `trash/`), their read-only inventory and a guarded cleanup.

- `layout.js`: the managed folder, identifier validation, per-host and per-executor root overrides, nested-root refusal.
- `settings.js`: the `workspaceLifecycle` Portal setting (paths and numbers only; unknown keys are refused so a credential cannot be stored).
- `worktree.js`: the checked path for a new worktree, for those made here and for [card copies](../../../docs/autonomous-board-worktrees.md#one-worktree--branch-per-card).
- `managed-folders.js`: the folders of an existing root. A missing root is reported and never created; a pass goes on with the others.
- `exclusion.js`: the one predicate that project open, Project Graph calls and any watcher use to skip managed paths, the card copies a repository holds, and links into either.
- `registry.js`: the record of environments the Portal created. Only registered entries can ever be acted on; a path alone never proves ownership.
- `inventory.js`: read-only facts for a git copy (branch, unique commits, dirty, untracked, ignored, size, owner marker) with an `uncertainty` list.
- `protection.js`: the ordered rules that keep an entry (original, shared cache, pinned, lease, process, dependents, unclear owner, status not Done, reproducible review preview, unverified outcome, unpublished work).
- `deliverables.js`: where the audited [result files of a card](../../../docs/autonomous-board-worktrees.md#output-files-outside-git) are kept, `artifacts/<repository folder>/<card>/`. No cleanup takes anything from a card's folder there.
- `stored-results.js`: large tool results and full run reports of a card, `artifacts/<repository folder>/<card>+results/{tools,reports}/`. Its own cleanup is the only one that removes anything there: `tools/` 30 days after the card was closed or deleted. An open or held card, or one whose state cannot be read, keeps them; reports stay. `quarantine.js` and `protection.js` refuse every path in `artifacts/`.
- `conversations.js`: chooses the saved Claude conversations nothing goes on with ([rules and recovery](#packed-conversations)); its waiting time and limits are `PACKING` in `settings.js`. `conversation-folders.js` removes the empty folders they leave. `finished-cards.js` reads the finish times of all cards in one walk for the record of an archive, `conversation-host.js` holds packing back while memory or disk space is short, and `conversation-packer-process.js` starts the packing process, `conversation-packer.js`.
- `conversation-expiry.js`: removes packed conversations of finished work ([rule](#removal-of-packed-conversations)). `conversation-removals.js` removes the files, writes the note and tells a later start.
- `quarantine.js`: moves a safe previews directory into `trash/` with a content digest; restore and purge re-verify the digest.
- `service.js`: inventory, dry run, quarantine, restore, purge and the single `reconcile` pass used on task completion, startup and the periodic timer. Every action re-evaluates the entry from the live filesystem, leases and card status first.
- `runtime.js`: wires the service to the state graph, the Agent Pool lease ledger and git.

HTTP: `GET /api/workspaces`, `GET /api/workspaces/dry-run`, `GET|POST /api/workspaces/settings`, `POST /api/workspaces/{pin,quarantine,restore,reconcile}`. UI: Runtime Control, Workspaces.

Git worktrees made through this module are inventoried and protected but never moved by it, and card copies are not in its record; removing one stays with the existing worktree reaper ([rules](../../../docs/autonomous-board-worktrees.md#reaping-each-drive-pass)). Branches are never deleted.

## Packed conversations

A conversation is packed six hours after its last line, also while its card is open, when nothing can go on with it. A start resumes only the session its chat names (`savedSessionOf`), so that one stays while the chat is open: for a rework, an orchestrator, MAIN, a paused card, one that waits for capacity or for an answer. A run or task that is not over or was suspended, an unhandled event, a direct chat, an open card with a text that names it, an unknown owner or a record of an unknown kind keeps it too. A closed card's conversation is unpacked when somebody writes in its chat. One process at the lowest priority packs, unpacks for comparison and only then removes the original; its PID is in `packer.lock`. It can be killed at any time.

- Place: `conversation-archive/` of the state folder, `<session>.<stamp>.tar.zst` with the sub-agent files and `<session>.<stamp>.json` with the project folder, sizes and checksums. Both have one name that is never used again. The record comes first; an archive without one, or a record alone, is not complete. An archive goes only when a later one continues every file of it. `packedFor` in the record holds the cards and when they were finished, whether it was a direct chat, and the records with a text that names the session. Only the [rule below](#removal-of-packed-conversations) removes archives by age.
- A conversation that does not begin like the packed one is a fragment: lines a process wrote after the original was gone. A resume goes on with the packed one, moves the fragment to `<session>.kept-<time>/` and says so. A packed fragment (`isFragment` in the record) is never resumed.
- Agent Pool unpacks a session before it resumes it. By hand, with Node.js 24 and in `<projects folder of the CLI>/<project from the .json>`:

  ```sh
  node -e "process.stdin.pipe(zlib.createZstdDecompress()).pipe(process.stdout)" < <session>.<stamp>.tar.zst | tar -xf -
  ```
- `<session>.kept-<time>/` in a project folder holds what had to make way for the whole conversation. Nothing removes it.
- A run starts only on a conversation with every packed turn. When the last archive or its record cannot be used, Agent Pool starts nothing, takes no older archive and packs nothing over it. A conversation in its place still goes on when the record is readable and proves that it begins with the whole packed one.
- Switch: the Portal setting `conversationArchive`, also in `POST /api/workspaces/settings`. `null` or none is on once a root is configured.
- Rollback: an earlier version ignores the switch and does not know the archive. A session that is packed then starts fresh, so unpack it by hand first if it is needed.

### Removal of packed conversations

After packing, the same pass removes all archives of a conversation together, 24 hours after the work was over. **A removed conversation cannot be brought back.** Cards, runs, results and reports stay; they have their own rules. All of this has to be proven from the present state, again under the lock of the session directly before the first file goes; what cannot be read or is not known keeps the archive:

- Each archive is whole and packed 24 hours ago, and its record names the cards. A fragment, a damaged pair or a link in place of a file or the folder keeps all of them.
- Only runs of the stages `execute`, `audit` and `publish` used it: no orchestrator, MAIN or direct chat. Every run in a chat that names it counts, also when no record says any more which session that run used.
- The whole tree of its cards, the root and everything below it, was closed 24 hours ago, and none is blocked or held. No card of it was ever deleted. The last status the tracker queue saw on the row accepts or cancels the task, on the task tab or in the history; the sheet is not read for this. A row put back to any other status keeps the conversation.
- No person wrote to it: `personAt` of its chat (`chatAccess`), set by a send on the page or by `resume_chat` from anything but an agent run, keeps it for good. So does a user message in the chat from the end of the card on, and a reply or comment on any card of the tree from the end of that card on, by the board journal, which keeps all of them. One without an author role or a valid time counts as a person's and as later.
- Nothing can go on with it by the rules of packing, no text of a record names it, and no file or folder of it is in a project folder, `.kept-*` included.

These stay for good, because nobody can find out later. The dry run counts them together in `conversations.wouldKeepUnknown`, and by reason in `wouldKeep`:

- archives without `packedFor`, and conversations no record names any more, with a run of an unknown role such as consultations, or with a chat that cannot be read;
- trees with a deleted card, known from its runs, a card below it or the journal. Only a card deleted before the journal kept deletions can have left no trace; it does not hold its tree back;
- trees with a card that a damaged journal event names, or in which every card names another one above it. `damagedEvents` counts the damaged ones that name no card and keep nothing;
- tasks whose row the queue has not seen since they ended.

How it runs:

- Switch: the Portal setting `conversationArchiveHours`, also in `POST /api/workspaces/settings`: a number of one or more, `null` for never, none for 24. Nothing is removed while packing is off.
- Clock: nothing is removed until the clock has run evenly for an hour, after a start of the Portal and after each jump. Memory pressure holds removal back, a full disk does not.
- Note: `<session>.removed.json` is written before the first file goes and holds the time, the hours and the stamps of the archives. The oldest archive goes first, each before its record: after a kill the last archive is still whole, or the note is true, and the next pass clears the records left. Notes are small and stay; no rule removes them.
- A later start gets a fresh session with its whole brief and the line that the conversation was removed, and when. Without the note Agent Pool only says that the session is missing; in a personal chat the next message then starts a new conversation.

### Damaged archive

When a conversation cannot be unpacked, the project orchestrator decides once how the card goes on; for a conversation of the project orchestrator MAIN decides. When the approved start fails too, the card stops: the card above it is told, and the owner is asked when none is left. The reason names the session. Its files are `conversation-archive/<session>.<stamp>.tar.zst` and `.json` in the state folder; the highest stamp without `isFragment` in its record is the last archive. Move files, do not delete them.

- Repair: put the last archive and its record back from a backup, both under their old names. The next start checks the size and every checksum.
- Only the archive file is damaged and there is a copy of the conversation: put `<session>.jsonl` and the folder `<session>/` into `<projects folder of the CLI>/<project from the .json>`. It goes on when it holds every packed turn.
- The last archive is lost, an older one is good: move the last pair out of the folder. The run goes on with the older one and lacks the later turns.
- Everything is lost: move all files of the session out of the folder. The run goes on with what is in the project folder, or starts a fresh session.

Then reply on the card. When the conversation still cannot be unpacked, the card stops again after one attempt.
