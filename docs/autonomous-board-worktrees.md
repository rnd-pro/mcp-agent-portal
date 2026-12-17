# Autonomous board: per-card worktree isolation

In autonomous mode, the workflow board can take a card from execute through audit
to publish without a human. To keep concurrent cards from clobbering one shared
working tree, each file-mutating card runs in its own git worktree on a dedicated
branch. The board owns the full lifecycle: provision → commit → merge → remove.

Implemented in `src/node/workflow-worktree.js`; wired into the board by
`src/node/workflow-board-service.js`.

## Who decides the next stage

The project orchestrator decides every step; the board carries the decision out.

- A turn that ends with `NEXT_STAGE: execute` sends the card to execution with its
  plan, and `NEXT_STAGE: audit` starts a new audit. A turn that names no stage
  moves nothing, and the outcome returns to the orchestrator.
- A card in an intake column (Ideas, Backlog) stays there and wakes the
  orchestrator once: it puts the plan of an idea into Backlog as child cards,
  or names the next stage.
  Tracker tasks skip these columns and start in the orchestrate column.
- A commit refused because the files changed after the audit marks that audit
  stale and returns the card to the orchestrator.
- The `/commit` gate checks only the manifest, message and forbidden files. The
  auditor judges tests, documentation and JSDoc.

## One worktree + branch per card

Before a card's first file-mutating run is dispatched, the board provisions
(or reuses) a worktree for it:

- The branch is `agent-portal/<cardId>`, cut from the repo's current base ref
  (its branch, or HEAD sha when detached).
- The worktree is checked out under `.agent-portal-worktrees/<cardId>` in the
  card's base repo (not under `.git/`, which agent harnesses often refuse to write).
  The board lists that folder in the repo's local exclude file, so it never shows
  as untracked even in a repo whose `.gitignore` does not list it.
- The worktree's git admin dir gets an owner marker naming the installation (a
  hash of its state file), so the reaper of another installation sharing the repo
  leaves it alone.
- The base repo's `node_modules` is symlinked into the worktree so the release
  gate and the worker see the installed dependency tree (the link is gitignored).

Provisioning is idempotent: the execute, audit, and publish stages all run
against the same worktree, and a re-run or restart re-attaches to it rather than
failing on a duplicate. Every run and release-gate probe for the card executes
in its worktree instead of the shared project tree, so a finished-but-uncommitted
card holds its changes in its own tree, invisible to peers. Independent cards run
fully in parallel; any real overlap surfaces — serialized — at merge time.

Isolation applies in autonomous mode on a git repo for mutating stages. A
non-git repo or non-autonomous board falls back to the shared working tree, and
a board can opt out via `automation.worktreeIsolation: false`.
Project orchestrator turns (orchestrate and scope stages run by the orchestrator
role) never get a worktree: they resume the project's session in the base repo
and do not edit files. A provision
failure degrades transparently — it is recorded on the card and the run falls
back to the shared tree rather than crashing the reconcile pass.

## Which repo a card's worktree is cut from

Per-project isolation is driven by the working directory captured on the card at
intake. `cardBaseRepo` resolves the base repo with a fixed precedence:

1. `metadata.worktree.repoRoot` — the repo pinned when the worktree was first
   provisioned (so a card never changes repos mid-flight).
2. `card.cwd` — an explicit working directory passed to `create_item`/`decompose`,
   for a card that targets another project's repo.
3. `resolveRepoForProject(card.projectId)` — the `path` of the card's registered
   `projects/<id>` record, as a backstop when only the project id travelled.
4. the board's `projectRoot` — the single-repo default.

A card with no `cwd` and no registered project path resolves to `projectRoot`
unchanged, so the common single-repo board is unaffected. `resolveRepoForProject`
is the one hook a richer project registry plugs into; it returns null today for
any project id with no `path` on its state record.

## Commit and merge on publish

When an autonomous card reaches publish, the board commits and merges its work
back to base, then closes the card:

1. `commitWorktree` stages the changed paths `git status` reports, by name (no
   `git add -A`), and commits them onto the card branch. "Nothing to commit" is a
   benign no-op.
2. `mergeWorktree` merges the card branch into the base ref in the main repo
   with `--no-ff`.
