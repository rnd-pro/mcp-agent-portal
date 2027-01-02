# Autonomous board: per-card worktree isolation

By default, cards use the project directory. With autonomous isolation enabled,
each file-mutating card runs in its own Git worktree on
a dedicated branch. The board provisions the worktree and coordinates cleanup.
The project orchestrator chooses the next stage and explicitly requests each
reviewed commit. Closing a card does not merge or push its branch.

Implemented in `src/node/workflow-worktree.js`; wired into the board by
`src/node/workflow-board-service.js`.

## Delivery in the project directory

On a registered project, declare the exact files on the card. After an independent
audit, the project orchestrator calls `commit_review` with all changed declared
files in one manifest and a message, then `commit_card` and `complete_card`. Review accepts branches under
`feat/`, `feature/`, `fix/`, `bugfix/`, `chore/`, `refactor/`, `test/`, `docs/`
or `dev/`. Use a managed worktree for submodule updates.

The commit uses a temporary Git index. Other files can stay staged. Changes
already staged in the reviewed files require reconciliation first. Retrying
after a lost response checks the landed commit and preserves the original
approval. No step pushes, merges branches or removes the project directory.

## Who decides the next stage

Starting a turn updates its lifecycle and keeps its current column. A task
eligible for shortened planning can use the original task as the plan.

- For a tool-protocol run, call `workflow_board` with `action: "request_stage"`,
  the current `cardId` and `runId`, `stage: "execute"` or `"audit"`, and the
  complete `plan` (up to 8000 characters). The call records an intent.
  The board rechecks authority and gates at successful settlement before
  applying the handoff once. A denied call cannot be replaced by a text directive.
  After the request the turn may move the card only to a column of the requested
  stage, which keeps the request. Any other move is refused; a turn that ends
  with `needs_human` or `rejected` gives the request up.
  In the orchestrate column an open commit decision does not hold the card: a
  turn that ends without a stage stops it visibly until new input. A recorded
  decision that cannot close the card gets one more turn, then stops the same way.
- For a directive-protocol run, end the plan with a standalone
  `NEXT_STAGE: execute` or `NEXT_STAGE: audit`. A quoted example or an instruction
  followed by prose does not start work. An unresolved turn or repeated plan
  waits for new input.
- `decompositionClosesParent` applies to idea intake. Splitting an execution
  card keeps its turn and lease until the turn ends. On an orchestrator turn,
  omit `childColumnId` to start work in the board's on-enter orchestration
  column. Supply a distinct id, owner and acceptance criteria per child.
  Use `dependsOn` for prerequisites. An explicit Backlog keeps its intake policy.
  The board records dependency waits before admission. A successful intermediate
  result releases the next eligible step. A stop, a question or the final result
  returns to the project orchestrator. Closing the parent requires audited
  delivery of the required children and an audit of the assembled result.
  MAIN keeps its existing owner acceptance flow.
  Kanban and Graph show a coordinating task in In Progress, including during a
  pause. Waiting for child cards uses no executor slot. Its orchestration
  column still receives the results. Graph links each visible parent to its
  children and each visible prerequisite to its dependent card. The graph
  toolbar lists these links by name in that order. Selecting a card node
  opens the same inspector as selecting its Kanban card.
- For an older tracker task retired by a single project split into untouched
  Backlog cards, first verify the row is still claimed here and the original
  request intended execution. An owner can POST to `/api/workflow-board/decompose`
  with `cardId`, `recoverEventId` (the accepted decomposition), `expectedVersion`
  (its parent version), and the ordered original `childCardIds`. Recovery
  checks the recorded family, turn and policy, reopens it in one transaction
  and preserves the existing claim. Repeating that request returns the receipt.
  No restart scans Backlog for work to promote.

- A card in an intake column (Ideas, Backlog) stays there and wakes the
  orchestrator once: it puts the plan of an idea into Backlog as child cards,
  or names the next stage.
  Tracker tasks skip these columns and start in the orchestrate column.
- A commit refused because the files changed after the audit marks that audit
  stale and returns the card to the orchestrator.
- The `/commit` gate checks only the manifest, message and forbidden files. The
  auditor judges tests, documentation and JSDoc.

The board selects and records one stage protocol per run. Tool mode requires an
authenticated Portal MCP route and support for `mcp-hub` on every possible
executor route. Runs without that capability use the directive protocol.
Failure, interruption or a stale request leaves the card in place.

## Recovering a conversation or a failed run

The project orchestrator investigates a worker failure on the same card.
MAIN investigates a failed project orchestrator. A failure of MAIN stops
the chain and records the cause and the evidence needed to continue.
Resource waits and bounded admission retries follow the scheduler's rules.

The diagnostic turn is read-only. It checks the original run, conversation,
commits, artifacts and remaining work. Its final answer must contain only
`RECOVERY_DECISION: ` followed by a single JSON object on that line.
Include the original `runId`, the `action` and nonempty `cause`, `evidence`,
`completed` and `brief` strings. Each string of explanation may contain up
to 4000 characters.

- Choose `retry_same` for a safe retry of the original session, including
  after a verified repair.
- Choose `new_session` only when replacement is justified. Supply the
  current assignment in `brief` and state what has already been completed.
- Choose `blocked` when a repair or reconciliation is needed. Name the actor,
  action and evidence that will allow the card to continue. If delivery is
  uncertain, check the recorded admission before requesting further work.

A decision authorizes a single attempt under the card's permissions.
Pause preserves the checkpoint. Cancellation, conflicting identity, a
failed recovery or a stale decision prevents automatic replay.

- A reply or a child's result that is open when a recovery is decided or stops
  replaces it by one normal deciding turn, which reads both.
- A turn of the recovery that was lost with a restart of the server is repeated
  at most twice at the same level. A provider limit with an end says nothing about
  the work and costs no decision, so a turn it ended is repeated up to 12 times.
- A turn waits only for a limit of the provider it would use.
- A failed turn is diagnosed although a prerequisite of its card is open. News that
  arrives during a recovery counts as read only once a turn started with it.
- A provider without credits ends by no wait. The card stops without a diagnosis
  and names what to add or change. Agent Pool has tried the other profiles of the
  group before; the Portal starts no other one.
- When a run answered in another session than the ordered one, its answer is kept
  and the next resume continues the session that answered. The next deciding turn
  reads that the earlier conversation may be missing there.
- When the saved conversation of MAIN is missing, the owner chooses in the
  tracker between a new conversation with the present state and waiting. Only a
  clear line added after the question counts, and each edit is judged alone. Any
  other reply is kept for MAIN, and the row shows the question as long as it is
  open. One choice frees every task that waits for it.
- When the saved conversation of a personal chat is missing, the chat says so. The
  next message starts a new conversation, whose prompt says that the earlier
  messages are not available there. The chat keeps showing them.
- A conversation that the rule for finished work removed is no failure: ordinary
  work goes on in a fresh session with its whole brief. An approved recovery
  still needs another decision for that.

## One worktree + branch per card

Before a card's first file-mutating run is dispatched, the board provisions
(or reuses) a worktree for it:

- The branch is `agent-portal/<cardId>`, cut from the repo's current base ref
  (its branch, or HEAD sha when detached).
- With a workspace root in the lifecycle settings (`workspaceLifecycle.roots`), the worktree is
  checked out at `<root>/.agent-workspaces/worktrees/<project>/<cardId>`. The root is the one that
  contains the base repo, else the first one. `<project>` is the folder name of the main checkout.
  A name the [layout](../src/node/workspace-lifecycle/README.md) refuses, for example one over 128
  characters, is shortened and gets a hash. A missing root or a link on the way stops the run.
- Without a root it is checked out under `.agent-portal-worktrees/<cardId>` in the
  card's base repo (not under `.git/`, which agent harnesses often refuse to write).
  The board lists that folder in the repo's local exclude file, so it never shows
  as untracked even in a repo whose `.gitignore` does not list it.
- A worktree that exists stays where it is, also after the setting changed. Its folder is used
  only when it really is the checkout of the card branch in this repo, not a link to another one.
- When the folder that held a card's worktree is missing, for example on a volume that is not
  connected, the run stops, names the folder and changes nothing, also when that root is no longer
  set. If only the worktree itself is gone, its Git record is replaced, and no other. A record with
  commits that are on no branch, or submodule commits found nowhere else, stops the run too. The
  message ends with a command that saves such a submodule commit.
  When the base checkout does not have the submodule, the commit is kept in the base repo under
  `refs/rescued/`, and the next worktree takes its pinned commit from there. Not covered: ignored
  files in a folder that comes back during the replacement, and two starts of one card at the same moment.
- Git itself can drop the record of a missing worktree: `git gc` does so at once when the files of
  the record are older than `gc.worktreePruneExpire` (three months by default).
- The worktree's git admin dir gets an owner marker naming the installation (a
  hash of its state file), so the reaper of another installation sharing the repo
  leaves it alone, and a record of the checkout and ref it was cut from.
- Untracked instruction files in the main checkout, for example a local `AGENTS.md`, are not seen by a
  worktree in the managed folder, which is not below that checkout. Track them or put them at the root.
- The base repo's `node_modules` is symlinked into the worktree so the release
  gate and the worker see the installed dependency tree (the link is gitignored).

Provisioning is idempotent: the execute, audit, and publish stages all run
against the same worktree, and a re-run or restart re-attaches to it rather than
failing on a duplicate. Every run and release-gate probe for the card executes
in its worktree instead of the shared project tree, so a finished-but-uncommitted
card holds its changes in its own tree, invisible to peers. Independent cards run
fully in parallel; any real overlap surfaces — serialized — at merge time.

Isolation applies in autonomous mode on a git repo for mutating stages. A
non-git repo or non-autonomous board works in the project tree, and
an autonomous board can opt in via `automation.worktreeIsolation: true`.
Changing this setting preserves existing card bindings.
Project orchestrator turns (orchestrate and scope stages run by the orchestrator
role) never get a worktree: they resume the project's session in the base repo
and do not edit files. A provision
failure is recorded on the card, and the run does not start: the card never
works in the project tree instead.

## One shared copy for all cards

A copy per card costs disk space and merges. A project with
`workingCopy: "shared"` works in one copy of its repository instead. The default
is `own`, the worktree per card described above.

- Switch it on with `POST /api/projects/update` and
  `{"id": "<project id>", "workingCopy": "shared"}`, and back with `"own"`. The
  first card that starts makes the copy, on the branch `agent-portal-shared`.
  Cards that already have a copy of their own finish there. After a switch back,
  cards in the shared copy finish in it, and new cards get their own copy.
- A repository then has at most two checkouts: the main one and the shared copy.
  The Portal checks this before every `git worktree add`, also for copies people
  request in the workspace settings. An old project above the limit still gets its
  shared copy. The publication of a design preview adds a temporary checkout and
  removes it at its end. It does not count, and in such a repository publications
  run one after the other.
- The limit ends when the last project of the repository goes back to own copies,
  also while earlier cards still finish in the shared copy.
- The limit belongs to the repository. If two projects have the same one, give
  both the same setting: while one shares, no card of the other gets a new copy.
  The answer of `POST /api/projects/update` warns about such projects.
- A repository with submodules cannot be switched yet. Neither can one with a
  commit hook of its own, because such a hook can change the files of all cards:
  an executable `pre-commit`, `prepare-commit-msg`, `commit-msg`, `post-commit`
  or `pre-merge-commit` in its Git folder or in the folder its own
  `core.hooksPath` names, or a `hook.<name>.event` for one of them in its own
  configuration. Its cards do not start, and the reason names the hook. The
  Portal checks again before each commit: a hook installed since makes it refuse,
  and the edits stay held until a person removes the hook. Hooks of the user or
  the machine are allowed.
- When a card starts and the copy is free (no held files, no runs, no changed
  files), the copy takes the newer commits of its base: the branch of the main
  checkout or its upstream, whichever contains the other. The Portal fetches that
  one branch first, waits a few seconds at most, and does not repeat the fetch at
  once. It never moves the main checkout or its branch. If the two have diverged,
  the copy follows the local branch. This, a failed fetch and a missing upstream
  are named in the prompt of the run and in the copies report. Beside commits of cards the base comes in with a merge commit, which
  belongs to no card. Commits are never rewritten. If the merge conflicts, or
  changed files that no card holds are in the way, nothing changes: the card that
  starts is told, and the copies report names the files while the copy is behind.
  To solve a conflict, merge the base into the shared branch by hand, or let a
  card bring these files in line with it.
- Finish or pause the cards in the shared copy before you go back to a Portal
  version without it: that version does not know the held files. Pausing alone
  parks nothing until another card needs the file, so check the copy for changes.

Files instead of copies keep the cards apart:

- A card holds exact paths, all of them or none, from the start of its execute
  run until its commit. The files come from `files` of the card. A card without
  files does not start and returns to the orchestrator.
