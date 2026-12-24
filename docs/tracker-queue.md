# Tracker queue

The `tracker-queue` plugin lets an installation take tasks from a shared task tracker. Each installation has a worker id; it picks the tasks assigned to that id, claims each one so that no other installation runs it, runs it as a workflow board card and writes the stable task id, the session id and the result back to the tracker.

## Configuration

In the portal config (`~/.agent-portal/agent-portal.json`, or `PORTAL_CONFIG_PATH`):

```json
{
  "plugins": {
    "tracker-queue": {
      "enabled": true,
      "workerId": "my-worker",
      "source": {
        "type": "json-file",
        "path": "/path/to/tasks.json"
      },
      "fields": {
        "id": "Task ID",
        "assignee": "Agent",
        "status": "Status",
        "title": "Task",
        "description": "Details",
        "claim": "Claim",
        "session": "Session ID",
        "startedAt": "Started",
        "finishedAt": "Finished",
        "notification": "Notification",
        "output": "Output"
      },
      "claimedPatch": {
        "Status": "In progress"
      },
      "cardFields": {
        "resourceGroup": "Resource Group"
      },
      "donePatch": {
        "Status": "Done"
      },
      "columnId": "ready"
    }
  }
}
```

- `fields` maps each role to the tracker's column name; unset roles use the role name. Map `startedAt`: it tells a started task from a new one (see [Starting and continuing](#starting-and-continuing)). `startedAt`, `finishedAt`, `notification` and `output` are only written when mapped; `session: ""` leaves the session id unwritten.
- `progress`, `stage` and `lastUpdate` show the run on the row and are written only when mapped (default `""`). `progress` is a percentage (written as `40%`; the Google Sheets source writes the number 0.4): 0 when first claimed (a task that continues keeps its value), 40 in execute, 75 from audit on, 100 when done. A decomposed card shows the closed share of its descendants across boards (a rejected child counts as closed), below 100 until it closes; adding children can lower it. `stage` is one line: the active column and active child (for example `Execute: API`), the wait reason (`Waiting: capacity`, or `Waiting: dependency on #12` with the number or title of the upstream task), the column where the card rests until the orchestrator decides (`Audit: waiting for the orchestrator`), `Paused by owner` while the owner pauses the task, `Released` or `Cancelled` when the task leaves this worker, `Done`, or `Failed: <reason>`; a failed task keeps its last percentage. `lastUpdate` is the time of the last claim, stage, progress or wait change, and of each claim renewal, in the configured `dateFormat` (a native date-time on Google Sheets). A poll that changes nothing writes nothing.
- Text the owner wrote in the `stage` column before the claim (a start condition, for example) is kept with the task and stated in the card description, through later revisions and restarts, while the column shows progress. New text the owner writes there before a later claim replaces it. A text the queue wrote is never taken for the owner's. The column does not need to be in `contextFields`, and is ignored there.
- `fields.commitId` names the column for a full commit SHA or a comma-separated list from the reviewed decision. By default the queue uses `Git commit ID` when the header exists. An empty mapping disables the write. The final update writes both this field and the notification. An explicit `no_commit` clears the field and names the reason in the notification. Without a decision or commit evidence the field is unchanged.
- A tracker without claim or session columns can share them: `claim` with `notification` (the claim shows while the task runs, a waiting note follows it on the next line, and the result message replaces both) and `session` with `output` (the session id shows until the output replaces it). A note a person left in the shared claim column of a free row is overwritten by the claim.
- `cardFields` maps row fields onto the card: `priority` (`critical` or `urgent`, `high`, `normal` or `medium`, `low`; other values keep the board default), `acceptance` (one criterion per line, list markers dropped; replaces the default criterion) and `related` (task ids separated by commas or lines, kept in the card's tracker metadata as a reference, not as a dependency). The card description names the task number, the project and the related tasks of the row, with the cards of related tasks already on the board, so the first run sees them.
- Map `cardFields.resourceGroup` to an optional column containing a lowercase group ID such as `free-pool`, `balanced` or `agy-free`. Each host resolves that ID to its local role settings. Set a provider and an exact model for MAIN, orchestrate, execute, audit, consult, subagent and any custom roles before activating a group. Flat lists and placeholder models (`default` or `auto`) are incomplete. A blank cell uses the active host group. If the group is unavailable, intake releases the claim, reports the reason and sets the row to `Waiting for user` (or the configured waiting status). No agent starts. Correct the ID or configure the group on the host, then return the row to an eligible status.
- To select a local repository, set `cardFields.projectRoot` to the column name and set the plugin's `allowedProjectRoots` to an array of absolute paths of registered project directories approved by the administrator. A nonblank cell must resolve exactly to an approved existing directory or card creation fails. A blank cell leaves the board default. The approved directory is passed as the card's working directory at creation. The allowlist is trusted local configuration and must not come from the tracker.
- To select an approved checkout by Git origin, map `cardFields.repository` to the repository URL column. Exactly one registered checkout in `allowedProjectRoots` must match. A conflicting project or path stops intake. The queue does not clone repositories.
- MAIN reads the start conditions of a new task and starts it, waits or asks. When it ends its turn waiting for another task on the board (`WAIT_FOR: <card id> | <reason>`), the board links that dependency and wakes the task once the other one is done. An open prerequisite on the board that is not paused comes first, even if it waits for the owner, another prerequisite needs a question or the waiting task still needs an activation. After that, a prerequisite outside the board, a paused or cancelled one, or an acceptance or activation still missing once all prerequisites are done, sets `Waiting for user` (or the configured waiting status).
- While its child cards work, MAIN rests: it waits for them as a dependency and is not reported as stalled, while a stuck child is. It rests only on proof that the work goes on: an active run, an independent audit whose task still shows life, a queue entry, a retry with a time, or a wait for a card with such proof. A pause by a person and a question or approval on the row count when they explain every other child; a board stopped by its budget does not, and the question names the budget. Without proof for the stale age of the column (1 hour by default), counted from the last task that really started and not from the last write on the card, the board asks the owner once on the row, with the name and best known reason of each such card, and starts no more turns. The owner's reply wakes MAIN; the question is withdrawn when a child goes on. The board wakes it once when a child closes, stops or asks, or when a run of it fails and nothing restarts the child, and when the owner edits the row or a dependency is released. A completed stage of a child that continues with its next stage does not wake it.
- When every child card is closed with a passed audit and MAIN ends its turn with `WORKFLOW_RESULT: completed` and no `WAIT_FOR`, the row gets `donePatch` and MAIN's report. The MAIN card stays open with the wait reason `acceptance`, so it is not reported as stalled, and tasks that depend on it keep waiting. A done status of the owner (`statusEvents.done`, default `Done` or `Completed`) closes the card and releases them; a start status reopens the same card for changes; a cancel status drops it. Set `donePatch` to a review status, for example `Ready for Review`, that is not one of `statusEvents.done`, or the owner's acceptance cannot be told from the queue's own status. A child closed as rejected (failed, cancelled or replaced) does not hold back the result when another child was delivered with a passed audit and MAIN's turn started after the rejection; the row names each rejected child card above the report. A child closed without a passed audit, or a task with only rejected child cards, stays open and MAIN asks the owner.
- Global Kanban opens the shared MAIN chat through **MAIN · Triage**. **Owner handoff** lists requests with returned results. Project boards show their own assigned cards. To route new root tasks through MAIN, select **MAIN** as the root coordinator in an orchestration column. Existing cards retain their session. MAIN creates project children using registered project IDs and stays open for results. When a row names a project the registry cannot identify by id, Team Memory key, name or folder, the card asks the owner about it and shows as waiting before any run starts. The same card starts once the project is known, the owner answers on the card or writes new input in a context field. Any other edit of the row, such as its title, priority or status, updates the card and leaves the question open. The Portal registers no project and grants no repository access by itself.
- To add an execution route, enter a unique lowercase stage ID in an execution column and select **Add route**. The new stage inherits the original transitions and gates. Configure its agents, resource group, concurrency, automatic advancement and consultation or escalation instructions, then choose the target in the orchestration column. Instructions guide the agent and do not grant permissions.
- A resource group binds models by role. An execute run uses the binding named like the slug of its assigned agent (for example `ui-designer`, added in the group editor with **Add role**), then the one named like its column, then `execute`. The binding also sets the routes the orchestrator may choose from. When a stored model choice no longer fits, the card returns to the orchestrator with the reason.
- A parent shows the active branch or a waiting descendant, including a question below a split child. A safety stop shows its reason as a `guard` wait until the board asks about it. Only a question for a person or a step that needs a person's approval sets the decision status; a child is named with what to approve. A paused child does not hide the question of another one.
- Reconciled waiting and owner-paused tasks retain their claims without occupying intake concurrency. Running and claimed tasks occupy capacity. An unknown run state fails with `session_missing` and occupies capacity for that reconciliation poll only.
- `cardFields.taskNumber` names the task number column (default `Task #`). A non-empty number is stored in the card's tracker metadata when the card is created, and filled on an existing card when its task is picked up again or an input event reaches it. An empty cell or a missing column never erases a stored number, and the queue never writes this column. The number is not part of the task input unless `cardFields.taskNumber` is set explicitly; setting it explicitly makes a number change count as an input revision. The board card shows it as `#<number>` before the task id.
- `contextFields` lists row fields appended to the card description as `<name>: <value>` (for example an input context or repository column), so the run sees them.
- `skipStatuses` (default `done`, `draft`, `rejected`, case-insensitive) are never taken; with `eligibleStatuses` set, only those statuses are taken.
- `claimedPatch`, `donePatch`, `failedPatch` are written when a claim is won and when the run ends. `waitingPatch` (for example `{ "Status": "Waiting for user" }`) is written while the card waits for a person's decision (the board's `await_human` column or a `needs_human` episode); `claimedPatch` is written again once the card runs on. Use an existing tracker status: the queue adds no column.
- `artifacts` (for example `{ "column": "Artifacts", "documents": [] }`, off by default) names a column with the results of a task that readers of the table can open; see [Artifacts column](#artifacts-column).
- A decomposed card with no active run of its own is waiting for a person while no open child can run and at least one open child waits on a person (its column is the `await_human` lane, or its wait is `run_error` or `human`). Its notification and stage then name those children in card id order, each as `title: question`, for example `Waiting: Schema: Use v2 or v3?; Docs: Run lost; retry?`; the list is bounded and ends with `N more` when entries are left out. A shortened question keeps its links. While the parent itself asks a person, the open questions of its children follow its own question, without a run of the parent. An answered question leaves the row at once, before the board takes the reply. Each question is announced once; other questions that open or close do not announce it again. A child that can run (an active run, capacity, backoff, a return or an orchestrator wait) keeps the row in progress; a child that waits only on a dependency, a pause or a hold does not count either way.
- `dateFormat` for the start, finish and last update times: `iso` (default), `date` or `datetime` (local time). The Google Sheets source writes native values instead (see [cell values](#cell-values)); there only `date` matters and drops the time of day.
- `notifications` templates for the notification field: `done` (default `Done by {owner}: {sessionId}`), `failed` (default `Failed: {reason}`), `decision` (default `Needs decision: {reason}`) and `waiting` (default `Waiting: {reason}`, for a capacity, dependency, backoff or other wait, which keeps the status); placeholders `{taskId}`, `{owner}`, `{sessionId}`, `{reason}`. The output field gets the board card that ran the task.
- By default the queue claims assigned rows up to available agent capacity. The host budget (`agentPortal.hostResources.budgetPercent`) holds new claims at 0%, allows one worker at 1–10% (Quiet) and scales with safe host capacity up to 100% (Full, the default). Lowering it lets existing work drain. Set `concurrency` for an additional per-installation ceiling when several hosts share an Agent ID.
- `pollIntervalMs` defaults to 60 s and `leaseTtlMs` to 1 h.
- `boardId` and `columnId` choose where cards land; the default is the board's intake column, where cards wait for a person.
- `autoRun` runs tasks without intake approval: a task claimed in one of `autoRun.statuses` (for example `["New"]`) lands in the column that orchestrates on enter (or `autoRun.columnId`) with the execution contract auto-orchestration needs, `autoRun.owner` (default `orchestrator`) and `autoRun.acceptanceCriteria` (default: one criterion naming the task), and optionally `autoRun.complexity` (`low`, `normal` or `high`) for the card. The provider and model of every stage run come from the resource policy (global, project, role, stage and task layers; see [Providers and model routing](../ARCHITECTURE.md#providers-and-model-routing)), recorded on the run; `autoRun.provider` and `autoRun.model` are ignored with a warning. The board's mode and pickup must allow automatic orchestration; when the board holds the card back, an `auto_run_waiting` alert says why. `autoRun.codeField` names the row field of a task's code target (for example `Repo`): a task with it empty is result-only: once its audit passes, the orchestrator closes it without a commit or publication (see [cards without code changes](autonomous-board-worktrees.md#cards-without-code-changes)).
- `installationId` defaults to this host plus the installation profile (`AGENT_POOL_PROFILE_DIR`), so the desktop app and a terminal portal with separate profiles are separate installations.
- `onlyInstallation` runs the queue only in the backend with that installation id (for example the desktop app that holds the Google sign-in); other backends sharing the settings file do not start it. The Google status endpoint and script below print the installation id.

## Task sources

A source lists rows and updates fields of a row (see `TrackerTaskSource` in `src/node/tracker-queue/task-sources.js`). `listRows` must return fresh data and an `updateRow` must be visible to every reader once it resolves. A source that can write conditionally also implements `compareAndSet`. `appendRow` adds a row unless its id is already there; the queue itself never calls it. On Google Sheets it inserts a new row below the last filled one in one request, over REST only, so rows that move meanwhile are never overwritten. Register a new type with `registerTaskSourceType(type, factory)`.

Before writing, the queue checks the task ID, claim, assignee, status, task inputs, session and result fields against the last observation. It ignores changing display formulas. A changed row requires a fresh observation. A moved row is matched by task ID and token. A cleared claim can be renewed for a matching assignment, session and status before delivery on a later poll. A source whose rows list every column it can store (`fixedFields`, a sheet's header) makes the queue refuse to claim while a column it writes is missing.

Built in:

- `json-file`, a JSON array of records (or `{ "rows": [...] }`) on a local or shared disk, with lockfile-serialized writes and `compareAndSet`.
- `google-sheets`, one tab of a Google spreadsheet, described below.

## Google Sheets

```json
"source": {
  "type": "google-sheets",
  "spreadsheetId": "<spreadsheet id from the sheet URL>",
  "sheet": "<tab name>",
  "historySheet": "History",
  "headerRow": 1,
  "access": "rest",
  "archiveBy": "<installation id, see Automatic archiving>"
}
```

- The header row names the fields, so `fields` maps roles to header names; every later non-empty row is a task and its row key is the sheet row number. Values are read as displayed; see [cell values](#cell-values) for what is written.
- Sheets has no conditional write and its values API exposes no revision to compare, so claims use the timed claim-and-verify above, and each write first re-reads the header and the row and writes nothing when the guarded values changed. This detects changes up to the last read. A concurrent edit between that read and the write is still possible.
- Sheets writes by row number, so after each write the queue reads the row back and checks its task ID. When rows moved in between and the write hit another row, a `write_displaced` alert names that row (Task ID, Task #, row number) and the columns. The earlier texts of those cells are written to the app log only (`portal.log` in the desktop app, the error output of the process otherwise), since they may be private. The queue status and the tooltip of the board's tracker badge keep the last ten such rows with task, columns and time. Restore the cells by hand: the queue never writes into that row again. Its own row is written at the next poll.
- When Google does not answer the write or that check (no connection, a timeout, a server error), a `write_unconfirmed` alert is raised and the write does not count as done. The next poll looks at the row first, also after a restart, and writes again only if the text is not there. A write that Google refuses was not stored and is an ordinary error.
- A `write_dropped` alert means that a write was given up. Either the row was changed before the write could be repeated, and the alert names the columns that were not written, or the row went to the history tab without its result. Fill in what is missing by hand; the result is on the board card.
- `historySheet` names the tab for finished rows (default `History`, `""` for none); see [History tab](#history-tab).
- `access` chooses how the source reaches the sheet, both through the [Google Workspace](google-workspace.md) sign-in: `rest`, the Sheets REST API (the default and the transport for a production queue), or `mcp`, the official Sheets MCP server. The queue stays on REST because of the MCP daily quota: a queue polling over MCP spends the 5,000 Sheets MCP requests a day that the project's agents share, while REST has per-minute limits only. Agents use the MCP servers for document operations whatever the queue's access. Writes are never parsed as input either way: `update_spreadsheet` `updateCells` with `stringValue` or `numberValue` over MCP (`update_values` would parse input like the Sheets UI), `valueInputOption: RAW` over REST. With a service account, `mcp` needs saved approvals (`approvals` in the [Google Workspace](google-workspace.md#service-account-from-vault) settings) for `get_values`, `get_spreadsheet` and `update_spreadsheet`, since Google asks before the account reads or edits a sheet someone else owns.
- An idle poll is one read of both tabs (two reads over MCP, or in a spreadsheet without a history tab); a claim adds about six reads and three writes, and the first write of a time one more read for the time zone. Over MCP every request counts against the daily quota of 5,000 Sheets MCP requests per project (reset at midnight Pacific time; failed calls count): the queue polls at `pollIntervalMs` while the day's budget allows and stretches the interval so its polls leave 30 % of the remaining budget to agents. At 80 % and 100 % of the day's requests the portal raises a `quota_warning` and `quota_exhausted` alert. The MCP servers also have per-minute limits; a refused request (HTTP 429, `quota_exceeded`) is retried at the next poll. REST has per-minute limits only (60 reads a minute per user).
- The source id (journal, minted task ids) is the spreadsheet id plus the tab name: renaming the tab mints new ids for id-less rows.

### Artifacts column

With `artifacts` set, the queue lists the shared results of each task in that column, one `Label: address` line each, on the task tab and on the history tab. Add the same header to both tabs first; the queue creates no column.

- Listed are published previews of the task's card and its child cards (unlisted, open to anyone with the link), and result or review documents whose Google document ID is in `artifacts.documents`. Name a document there only if every reader of the table may open it: the queue does not read or change permissions.
- Files, commits, local addresses and lines that look like a secret are left out. Nothing is uploaded or published for the column. After eight lines a last one counts the rest.
- The queue changes a cell only while it is empty or holds the queue's own last text. A text a person wrote, or a cell they emptied, stays. The line of a preview goes when its removal is requested, and comes back only with a later publication. When the card of a task is gone, the cell is emptied.
- Without its record (a new or lost state folder) the queue cannot prove that a text is its own. Such a text stays, and one `artifacts_text_unknown` alert names the tasks. Empty a cell to have it filled again.
- A write that Google did not answer is looked up by Task ID at the next poll, before anything else is written. When it hit another row, the `write_displaced` alert names the tab, that row and the task it was meant for; the earlier text is in the app log. Restore it by hand; if it was the queue's own, emptying the cell is enough.
- Unchanged cells are not written. A poll writes at most five cells after its claims, so a long table fills over several polls.
- The column is not part of the task input and never holds up a task. A tab without it raises one `artifacts_column_missing` alert and is left alone; a column that already has another use in the queue raises `artifacts_column_taken`. Rows with a repeated task ID are skipped.

### History tab

Move finished rows to a second tab with the same header row to keep the task tab short. Move whole rows (cut and paste, or a script), or let the queue do it; see [Automatic archiving](#automatic-archiving).

- Rows on the history tab are Done or Rejected. A rejected row keeps its status and moves under the same rules as a done one: back up first, nothing may still need the row, and its task ID and number stay taken. It needs no finish date and no full progress, but no work may be running for it.

- The task IDs and task numbers on the history tab stay taken. A row on the task tab that repeats one is not started: it is skipped as `duplicate` and raises a `history_conflict` alert. The same applies to a task that is on both tabs.
- To reopen a task, move its row back to the task tab, so that it is no longer on the history tab, and set a start status. It continues on its card.
- A result accepted with a done status counts also when its row is moved before the next poll. Related tasks and dependencies refer to board cards, which do not change when a row moves.
- Without the setting, a tab named `History` counts from the first time it is read with a task ID column; the queue remembers that in its state folder. Until then a spreadsheet without the tab, or with an unrelated tab of that name, works as before.
- A history tab that is configured or was used before must stay. When it is renamed or deleted, no task is started (`history_missing`) until it is back or `historySheet` names another tab, or `""` for none. While it cannot be read or lacks the task ID column, no task is started either (`history_unreadable`). Both raise an alert each time they begin; running tasks go on and write their results.
- Move a row only after its task has finished: a running task whose row is gone has no row for its result.
- When the row of a running or waiting task is moved nevertheless with a cancel or done status (`statusEvents`), the next poll cancels or completes the task as on the task tab, without writing to the sheet. With any other status the task stays open and raises `history_open_task`; a pause status also pauses it until the row is back on the task tab. A task with rows on both tabs, or twice on the history tab, is not ended by them and raises `history_conflict`. While the history tab cannot be read, a task without a row stays open.
- When the row of an unconfirmed result was moved, the queue looks for the written text on the history tab and closes the task by the status of the row. For a result it only reads there; one that is missing raises `write_dropped`, unless the row is rejected.

### Row check

Each poll checks the rows it has read and never writes the sheet. It reports:

- a Task # held by two rows; a row without a Task ID counts too, and a placeholder such as `-` or a formula error such as `#REF!` is not a number;
- a Task ID held by two rows, on one tab or across both;
- a known task that no row holds any more. The alert names as a possible replacement the rows with the lost Task #, or else the row now in its last place, and says that none has been seen only when there is neither.

A finding is raised once, when two polls about 30 seconds apart see it with the same rows, so a renumbering in progress stays silent. A duplicate is raised again when the rows that hold it change: they are compared by Task ID, or by Task # for a double Task ID, so sorting, moving rows and restarts raise nothing. An archived task is reported as lost only while the history tab still holds at least one task seen there before; otherwise the tab counts as switched off, exchanged or emptied, and its missing tasks are forgotten without an alert. The loss of the only known archived task, or of all of them at once, therefore stays silent. While the history tab cannot be read, neither a lost task nor a changed duplicate is judged, and a Task ID first seen then is not recorded as known.

An alert names the Task ID, Task #, title, status, tab and row of up to five rows for each finding and counts the others. Lost tasks found in the same poll share one alert, which names the first ones, those of the task tab before at most five archived ones, and counts the rest. For an archived task it gives the Task ID, Task # and last row, since no title is stored. Titles are cut at 120 characters everywhere. The app log records, for each finding, these fields and the description of all rows concerned, cut at 4000 characters. The file `<source>.row-memory.json` in the queue state directory keeps the Task # of each known Task ID, its row on the history tab, and its row, title, status and description when it was last seen on the task tab (also when it is on both), together with the findings already raised. No other column is stored. The file is private and written only when it changes. A lost task is remembered until its row is back.

The check cannot recognise a row that was lost before the first poll saw it. A row without a Task ID is checked only against the Task # rule.

### Automatic archiving

`archiveBy` in the source settings turns it on for one installation: the queue whose installation id it names (the part after `@` in `queue.watching.owner` of `GET /api/tracker-queue/status`) moves finished rows to the history tab at the end of its polls. It is off by default, needs `access` `rest`, and calls no model.

- A row moves when its status is `Done` with a finish date and 100 % progress, or `Rejected`, which keeps its status and needs neither. Rows with any other status stay, and so do rows without a task ID or a numeric task number and the rows of Portal's improvement proposals.
- Nothing may still need the row: no question or decision waiting in the notification, no unconfirmed or unsent result, no open card and no running work. A context field that ends with a question mark keeps the row unless this queue's last run has read that text: a question that the owner adds to a finished row without a new status shows nowhere else. The row must also be unchanged in two polls in a row; the text that the queue writes in the [Artifacts column](#artifacts-column) is no change. While a write to the sheet is not confirmed, no row moves.
- Rows of other agents follow the same rules. Another machine's board cannot be seen from here, so a claim text in any column keeps the row, also an expired one.
- `queue.archive.held` in `GET /api/tracker-queue/status` lists the finished rows that stay, each with its reason.
- One row moves per poll, the lowest number first, into the order of the task numbers on the history tab. One request inserts, copies and deletes, and Google applies it whole or not at all. Both tabs are read again before and after it, the row itself once more directly before it, and the texts, formulas, formats, validation, notes and smart chips of the row are compared. Of a formula only the formula counts, since its shown value may change by itself.
- `archive_blocked` means that nothing was moved. A row that cannot move is left out until it changes: a formula of another cell fills it, or its own formula reads more than its own row, the header row and fixed cells or whole columns of another tab. Archiving as a whole waits while the header rows of the tabs differ, the history tab is missing, an ID or number is there twice, an array formula fills a column of a tab, or a row of the task tab has text beside the header columns.
- Sheets deletes by row number, so a row that somebody shifts at the moment of the move can make another row move instead. `archive_stopped` reports this and any other difference, and names the rows. Nothing more is moved on its own, also after a restart. Bring the named row back as below, then remove `archiveBy`, let the queue poll once, and set it again.
- `archive_failed` is an error such as a lost connection. The next poll first checks whether the move was stored, also when the setting is off by then.

To bring a row back, send `POST /api/tracker-queue/restore` with the JSON body `{ "taskId": "<task ID>" }` from a page of the portal on this machine. For a row without a task ID use the name from the alert, `#<number>` or `row:<code>`. Any other request is refused, and no agent tool offers it.

- The row moves back as it is on the history tab, with changes made there, by the same checked move. When somebody edits or shifts it at that moment, it is read again, up to three times. A note written in the instant between the last look and the move is lost, because Google copies no notes; the version history of the spreadsheet has it. It is archived again only after it changed.
- Nothing is changed while the task has a row on the task tab or several on the history tab.
- Only a row that is on neither tab is written from its backup. Before each move the queue saves all rows of the tab it deletes from, with values, formulas, formats, validation, notes and smart chips, in `<source key>-archive-backup` in its state folder. Once the move is compared, only the moved row stays there, for 90 days. The backup is on this machine only and holds no comments; the version history of the spreadsheet covers those.

### Cell values

- `progress` is written as a number from 0 to 1 (95 % is 0.95).
- `startedAt`, `finishedAt` and `lastUpdate` are written as date serial numbers: the wall time in the spreadsheet's time zone (File > Settings), not the machine's. With `dateFormat` `date` the serial has no time of day. The time zone is read once, on the first such write, so restart the queue after changing it.
- The queue writes values, not formats. Format the progress column as percent and the time columns as date or date-time, or the cells show plain numbers.
- Every other field is written as raw text, so a value such as `=1+1` stays text and is never a formula.

### Google sign-in

The source uses the installation's [Google Workspace](google-workspace.md) sign-in (Settings > Google Workspace) with the task queue's permission for Sheets, which must be `write`. When the sign-in is lost (expired, revoked, or the client refused by the MCP servers), polls fail with `google_auth_required`: the first failed poll raises one alert through the notification plugins, and the portal page shows a persistent notice with a Re-authorize action. Nothing else changes: running tasks keep running, and what an agent does about a tracker it cannot reach follows its own instructions. Share the spreadsheet with the signed-in account (or the service account's email) as an editor.

## Claims

- A claim is written into the row's claim field: `<workerId>@<installationId> #<token> until <ISO time>`. A claim past its time is free; a running task renews its claim every half lease.
- With `compareAndSet` the claim is a single conditional write.
- Without it the queue uses timed mutual exclusion: it reads the row, writes its claim within `maxWriteLagMs` (default 5 s), waits `settleMs` (default 15 s, must be longer), reads again and owns the task only if the row still holds its token. A claim write that took longer than `maxWriteLagMs` is withdrawn. Safety depends on the source honouring the freshness rule above.
- After a restart the queue takes its own unstarted claim back only when its journal shows that the claim write was in time and the claim has not expired. Any other claim it left on a row (a stop before the journal recorded the write, or a journal of an older build) is withdrawn with a `claim_uncertain` alert, and a later poll claims the task again if it is still free. The withdrawal clears only this installation's claim, never text below it or another installation's claim. With `compareAndSet` the claim is always taken back.
- A running installation that finds another live claim on its task raises a `claim_conflict` alert instead of overwriting it.

## Deduplication

- The stable task id is the row's id field, or, for a row without one, an id minted from the source, assignee, title and description; it is written back with the claim.
- Rows whose Task ID starts with `portal-proposals:` show the Portal's [improvement proposals](improvement-proposals.md). They are never taken (skip reason `portal_mirror_row`).
- Rows sharing a stable id are one task: only one row is considered (the claimed or finished one, else the first). A re-published copy beside a finished row is not run.
- The installation keeps a journal of the tasks it claimed in `tracker-queue/` of its portal state folder (`PORTAL_STATE_DIR`, default `~/.agent-portal`); a task it finished stays finished there until its owner sets a start status again.

Alerts (finished tasks as `task_done`, failed tasks as `task_failed`, a card that needs a decision as `task_needs_decision`, claim conflicts, withdrawn claims) go through the portal's plugin alerts, so the configured notification plugins deliver them.

## Starting and continuing

A start status starts a task or continues it on its card. The start statuses are `eligibleStatuses`, or `New` when that is not set.

- A finished, failed or cancelled task set back to a start status reopens the same card with its history and the row's current text, as a new input revision, and starts one run. The status Portal itself left on the row is not a request: the row must leave that status first.
- A task whose start date is set was started before. Its start date is never rewritten and its progress is not reset.
- The card of a task is recognised by the source and task ids stored in the card's tracker metadata, the card id made from the task id, or a card id in the row's session field. A title is never used. When no card, several cards or a card of another task is found, no card is created: the row is set to `Waiting for user` (or the configured waiting status) and its notification says what to do. Write the id of the right card in the session field, or clear the start date to start a new card, and set the start status again.
- Without a mapped `startedAt`, a session id on the row marks a started task (unless the session shares its column with the output).
- A task assigned back to this worker continues on its card with the row's current text. If the card waits for its owner's decision, a start status counts as the answer.
- A status or edit that the board refuses raises `event_failed` and holds only its own task; the next poll tries it again.
- A status alone answers a waiting task only when it is a start status that the queue does not write itself. It counts once, also when the text did not change. Any other status, such as `In progress`, `Blocked` or `On hold`, makes the row show the question and its waiting status again. No status answers the question about an unknown project. `Paused` always pauses, also when `statusEvents.pause` does not name it.
- The owner has answered a question when the row's input holds a line it did not hold when the question was shown, or when the owner sets a start status. All input fields are compared together, without regard to whitespace or order, and lines are counted: a repeated `Yes.` is an answer to a second question. An edit that only removes or reorders lines is none: the row gets no receipt and shows the question again. The comparison input is kept as hashes in the journal; a question the row has not shown yet cannot be answered. A text for a question that an older build showed goes to the task's card. Columns the queue writes are never input.
- An answer always carries the text the row holds at the delivery, with the row and revision it comes from. Text the owner took back is therefore gone, and corrected or moved text arrives. The new lines are listed for the reader only. The task's card gets the answer. If exactly one open card below asks, and the task's card does not ask itself, that card gets it too and its orchestrator continues. When several ask, the notification says how to name one: a new line that starts with the card's id or its title from the notification, and a colon. A new line that names a card of the task which asks nothing, also a closed one, releases no other card. A start status without new text also answers a card that an older line names. Otherwise only the task's card gets the text, with the list of the cards that still wait, and the row shows their questions again. Only cards that `decompose` created below the task's card, in their original project, get an answer. An edit of the row while it shows work in progress reaches the card that asks in the same way. A repeated event with the same text finds the same cards; a changed text is decided again. A paused card gets no answer until its pause ends, also when it is paused on its own. The text is information for the orchestrator; the board derives no permission from it.
- An agent cannot answer for the owner. Its `reply` to a card that waits for the owner is kept as a comment, and the question stays open; the board refuses every other change of that card by an agent, such as an edit, a move, a split or a removal, and the removal of the task's card above it. While a run works on the card, an agent's edit or reply leaves the question open. When a card it depends on fails, is cancelled or is deleted, the card stays as it is, and the dependency result applies with the answer, in the same turn. The orchestrator above it is told which cards wait. This protects a question of the orchestrator and an approval step only. A card the board stopped, such as at the restart limit, stays the orchestrator's to instruct, close, replace or remove, unless it also has an open question. Its reply to any other card wakes that card's orchestrator as an instruction and is not shown as owner guidance.
- A paused task that leaves its pause status resumes. A start status also answers the question its row shows, once; text added during the pause belongs to the same answer. With another status only text added since the question was shown answers it; without any, the row shows the question again. An edit that is still settling at the resume decides once it has settled.
- A pause covers every card below the task's card: running stages are asked to suspend at their next safe checkpoint, nothing below starts, and no child card can be created or moved there. Resuming the row lifts only this pause; a card the owner paused separately on the board stays paused.

## Input revisions

- An edit of a task's input (title, description, acceptance or priority) is a new input revision: the card records it, and the row's notification gets a receipt for it.
- A running stage keeps running; the board does not stop it and does not wake an agent that is running. The orchestrator is woken at the stage boundary: when the stage ends, the card goes to the orchestrate column with the undelivered revision, and the orchestrator starts before any further stage runs.
- A run that ends while a revision is undelivered keeps its result and its plan. Its completion return names the run, the input revision it worked on and the current revision, so the orchestrator decides whether the result stands, needs rework, or is replanned. The board does not decide this. The return carries these in `payload.staleRevision`, whose `runInputRevision` is the revision the run worked on and whose `currentRevision` is the card's work revision when the run ended.
- The finish message replaces the earlier answer or receipt in the row's notification. It names the commit (`Commit: <sha>`) or the reason for none (`No commit: <reason>`). When the card failed, the failure notice comes first. An answer the row has not shown yet stands below it; receipts are not folded into it. When a chat holds the answer, the run output names that chat.
- The orchestrator decides, when woken: answer the owner, let the work go on and fold the change in later, or stop a running stage with the `control` action (`stop`) of `workflow_board` and replan.
- A question asked in the Input Context is answered with the `answer_owner` action of `workflow_board`. Its body replaces the receipt in the row's notification and stays there, below any open question or waiting note, also after a restart. It ends when the owner replies to a question that stood beside it, when the receipt for a later edit of the row arrives, or with a newer answer or the result. A task that was assigned away keeps it only when its text did not change meanwhile. An answer that does not fit into the cell below the question or note is shortened. The status and the claim do not change.
- A priority-only change updates the card and wakes nothing.

## Waiting for capacity and for completion

- A card that Agent Pool cannot start yet (host CPU or memory, the host's agent limit, a parallel limit set on the board or stage, a provider 429 cooldown or a full resource group) stays queued with a `capacity` waiting reason; it gets no failed run, no recovery flag, and the tracker row stays in progress. The board starts it at the next admission pass (every reconcile tick, 60 s, and after every task event) once the host admits it; a cooldown or a used-up quota waits until its window ends (or until a person [clears it](../packages/agent-pool-mcp/GUIDE.md)) and holds back only the cards of that provider. A missing agent CLI is such a wait too: the board tries again after 1 to 10 minutes, and at once when a run of that provider starts or the Portal restarts. The row and the board name the CLI and what to do until its cards start. A child that asks the owner meanwhile keeps its question on the row, before that notice.
- While a card waits for a provider limit, the row's stage names the provider and the time in the Portal host's time zone: `Waiting: Claude limit, resets 14:30`, or `next try 14:30` when the provider named no reset.
- A run that its provider refused or ended with a reported limit spends no attempt of the card: the card asks Agent Pool again after a wait that doubles with each limit in a row, up to an hour, and Agent Pool starts another profile of the group or holds the card until the reset. After 12 failures in a row, a limit shorter than 15 minutes spends its attempt. An error text that only mentions a limit waits at most 15 minutes and spends its attempt like any failure. A card that depends on a limited card keeps waiting until that card is done; its stage names the limit too, and the length of the limit is added to the 24 hours after which a waiting card goes back to its orchestrator. The parent of a limited card is told of a failure only when nothing starts the card again at the moment its run ends (manual pickup or recovery, stage automation or `autoAdvance` off); its dependents are told also when that becomes true later, before the restart is queued. A paused board is not such a case: the restart follows when the board resumes.
- The submitter does not need to poll: after submitting, it can end its turn and wait for `GET /api/workflow-board/card/wait?cardId=<card>&timeoutMs=<ms>`, which answers when the card settles (`settled: true`, `state: done` or `rejected`, the last run's tokens) or after the timeout (`settled: false` with the current waiting reason, to be asked again). The card id is the task's Output field. The `task_done` alert is the same event for notification plugins.

## Owner pause

The owner can hold new claims at runtime, without a config change or a restart. Tasks already running keep their claims and write their results; no ready row is claimed while the pause holds.

- The workflow board shows the pause next to the tracker badge with a pause or resume control; the badge shows when the pause started. Both are hidden where no queue runs in this backend.
- `POST /api/tracker-queue/pause` and `POST /api/tracker-queue/resume` do the same from the portal's own page on this machine; they answer with the queue status, and with 409 where no queue runs. No agent tool exposes them.
- The pause is saved as `owner-pause.json` in the tracker queue's state folder (`tracker-queue/` in `PORTAL_STATE_DIR`), so it holds through a restart until resumed. A file that cannot be read stops the queue from starting, because resuming on a guess could take tasks the owner held back.
- A resume clears the file. When no poll is running, the queue polls at once and claims a ready row without waiting for the next interval. When a poll is running, the resume applies to the claims that poll has not yet made.
- A claim this installation already made before a restart or an update is adopted and started, also while the pause holds. A claim that has to be withdrawn instead (see [Claims](#claims)) is not made again until the pause ends.
- A pause that arrives during a poll can let through the claim being taken at that moment; the remaining tasks of that poll are held.
- Skipped tasks are reported in the poll result with reason `paused` and their rows are not written.