3. On a clean merge, the worktree is removed and the card's worktree pointer is
   replaced by `metadata.publication` (branch, base ref, commit, staged paths,
   merge commit) before it closes. The tracker queue writes the commit and branch
   to the task's output field.

Commits and merges run as the configured git identity (the board sets none of
its own), with Conventional Commits messages (`cardCommitMessage`: a conventional
card title is kept, any other becomes `chore: <title>`; the body names the card;
no attribution lines), and every installed git hook runs. A refused commit or
merge (no identity, a hook) parks the card in **needs-decision** with the reason.
The board never pushes and never deletes a branch: card branches stay as the
record of each card's work, and publishing beyond the local base branch is left
to a human or the supervising orchestrator.

A non-isolated card skips straight to close, leaving its uncommitted changes for
a human exactly as before.

## Cards without code changes

Stages follow the deliverable. When the audit of a card passes and the card has no
code changes (no diff in its working tree and no commits on its branch), there is
nothing to commit or publish: the orchestrator records a `no_commit` decision, and
the board then closes the card and removes its worktree. A working directory outside Git cannot
show that, so such a card keeps the publish stage unless it declares
`metadata.deliverable: "result"` (the tracker queue sets it with
`autoRun.codeField`). The audit prompt carries the work run's final answer, which
is what a result-only task is verified on; the task itself is quoted there as the
work under review, so its own reply instructions do not replace the verdict. When
agent-pool refuses to start an audit (no slot, host under load), the board starts
it again a minute later, up to 10 times per stay in the column.

## Merge conflict parks the card

A merge conflict is the one case the board will not self-resolve. The in-progress
merge is aborted (`git merge --abort`), restoring the base tree so it is never
left half-merged. The card then parks in the **needs-decision** lane with the
conflict detail (branch, base ref, conflicting files) recorded on its metadata.
The worktree and branch are kept intact so a human can resolve the conflict in
place. The board never force-merges.

## Step outcomes return to the orchestrator

No worker, auditor, child card or board guard moves a card into the
**needs-decision** lane. A refused route (a provider that is not enabled, the tier
guard, an unknown model, a missing skill, an unreadable mandatory context), a run
stopped on an unauthorized model, an audit FAIL, a failed result delivery, a
worker's needs_human block and a dependent blocked on its upstream all return the
card to the project orchestrator with the outcome as a rework escalation. The
orchestrator decides the next action: rework, another route or skill, a stronger
model consultation, the next stage, a commit, reject, or an owner question
(`WORKFLOW_RESULT: needs_human`). A capacity refusal waits in the admission queue,
and so does a mandatory context that Google Drive fails to serve transiently, a few
times with a growing delay, before it returns to the orchestrator.

The board's anti-loop cap, `automation.orchestratorReturnCap` (default 8), counts
these returns until the card's audit passes. Past it, and when a refused or stopped
orchestrator turn cannot decide for itself, the board raises one owner escalation
(the card parks with `metadata.ownerEscalation` and one `human_escalated`
notification) and stops waking the orchestrator. The board runs no tests:
the auditor runs the ones the change needs, and its PASS or FAIL goes straight to
the orchestrator, which decides the next step. Cards that an earlier version held in the lane return to the
orchestrator on the next escalation pass; a card a person moved there stays.

## Reaping each drive pass

`reconcileWorktreeCleanup` runs every drive pass (best-effort, idempotent) and
reclaims worktrees that should no longer exist, from two sources:

- A **terminal** card (done or rejected) still holding a worktree pointer — the
  worktree is removed (the branch is kept) and the pointer cleared, but only when it
  holds no work. A worktree with uncommitted or untracked changes, branch commits
  not merged into its base, or a state that cannot be read is never force-removed:
  it is kept and recorded once under `metadata.worktree.retained` with a
  `discovered` return. This covers the reject path and backstops a done card whose
  publish-time cleanup did not run.
- A worktree whose card was **deleted** outright, leaving no metadata to drive
  the case above — swept by the `agent-portal/` branch prefix against the cards of
  every board that may still legitimately own a worktree, and only within the managed
  worktree root. Its branch is kept as well, and a worktree that holds work is kept
  and reported once in the log instead of removed. The project root is swept every pass;
  the other repos cards use (registered projects, card base repos) every 10 minutes,
  and there only worktrees carrying this installation's owner marker are removed.
  A worktree marked by another installation is never removed.

A still-running terminal card is left alone until its run ends.