- Only a card with `metadata.deliverable: "result"` starts without files, to
  write a report. Its run may edit only `tmp/cards/<card>/` and cannot claim a
  file; the orchestrator can. It names the report on an
  [`OUTPUT_FILE:` line](#output-files-outside-git). If a file of the project
  changed during the run, for example by a script, the card does not get it, also
  when no other card worked: it is reported as a change no card holds.
- A run that needs another file calls `workflow_board` with
  `action: "claim_files"`, `cardId` and `files`. The orchestrator uses the same
  action for a card before its first run. `replace: true` sets a new list.
- A card whose file another card holds waits in the queue. Nothing else makes a
  card wait for another one. If two cards need files of each other, the second
  request is refused, and the orchestrator decides which goes first.
- A holder that does not run gives up the files it did not change. The files of
  a paused or closed card are parked when needed: saved on a branch
  `agent-portal-parked/...` and set back in the copy. When the card starts again,
  the files return that nobody committed or changed meanwhile. The others stay on
  the branch, and the run is told to merge them by hand.
- A rename that only changes letter case is not possible in a shared copy on
  macOS: Git does not see it there.
- Files Git does not keep byte for byte, for example with `eol=crlf`, are not
  parked. They stay in the copy, and a card that needs them waits. The other
  files of the card are parked. The Portal tries them again when their content or
  the commit of the copy changes, after ten minutes, or after its restart.
- A new file that Git ignores now is no longer held. Its content is saved once,
  the file stays on disk, and the card is told the file and the saved commit.
- The Portal compares the copy at the start and at the end of a run. A change no
  card holds is then reported on the card and never committed or removed.
  `claim_files` with `adopt: true` gives it to a card. A change made while no run
  worked, or one undone before the end of the run, is not reported.

The commit (`commit_review`, then `commit_card`) takes the present commit of the
shared branch and replaces only the reviewed files. Hooks of the user run on an
index of their own, but they see the files of all cards. The changes of all cards
are saved before under `refs/agent-portal/shared-copy/`; paths Git cannot read are
named in the log. If a held file of a card that does not run changed during the
commit, that card is told which commit holds the earlier content. The Portal
writes nothing back. Files of cards that run are not reported, because their
workers may have made the change. An approval stays valid when other cards
committed in the meantime, unless one of them touched a reviewed file. The audit
and its revision cover the files of the card only.

Execute runs get a guard: only Git commands known to read pass, and package
installs and edits outside the held files are refused. A provider without such a
hook gets no run there. The guard reads the text of a command to prevent
mistakes. It is no sandbox: a script can write any file and call Git, and its
writes are not seen before the run ends.

The files a card produces for itself go to `tmp/cards/<card>/` in the copy.
Cleanup never removes the shared copy.

`workflow_board` with `action: "copies"`, or `GET /api/workflow-board/copies`,
lists the checkouts of each such repository, the held files, the waiting cards,
unassigned and parked changes, and whether the shared commit can be checked and
integrated in the main checkout now. The main checkout must be clean and unused.
If it is not, the report says so and the integration waits: the Portal never
changes or cleans it. People and editors that use it cannot be detected.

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

## Commit and completion

An independent audit PASS returns the card to the orchestrator. Use
`commit_review` to approve the manifest and message, then `commit_card` for
that approval. Repeat for each additional commit. A changed worktree requires
a fresh review. An implementer cannot approve or commit their own work.

A manifest may list a submodule path. Every changed file of a dirty submodule
is named as `<submodule>/<file>`; a submodule path alone is listed only for a
clean submodule whose pin moves, or for its removal. Forbidden paths are checked
against the pin the parent commits (HEAD), whether the new pin is staged or not;
a newly added submodule is checked in full. Every commit between that pin and the
new one is checked too, so a key that was added and deleted again is refused. The
commits of a newly added submodule are not. When the check finds a forbidden path,
commits that the submodule's remote already publishes on a branch or tag are
exempt. The host reads that remote itself, at the https or ssh URL that the
commit of the base checkout records in `.gitmodules`; refs, URLs and Git settings
of the card are not used. Git asks for no password, credential helper or SSH
prompt there, so a private https remote cannot be read. The Git reads behind the
audited revision, the review, the commit and the delivery ignore replace refs and
grafts, and they list submodules that the Git settings hide. When the remote cannot be read, every commit is checked
and the refusal says why. A pin that drops commits of the current pin is reported
as a rewind in `warnings`. Forbidden paths and nested submodule
changes refuse the review. A submodule without a checkout is refused. A git
repository that the index does not record as a submodule before the review is
refused, staged or not; a gitlink already staged before the review is reviewed
as a new submodule. A review reads the staged content on a scratch copy of the
index, so it leaves the index of the card and of every submodule as it was.
The commit step stages on the real index and restores the saved index when no
commit lands. A new submodule added with `git submodule add`, and a staged
removal made with `git rm`, are reviewed and committed like other changes.

A commit holds the bytes on disk that the audit read. After every staging the
board compares each committed file with the file on disk, in the parent and in
submodules. Only two differences are allowed: CRLF stored as LF in a file
without NUL bytes, and the Git LFS pointer of the file. Any other file is refused by name, and the owner of the
project decides how it is committed. This covers a filter, an encoding or a
keyword rule. The comparison does not stop the filter command itself: Git can
still run it in the process of the Portal. A `core.worktree` that names another
folder is refused.

The finished commit must hold the staged tree. When a hook changed it, the
branch goes back to the reviewed base and the files on disk are not touched. The
reviewed content and the commit of the hook stay on branches named
`<card branch>-refused-<commit>`. When a hook changed the checked-out branch,
nothing is moved; the reviewed content is kept the same way.

The commit writes the submodule commit first, in its own repository, and keeps
it on a branch with the card's branch name; a branch that already holds other
history refuses the commit before any commit is made. The parent commit records
the new pin. Changing the submodule after the review or the approval refuses
the commit. A retry after the submodule commit landed reuses that commit.

A card that is provisioned again keeps its submodule commit only while that
commit builds on the pin. Otherwise the submodule moves to the pin. Work that
the pin does not contain, on the card branch or on a detached HEAD, is kept on
`<card branch>-kept-<commit>` in the submodule, and the card records where it is.

Integration of a card branch into its base is not part of the board. The
local maintenance path is a session without a card: it runs under the
project's own permissions, not under the card run guard. It reviews and
commits the change in the card worktree, then fetches the card's submodule
branch into the base checkout's submodule, merges the card branch into the base
checkout and runs `git submodule update`.

Use `complete_card` with only `action`, `cardId`, `reason` and optionally `boardId` after the audit. This records
the decision with zero, one or several recorded commits for that review.
A retry with the same reason returns the same decision. The action makes no
commit. The board closes the card after result delivery, preserving a worktree
that still holds work. The explicit `commit_card` decisions `finish` and
`no_commit` remain supported.

On an armed board set `metadata.deliverable` to `result` on a report, including
each report child in `childItems`. The card kind does not determine delivery.
Tracker sets the same value when an automatic row has a configured empty code field.
An independently approved report returns to its orchestrator for `complete_card`.
An earlier failed read-only attempt can be superseded by a successful retry when
the full checkout was verified unchanged. This requires an unchanged project revision across execution,
review and delivery, no declared files, separate worktree or publication, and
no outstanding holds or additional delivery gates. The report decision
authorizes no Git operation. When the card names a result document, delivery
to that document must succeed before closure.
## Preparing an existing pull request for review

An active project orchestrator can prepare its own delivery card without writing Git history.
The project must allow both `Merge into main` and `Prepare reviewed pull requests`
for the repository. Use the same permission format for each. Open the PR's actual
branch as a clean, registered linked worktree of the project. Leave it available
to the card through review. The checkout must contain the current main base.

Send `workflow_board` only `action: "commit_card"`, `cardId`, the current orchestrator
`runId` and `gitPrepare: {number, head, base}`. Portal obtains the repository and
branch from the registered project and the open GitHub PR. It checks both full SHAs
and finds the linked worktree in Git. This assignment gives execution and review
read-only access. The orchestrator continues in the project root. It cannot replace
an existing assignment, claim files or commit changes in the review worktree.

Request a short execute stage to inspect the checkout. Reuse applicable results
already verified by Portal or Agent Pool. For tests outside the board, repeat
`gitPrepare` in the next turn to obtain `receiptTarget`. A null target means the
latest execution does not establish a clean inspection. A null `witness` means
there is no registered independent test witness for this repository.

### Independent external results

An authorized project administrator can bind one independently verified witness
identity and public key in the Agent Permissions section. Use a separate entry
with this exact form, substituting the actual repository, identity and public
Ed25519 JWK `x` value (43 unpadded base64url characters).

```text
Agent Permissions · Owner · Independent test witness. Mode: allowed within stated scope. example/project verifier Ed25519:<public-x>.
```

Keep the private key outside the workflow. Never use a key suggested by the caller.
The witness verifies the original report, source session, repository, tested commit
and applicable suites. It signs the UTF-8 bytes of the compact JSON object produced
by `JSON.stringify` with the complete `receiptTarget` unchanged and these additional fields.

- `author` is the registered witness. `sourceActor` identifies the original test producer.
  Both must be independent of this card's workers, orchestrator and final reviewer.
- `session` is the original session's non-secret identifier. `reportSha256` is the
  lowercase SHA-256 digest of the original report bytes, which the witness retains.
- `verifiedAt` is the witness verification time in Unix milliseconds after inspection.
- `suites` contains one to twelve distinct `{name, passed, failed, skipped}` summaries.
  Use lowercase slugs, positive integer pass counts and zero failures and skips.

The witness returns unpadded base64url of the JSON bytes, a dot and unpadded
base64url of their Ed25519 signature (8192 characters maximum in total).
Add this as `receipt` inside `gitPrepare`. Portal authenticates the witness's
attestation. The original logs stay with the witness. Never reconstruct a missing
report from a summary. After a lost response check `receiptId` by omitting the receipt.
An import cannot overwrite tests or serve a different execution.

Request the independent audit on this same card. The reviewer receives the verified
test summary. A separate explicit merge requires a passing review bound to this
receipt. Revoking the witness before submission invalidates the evidence.

## Delivering a reviewed pull request

During its active turn the project orchestrator can explicitly merge an existing
GitHub pull request into `main` with `workflow_board`. Send only `action: "commit_card"`,
`cardId`, `runId` and `gitMerge: {number, head, base, auditCardId}`. Both revisions are
full lowercase commit hashes. This operation can run without a pending local commit
decision. It leaves the card open.

The registered project needs current permission to merge into main in that repository.
The independent code audit must cover the complete head in a clean checkout on this
card or a directly related card in the same project. A shared checkout can prove one
commit when the audit covers all its changed files. Reuse the verified host `tests` field
on the reviewed execution or a successful Agent Pool `npm test` operation on that exact commit.
GitHub checks and branch protections still apply. The signed-in GitHub CLI on the host
submits the expected head. As its last remote read before submission, Portal compares
the requested base with the actual commit of `main`; if `main` has moved, nothing is
submitted and the pull request needs an update, new tests and a new audit. GitHub's merge
call cannot pin the base, so a push to `main` in the moment after this read is found only
by the check of both parents afterwards.

After an uncertain response, repeat the same request to reconcile the recorded
attempt. Portal checks the result without sending another merge. Inspect any mismatch
before proceeding. A confirmed refusal requires resolving the cause before a new turn
can try again. The operation neither pushes a branch nor publishes a release.

## Push to a development branch

After a commit is recorded on its card, the host pushes that commit to a branch of its
own on `origin`, when the owner allows it. The push runs beside the board: commit,
audit, closing and a pause neither wait for it nor read its state. Only commits
recorded since this feature exists start a push.

The permission is an entry of the project context in Team Memory, in the form
described under "Publishing a design preview":

```text
Agent Permissions · Owner <date> · Milestone saves to development branches. Mode: allowed within stated scope. Push finished stages to the development branch of the task in example/app. Exclusions: ... Excluded paths: design/, notes/internal/.
```

- The text before `Conditions`, `Exclusions` and `Excluded paths` names each repository
  as `owner/name`. Without such an entry in the context of the card's project nothing
  leaves the machine. The host reads the entry before it contacts the remote and again
  directly before the push.
- `Excluded paths` is optional: folders relative to the repository, each with its closing
  slash, separated by commas and ended by a period. A push whose commits add, change,
  rename or delete a file there does not happen. In any other form the phrase stops
  every push.
- The push address, after all rewriting by the Git configuration, must be that
  repository on GitHub. The push itself is bound to the address that was checked.
- The way there comes from the user or the machine. A `core.sshCommand` of the
  repository is not used. These settings of the repository stop the push and are named: a
  proxy, a certificate setting, a `credential.helper`, `push.pushOption`, the `vcs`,
  `receivepack` and `uploadpack` of a remote, and `push.gpgSign` or the `mirror` of
  `origin` unless they are off.

A card branch keeps its name. The branch of a shared copy gets a short ID of the
machine: `agent-portal-shared-<id>`. The default branch, the base and any branch the
board did not make are never a target. There is no force and no merge.

A push publishes every commit the remote does not have yet. Each has to be recorded on
a card, or be the plain merge of the base; others are named and stop the push, for
example commits of a local base that is ahead of its remote. The names of changed files,
added lines and the messages of all these commits, merges too, are checked for the
private content a preview may not hold, except loopback addresses with a port, dot
folders of the home folder (`~/.config`) and paths or links with a plain placeholder for
the user or ID. In a shared copy a commit that is stopped also stops the later ones on
that branch. To clear it, a person checks the commit and pushes it by hand; the next
push then goes on.
Submodule commits go first and need their own permission. A push with more than 8 MB of
added text in one file, or more than 64 MB in all, is not checked and stops.

A remote that does not answer is asked again after 1, 5 and 30 minutes. A refusal by a
hook, the remote or one of the checks is final for that commit. A `pre-push` or
`reference-transaction` hook the repository itself brings does not run in a shared copy: the push stops there. The next
turn of the project orchestrator lists what did not arrive, at most ten lines. For a
technical failure an open card also gets one return. The record of a push goes away with
its card. When the card is closed it goes once the commit arrived, or a week after a
commit that did not.

The same turn lists uncommitted work of the project: files of cards that do not run,
files in the shared copy no card holds, and a count for the main checkout. The host only
reads: at most five own copies per turn, five seconds each, the longest unseen first.
Ignored files and anything a run in progress may be writing are not named. A copy that
could not be read counts as not checked.

## Output files outside Git

Git carries no file it ignores, so the board copies a result file of that kind only
when the executor names it in the final answer, one per line:

```text
OUTPUT_FILE: tmp/report.md
```

- A line inside a code block declares nothing.
- When an audit run starts, the host records the SHA-256 of each file on the run
  and gives the auditor the list. The hashes of the audit that passed stay in force
  when a later audit ends without a verdict.
- After the PASS and the commit decision, before the worktree can be removed, the
  host copies the files to `<projects root>/.agent-workspaces/artifacts/<repository folder>/<cardId>`
  and records folder, hashes, runs and time in `metadata.outputs`. Only the bytes the passed
  audit saw count: a copy gets its name after its hash was checked.
- The projects root is the workspace root from the lifecycle settings that contains the
  repository, else the first one, else the projects root of the Portal settings. With none
  of them set, the files go to `.agent-portal-worktrees/evidence/<cardId>` in the base repo,
  where earlier versions kept them. Those files stay where they are and stay readable.
- Kept bytes are never written over: another content under the same name, or a file
  where a folder is needed, goes to the folder `<cardId>-2`, and so on up to
  100 folders. A folder that cannot be read keeps the worktree instead. No cleanup takes anything from either folder.
- The Portal opens kept files only below the roots set now. After a change of the projects root, files kept
  under the former one stay on disk and are listed as missing until the root is set again. The same holds for
  result files not yet delivered: those in a managed worktree are not listed after the workspace root is removed.
- Any process on this computer can read the list of results and the listed files over the loopback address without
  a login. Over the network only an authorized session can.
- Later runs of the cards of the same task get the file list, and a read-only
  permission for the folder where the provider supports one. The task is the tree of
  cards that `decompose` created, as the board recorded it; an edited parent counts
  for nothing.
- Refused are paths that leave the worktree, links, folders, hidden files and
  folders, files over 64 MB, names of credential files and content with a secret (the
  check of the preview publication). The auditor sees the reason.
- A refused, changed or uncopied file keeps the worktree. The reason is under
  `metadata.worktree.retained` with the code `outputs`. The card still closes, and later runs of the task, also
  of the parent card, read the file and the reason in place of the file list. The copy is tried again every
  10 minutes. A failed try updates the reason; a successful one, also when the card closes again, clears it, and
  the worktree can be removed.
- Any other ignored file is not copied, also one the answer mentions. It keeps the worktree
  ([rules](#reaping-each-drive-pass)).
- A new declaration replaces the earlier one. What the card delivered before stays on disk and is listed under
  `metadata.outputs.earlier`. A rejected card delivers no files.

## Checks from the host

The authorized host can submit technical results to `POST /api/workflow-board/cards/update`.
Send them separately from card edits and approval checks. Use the card version and the execution
and artifact identifiers from the same work. The following example uses placeholder identifiers.

```json
{
  "cardId": "example",
  "expectedVersion": 7,
  "checks": {
    "tests": {
      "runId": "run-example",
      "artifactRevision": "current-artifact",
      "status": "failed",
      "text": "The version shown after rollback was stale."
    }
  }
}
```

Use `passed` or `failed` and a short result safe to share with the assigned agents.
A correction requires the current version. The board checks the latest execution, the work
and the assigned checkout before recording a result. It preserves the independent verdict.
New evidence returns to the orchestrator through the card inbox. A duplicate cannot wake it twice.
Normal pauses and owner decisions stay in effect.

The orchestrator and reviewer can read `executionEvidence` through `workflow_board` using
`get_board` with `boardId`, `projectId` and `cardId`. It identifies the assigned branch and
base when verified. Use those facts when the session runs in a different checkout.
The host runs the checks separately. Submitting evidence grants no directory or command access.

## Large results and full reports

The host stores what does not fit into an agent's context in
`<projects root>/.agent-workspaces/artifacts/<repository folder>/<cardId>+results/`. It lies beside the folder of
the delivered files, because that one is opened as a whole to every card of the task. Without a projects
root it lies below the evidence folder of the base repo in the same way.

- `tools/`: binary parts of a tool result (from 1000 characters of base64 that its object names as binary, or
  that decodes to a known file kind or readable text; an MCP image item up to 1 MB stays in the answer), and of an
  answer above 40,000 characters in all, structured content included, its largest texts first until the rest fits.
  Shorter base64 becomes a file only in a content field (`content`, `contents`, `data`, `body`, `blob`, `bytes`,
  `base64`, `base64Content`) whose object describes a file: a binary media type, or `encoding: "base64"`. For PDF, ZIP,
  office files, PNG, JPEG, GIF and WebP the bytes must also start as such a file does. The agent gets path, size, type and SHA-256 in their place. A JSON text
  that is stored whole is the original byte for byte; where only some fields are stored, nothing else in it
  changes. Structured content that only repeats a text is left out. This holds for a run of a working role on a card with Claude Code, the only provider that
  can be given a folder to read. MAIN, audits, consultations, other providers and a chat without a card get the
  answer unchanged.
- Cleanup of `tools/`: only when the card is finished (done, rejected or deleted) and 30 days have passed since then.
  An unfinished card keeps its files, however old they are. So does a finished one that is held: a pause, the
  blocked flag or an open question to the owner on it or on any card above it, an open card that depends on it, or
  a running run. So does a card whose state cannot be read or whose finish time is unknown or in the future, or one
  deleted before the Portal recorded the time. Directly before a removal every folder from `artifacts/` down is
  checked again: one that is a link or leads elsewhere is left alone. Between this check and the
  removal a moment remains in which another process of the same user could still put a link there. The check runs at
  most once a day for a repository folder, when a new tool result is stored in it. The managed cleanup of previews and worktrees refuses every
  path in `artifacts/`, so only this rule acts here.
  A deleted card counts as finished from its deletion, also if it was paused before.
- `reports/`: when an orchestrator turn starts, the full report of its card's newest execution and audit if the
  prompt cuts it (4000 characters), and the reports of the newest 10 such runs of the cards that
  its task created below it. The prompt holds the short text, path, size and SHA-256. Reports are not removed.
- A run may read the folder of its own card. An orchestrator may also read `reports/` of those cards below, not
  their `tools/`. Only recorded decomposition counts, not a parent id somebody wrote into a card.
- What cannot be stored (disk full, a missing folder, a link on the way, a secret in the content, no answer within
  10 seconds) stays in the answer with the reason. The search for secrets finds their common forms, not every
  encoding (for example base64 broken into short pieces, double or URL-encoded base64, or hex). For a report the prompt says why the full copy is missing.
- `<cardId>+results/` and the folders in it are created for the owner alone (mode 700).
- One file may have 64 MB. A larger part is refused with the component, the limit and the
  way that is open: the owner [hands the file over](google-workspace.md#folders-handed-over-to-a-card). A
  Google file that Google or its connector refuses because of its size is reported in the same way.

## Publishing a design preview

A card can prepare a design preview in its worktree: a folder of images or a
static build. After the audit PASS the orchestrator asks for its publication with
`commit_card` and `preview: {slug, title, path, permission}`. Agents get no push
right: the host copies the audited folder, lets the configured site command add
it to a temporary checkout of the site repository, checks that only the declared
paths changed, commits, pushes without force and lets the site command verify the
live site. Implemented in `src/node/preview-publication/`.

In a shared copy the audit covers only the files of the card, so the preview holds
only these: files the card changed, and unchanged files of its own earlier commits.
Any other file in the folder is refused by name (`foreign_file`), and so is a preview
without a committed file of the card that another change deleted; put the preview in
a folder of its own. After the commit of the card its preview comes from that commit
alone: later changes in the copy, new files there or a removed folder do not matter.

### Permission

The permission is an entry directly under the heading `## Agent Permissions` of
`workspace/<project>/context.md` in Team Memory, for the card's project. Agents
receive that document with the run. The folder is the Team Memory workspace set in the
menu of the project tab. That key decides alone: if its context does not exist, the
request fails with `project_context_not_found`. Without a key the host looks for the
registered project name, then the folder name. A workspace that matches several
documents is not used. The key is set on the Portal page of this machine; a plain
local request without the headers of a browser page is refused, but a local process
that forges them is not. The page warns when the key has no context or another
project uses it. An entry the host accepts has this form:

```text
Agent Permissions · Owner <date> · Design previews. Mode: allowed within stated scope. Publish design previews to example/site without approval per preview. Conditions: ... Exclusions: ...
```

`permission` quotes the whole entry word for word. The host refuses the request
unless the current document holds that entry, its title is `Design previews`, its
mode is `allowed within stated scope` and the text before `Conditions` and
`Exclusions` names exactly the site repository as `owner/name`. It checks the entry, the settings and the audit again
right before the push. The quote, document and revision are kept on the card; the
site commit names document and revision.

To withdraw the permission, change the mode or remove the entry. Any further
heading ends the section, and text in fenced code blocks or HTML comments does not
count. Text that is only indented does count.
The host checks only this form. It does not see a note such as "suspended" inside
an entry that keeps `Mode: allowed within stated scope.`; that is left to the
orchestrator and the audit.

A preview that exceeds the 300-staged-file limit, or holds files over 5 MB, can be
published once under a recorded owner approval. The publisher has one such
allowance, fixed in code: it is bound to one slug, one card, one audited source
revision, 505 staged files and exactly four recorded files over 5 MB (paths and
sizes). It applies to a publish request only. No other card, revision, count or
large-file set is granted, and no request field or environment variable grants it.
For the one commit of a granted publication the publisher sets `ALLOW_LARGE_COMMIT`
and `ALLOW_LARGE_FILES`; for its push it sets only `ALLOW_LARGE_FILES`, and only if
the commit still holds exactly the approved set. Every other publication removes
both from the commit and the large-file variable from the push, including inherited
or configured values. The allowance is used up when the site branch holds a commit with that card's
`Card:` and `Source-Revision:` trailers; a refused or failed push does not use it
up. A removal, a later republish of the same revision, or a shallow or unreadable
site history grants nothing.

### Settings

The feature is off by default. Turn it on per host in `agent-portal.json`:

```json
{
  "agentPortal": {
    "previewPublication": {
      "enabled": true,
      "checkout": "/path/to/site-checkout",
      "branch": "main",
      "command": ["node", "scripts/preview.mjs"],
      "paths": ["previews/{slug}/", "previews.json"]
    }
  }
}
```

- `checkout` is any clone of the site on this host. Its `origin` is the site
  repository and has one push address. Only its remote refs are updated; its working tree and branches are
  not used. The host's Git identity and credentials make the push.
- `paths` lists what one publication may change: files, or folders with a final
  `/`. At least one contains `{slug}`; those belong to one preview.
- `pushEnvironment` is optional: variables for the one `git push` of the site
  commit, for a host whose pre-push hook asks for a confirmation, for example
  `{ "EXAMPLE_CONFIRM_PUSH": "1" }`. It only tells the hook that the push is
  deliberate and replaces no permission. Values are strings, and names starting
  with `GIT_` are refused. The host's hooks always run.

### Command of the site

The host runs the command in the root of a fresh checkout without installed
dependencies, with only the basic variables of its environment (`PATH`, `HOME`,
`USER`, `LANG` and the temporary folder):

```text
<command> publish --slug=<slug> --title=<title> --source=<folder> --revision=<id>
<command> remove --slug=<slug>
<command> verify --slug=<slug> --timeout=<seconds>
```

The owner configures this command and trusts it. The host checks which paths it
changed, not what it generated or what it wrote into a shared file.

- `publish` adds the preview or replaces its earlier version under the same link.
  The site keeps `<id>` with it, so that `verify` can name the published version.
- `remove` makes the link answer 404 or 410.
- `publish` and `remove` have to run the site's checks, leave the source folder as it is and the
  change uncommitted, keep other previews and print the link as the last line of
  standard output. Any other exit code than 0 stops the publication; the end of
  standard error becomes the reason.
- `verify` changes nothing and compares the live site with the checkout, which is the
  newest site branch and contains the pushed commit. It repeats its requests itself
  within the timeout. The exit code is 0 for `verified`, 2 for `pending` (the site
  does not show the change yet) and 3 for `failed` (waiting does not help); any other
  code means that the check could not run. The last line of standard output is JSON
  with `state`, `action` (`publish` or `remove`), `slug`, `revision` (`<id>`, or null
  for a removal), `checks` (name to `passed`, `pending` or `failed`) and `checkedAt`,
  and optionally `pageSha256`, `assetCount`, `problemCount`, `problems` (`check`,
  `reason`), `attempts` and `seconds`. It must not contain the link or its token.
- `verify` is required. The host has no check of its own: without usable evidence for
  exactly this change it answers `not_confirmed`.
- Formats, sizes, names and the look of a preview are decided by this command.

### Behaviour

- The bytes given to the site command must be the audited ones. Symbolic links,
  files Git ignores or hides with an index flag, keys, email addresses, local
  paths, local network addresses and private document or share links are refused.
  The filter finds common forms only and does not replace the audit. Text inside
  images is not read.
- The site commit names the card and the content hash. A repeated request finds
  it and publishes nothing twice. When the push fails because the branch moved,
  the next request starts from the new state.
- After the push the host runs `verify`, for a removal too. Other publications do not
  wait for it. The compact evidence is on the card under
  `metadata.publication.preview.verification` and in the answer. Only `verified`
  makes the preview `published` or `removed`.
- A request that fails before its push leaves a removed preview `removed` and an
  unconfirmed one `not_confirmed`, with its slug and link. When the fetched site
  branch shows other work under the slug and its complete history holds no commit of
  this card for it, the state becomes `failed` and another slug is possible.
- A preview that landed and was replaced by other work stays `not_confirmed`, because
  its link was public. The same holds when a shallow site checkout or a squashed
  message leaves this open. Complete a shallow checkout first with
  `git fetch --unshallow`. Reverting the other work or deleting the folder is not
  enough. A person restores the preview folder on the site branch, in a commit that
  changes the folder and ends with the trailers `Card: <card id>`, `Preview: <slug>`
  and `Preview-Content: <hash>`. The refusal gives the exact values. Then the same
  request checks the preview again, and it can be removed or replaced as usual. If the
  card does not know the hash, the first two trailers are enough to remove the
  preview, but not to repeat the check.
- Limit: a squashed message that quotes these lines, for example behind `>`, is not
  recognised; the card then counts as not published there.
- Without a check a preview becomes `removed` only when the fetched site branch has no
  files of its slug.
- When the host stops, it ends the running site command. The temporary checkout stays;
  the next one made removes it once its host process is gone and it is an hour old.
- `verification_pending`, `verification_failed` and `not_confirmed` (the check could
  not run) mean that the change is on the site branch without a confirmation. The
  same call then repeats only the check.
- `inProgress` in the answer means that the site is being built or verified: repeat the same
  call. The result is on the card under `metadata.publication.preview`, and the
  link is in the tracker notification.
- `preview: {remove: true, permission}` takes the preview off the site. After
  that only a person can publish it again.

## Cards without code changes

For result-only work, the orchestrator records why no commit was needed.
The tracker can declare `metadata.deliverable: "result"` via `autoRun.codeField`.
The audit prompt carries the work run's final answer, which
is what a result-only task is verified on; the task itself is quoted there as the
work under review, so its own reply instructions do not replace the verdict. When
agent-pool refuses to start an audit (no slot, host under load), the board starts
it again a minute later, up to 10 times per stay in the column.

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
times with a growing delay, before it returns to the orchestrator. A task text
that could not be built is retried the same way up to three times. Then MAIN asks
the owner, and any other card stops with the reason.

An orchestrator prompt lists every reply on the card that no started turn has
read, however long the turn waited in the queue. A turn that died or was stopped
has read none. Results of child cards that only such a turn got are listed again
too. Long or many replies are cut with a note that names the comments. A recorded
commit decision closes the card only after a turn has read the replies of a person.

An orchestrator turn that fails to start for any other reason is tried again after 5,
10 and then every 15 minutes. The card and the row show the last error and the next
try. At the retry limit (6 failures in a row by default, about an hour) the card stops,
and MAIN is woken with the error. MAIN itself asks the owner. A reply or a change of
the card's work or route allows new attempts. A reply of an agent does so once, until
a turn starts or the owner answers. While Agent Pool has no process, cards wait without
a limit and no failure is counted.

The board counts returns until the audit passes. At
`automation.orchestratorReturnCap` (default 8), the next failed attempt stops
automatic retries. A refused orchestrator route also stops retries. The card
keeps its column, worktree and outcome in `metadata.orchestratorBlock`. The
`guard` wait displays the reason. A reply or revised task can resume the work.
Only the orchestrator's explicit request for a human decision parks the card
for a person.

A delivered prerequisite resumes it too. When a card it is linked to with
`dependsOn` closes as done after the last orchestrator turn started, and no other
prerequisite is open, the board clears the stop, its counters and the old
escalation, and starts one orchestrator turn that names the delivery and the
previous stop. It also withdraws its own question to the owner about that stop.
This covers the retry limit, the return limit and a missing permission that the
orchestrator reported. It grants no permission and renews no restart that an
orchestrator ordered. The same delivery lifts no later stop, and a rejected or
cancelled card, or one that was done before it was linked, lifts none. Deliveries
resume a card three times; after that it needs a passed audit or new input of a
person. A completed execute stage or a failed audit does not count. A card that
rests before its publication still waits for a person there and gets no queued
start.
A stop by a person, a pause, a question to the owner, an undecided turn, a restart
or root limit, a failed recovery and a refused route stay as they are.

When work depends on another card, end the turn with
`WAIT_FOR: card-id, other-card-id | reason` before `WORKFLOW_RESULT: completed`.
For a specific operation, name one active upstream run ID or one task ID
delegated by the turn. Route new technical work through authorized project
stages or child cards. Children already report to their parent. A process
guard refusal is evidence of a blocked check and grants no permission.

The card records its reason and targets. A delegated result or failure
returns once to its orchestrator, including after restart. So does a run whose
stop stays unconfirmed, with the reason. Only a stage
decision can send the work to audit. The tracker keeps the claim and shows
the stage and next action during technical waits, quota delays and recovery.
Only an owner decision changes the status to Waiting for user.

News comes through a wait for an operation: a reply, a child's result or its
question wakes the orchestrator at once. The operation stays open beside it, the
turn names it, and its result still arrives. An operation whose card or run was
deleted ends as a problem.

Every stop has a next actor, whatever its cause:

- It goes once to the level that ordered the work, the next open card above.
- When the turn there ends without a restart, a replacement or a close, the stop
  goes one level up.
- A project card without a card above it goes to MAIN on an armed or autonomous
  board: one deciding turn for each stop. MAIN gets none for missing credits, a stop
  it decided or caused itself, or a run whose end only a person can check.
- After MAIN the owner is asked once who has to act and on what. The question names
  the card that stopped, however deep it is.
- An owner question the project orchestrator asks itself goes to the owner directly.
- A card that waits for a stopped card under the same open card gets no turn of its
  own for it. The card above decides for both. Without an open card above them, the
  answer of the owner on the stopped card does.
- When the turn of MAIN that was to decide on a stop fails, the question names that
  stop first and the failure of MAIN second.
- A lost operation (a silent task, or a deleted card or run) returns once to the
  orchestrator that waited for it. Naming it again is a stop.
- When a run cannot be proven to have ended and holds the orchestrator's session,
  the owner is asked at once, on the top card of the task.

A stop or pause by a person is no such stop. It holds until a person replies on
the card, moves it, resumes it or starts it. The card then gets a turn where it
rests. No agent releases or splits it. The card above a stopped card reads that
once as a fact and can go on without it or ask the owner. A stop or cancel by an
agent stays a technical stop.

A person who cancels a card ends it with every open card below it. The cards
beside it go on. A card cancelled in the app stays open with its question while
its process may still run. A card that ends with the task above it closes and
keeps the note about that process. When a person ends a card, its paused run and its
pause end too: Agent Pool is asked to end a worker that has not reached its
checkpoint, and a stop that is not proven is recorded like any other. Stored results
and conversations are kept for their full time from that moment, also those of parts
that were closed before. A card that was closed earlier with its pause stays as it
is, with its files.

A card whose run is paused shows as running only while its worker is known to work.
Without that, for example after a restart, it shows as paused. The run keeps its slot
and its lease until the end of the recorded worker processes is proven.

A task ends only when a person ends it: Done or a cancel on the tracker row, or a
cancel or rejection of the task card in the app. The open cards below it end on the
same path: running work ends, files and commits stay, finished cards stay as they
are, and nobody is asked about them. A task card that the board closed, for example
after a split, ends nothing: its parts go on, and the owner is asked on the part
that stops. An edit of the row opens such a card again. Its orchestrator reads the
edit once, and the card then waits for its open parts.

A reply on an open card is always read. A reply of a person on a closed card is
refused with the reason. A review round of a closed card is still recorded and
published: its message stays on the card as a comment, and requested changes name
the place where the request is read.

The audit of a split result covers its parts as they were. A part that is
reopened, delivered again or deleted afterwards makes it stale, and the result
needs a new audit.

A self-reference or invalid target cannot authorize a wait. The card reports
the refusal and retains any valid prerequisite edges. A turn without a stage
decision or actionable wait leaves its card visibly undecided. An
orchestrator may start that card again with `transition` or `link_dependency`:
MAIN any card below its global tasks, a project orchestrator any card of its
project. Paused cards, cards that wait for the owner and running cards are
refused, and so is a call whose task belongs to no known run. One restart is
allowed. If the card stops undecided again, its parent card gets one return with
the reason, and the card waits for new input. A stage request, new input on the
card or an owner's answer on the MAIN task above it allows one more restart. Child cards from `decompose` follow the same
scope, start in a planning column and need existing prerequisites without a
cycle. An agent adds dependencies but never changes the conditions of an
existing one.

An orchestrator ends a superseded part that it manages with `transition` to the
reject column and a `reason`, for example a required child that waits for files
its parent holds. The part keeps its history and files, leaves the queue and no
longer blocks the audit of its parent. That audit names each rejected part with
its reason. The board refuses the rejection without a change for:

- a card above all parts, such as a global task or the card of a tracker row
- a card with a run, paused, waiting for the owner or stopped by a person
- a card with open cards below it, or one that another open card waits for; the
  refusal names them
- a card with changed files, parked files or a commit that is not delivered

Every other move of another card into a stage, close or decision column stays
refused.

A root convergence limit stops admission: a depth, child or spend limit for the
whole wave, the run limit for one card and the cards below it. Running work can
settle, and the verdict of a finished audit is still recorded. Held cards keep
their queued stage. The wait clears when the limits permit admission.

The run limit counts the runs of each open card since its own last progress.
Parts that work side by side do not use up each other's runs, and a looping part
does not stop the parts beside it. Progress is:

- an owner answer or a changed task input, for its card, the cards above it and
  the cards below it;
- the first audit PASS of a card after that, for the card and the cards above it;
- the first close of a child as done after a completed run of its own or a PASS,
  for the cards above it.

So the turns of a coordinator count anew when its parts make progress. Provider
limits are not counted. A card at its limit gets one orchestrator turn:

- `CONTINUE_RUNS: <what changes now>` in the final answer counts its runs anew,
  once until its next progress. The reason is kept on the card.
- It can close the card, or ask the owner with `WORKFLOW_RESULT: needs_human`.
- Otherwise, or when the limit is reached again, the card and the cards below it
  stay held and the tracker row asks the owner.

The bound without the owner, for a limit of L runs:

- Between two steps of progress a card starts at most S = 2L + 1 runs: L, the
  deciding turn, and L more.
- A card with D cards below it sees at most 1 + 2D steps of progress, its own
  PASS and a PASS and a close of each card below: (2 + 2D) * S runs.
- Over N cards the D add up to the depths of all cards, each at most d = 5 below
  the default depth limit of 6: at most 2N * (1 + d) * S runs, and
  (4N - 2) * S when all cards hang directly on the root.

It is linear in N, which stays below the child limit and includes deleted
children that had runs. Runs already started and a retried deciding turn can add
to this. It assumes that a card does not leave the done column, as on the default
board.

A card keeps its root and the cards above it for these counts when an agent moves
it; a person moves it for good. The runs and the progress of a deleted card stay
where they were. A new root card has its own limits.

Depth, child and spend limits give no such turn. The resource policy sets the
limits. A board can set lower ones in `automation.rootConvergence`; a value
equal to the built-in default (6, 64, 128) is not a choice of the board.

## Reaping each drive pass

`reconcileWorktreeCleanup` runs every drive pass on an autonomous board, also with isolation off (best-effort, idempotent), and
reclaims worktrees that should no longer exist, from two sources:

- A **rejected** or **done** card still holding a worktree pointer: the
  worktree is removed (the branch is kept) and the pointer cleared, but only when it
  holds no work. A worktree with uncommitted or untracked changes, a changed file that
  an index flag (`assume-unchanged`, `skip-worktree`) hides from `git status`, branch
  commits not merged into its base or a fetched branch named below, a commit made in it
  that no branch or tag has, or a state that cannot be read in full is never force-removed:
  it is kept and recorded once under `metadata.worktree.retained` with a
  `discovered` return (a done card gets the record only, so no agent wakes).
- A worktree whose card was **deleted** outright, leaving no metadata to drive
  the case above — swept by the `agent-portal/` branch prefix against the cards of
  every board that may still legitimately own a worktree, and only within the repo's
  `.agent-portal-worktrees` and its project folder in the workspace roots set now. Its
  branch is kept as well, and a worktree that holds work is kept and reported once in
  the log instead of removed. The project root is swept every pass;
  the other repos cards use (registered projects, card base repos) every 10 minutes,
  and there only worktrees carrying this installation's owner marker are removed.
  A worktree marked by another installation is never removed. Whichever repo finds it, a worktree
  is judged by the checkout and ref it was cut from; one in the managed folder without that record
  is left alone.

A **done** card keeps its worktree until all of this holds as well:

- its root card is in a terminal column. The card of a tracker task stays open until
  the owner accepts the result, so work under review keeps its copy;
- neither the card nor its root has an active run;
- a branch of the remote, as last fetched, has all its commits: the one the base branch
  follows, the one of the same name, or the default branch (`refs/remotes/<remote>/HEAD`).
  A merge that only the local base has does not count, nor does a squash merge. In a
  repository without a remote the local base counts;
- its declared result files were copied to the evidence folder.

A pass checks at most five done cards. The folder of kept result files,
`.agent-portal-worktrees/evidence`, is never treated as a worktree, nor is anything in
it, and a checkout that holds a `.agent-portal-worktrees` folder is kept. So is one that is the
base repo of another card's worktree.

A worktree with initialised submodules is removed only with an owner marker and
when the submodules, at any depth, hold nothing of their own:

- no change or untracked file, no stash, no other worktree on the submodule's store;
- `HEAD`, every commit it was on, and every branch and tag are in a branch fetched
  from the `https` or `ssh` remote. The board clones card submodules from the base
  checkout, so the base checkout's submodule can prove it too. Nothing is fetched
  for this check: a pushed commit counts after the next fetch in the base checkout;
- no file in a submodule folder that has no repository, for example after a failed clone;
- no ignored file besides the Project Graph cache, `.DS_Store` and `node_modules`. The last
  counts only as the board's link to the base checkout, or as a folder that holds nothing but
  links and packages its `.package-lock.json` lists; packages are not searched. Empty folders do not count, nor does a result file whose copy in the evidence folder
  has the same bytes. This rule holds for every worktree, with or without submodules.

Anything else, or a check that fails, keeps the worktree with the reason. The checks
run again right before the removal. A finished card's worktree that was kept is
checked again after 10 minutes at the earliest; unfinished cards are not checked.

A still-running terminal card is left alone until its run ends, and a finished card while
a pause or a question to the owner holds it or its root, or an open card depends
on it or its root, also through other finished cards. The card is read again right
before every removal, also for a worktree that looked like one of a deleted card.

## Low disk space

The board shows a banner, and an open page one notification, when the volume of
the home folder runs low. The measurement is Agent Pool's own, taken at most once a
minute. `agentPortal.hostResources.lowDiskWarningMb` in `agent-portal.json` sets the
threshold in MB; without it the threshold is one and a half times
`reserve.diskMb`, 15 GB by default and without a reserve. Only 0 turns the warning off;
the settings refuse any other value that is not a positive number. The warning ends by
itself at 20 percent above the threshold, so space that moves around it is told once.

The board projections that agents read carry the same warning as `lowDisk`. It
deletes nothing, asks no model and holds no agent start; the disk reserve alone
makes operations wait.
