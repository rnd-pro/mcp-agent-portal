# Improvement proposals

MAIN and project orchestrators can note problems and good patterns they meet in normal work. The notes collect on one permanent board card, "Improvement proposals", where the owner approves, defers or rejects them. An approval creates one ordinary task card. How it works inside is in [ARCHITECTURE.md](../ARCHITECTURE.md).

## Settings

Both switches are off by default and do not depend on each other. They are in Settings > Team Memory; press Save after a change. In the portal config:

```json
{
  "agentPortal": {
    "improvementProposals": {
      "recording": false,
      "trackerRows": {
        "enabled": false
      }
    }
  }
}
```

- `recording`: agents may record and revise proposals.
- `trackerRows.enabled`: the proposals are also shown in the task tracker (below).
- `trackerRows.statuses` replaces the statuses written to the rows. Defaults: `waiting`, `running` and `done` are the status of the tracker queue's `waitingPatch`, `claimedPatch` and `donePatch` (else `Waiting for user`, `In progress` and `Done`), `idle` is the same status as `done`, `failed` is `Rejected`. Use statuses that no person or agent takes as a request to start.

## Tracker rows

The rows use the tracker configured for the [tracker queue](tracker-queue.md): its `source` and `fields`, also when that plugin has `"enabled": false`. They need a `google-sheets` source with `rest` access and `write` permission for the task queue in the Google Workspace settings. If something is missing, nothing is written and the proposals card says why.

- One standing row shows the card: `waiting` while an item is open or needs review, otherwise `idle` with the stage `Nothing to decide`. It never gets a start date, a finish date or a progress. Keep it when finished rows are cleaned up: it returns to `waiting` with the next open item.
- The notification of the standing row lists the proposals, so they can be read and discussed from the sheet: needs review, open, then deferred, each newest first. A proposal shows its ID, state, kind, project, revision, how often it was seen, finding, proposed change, expected benefit, the reason of a failed attempt, and its sources with links. Approved, done and rejected ones are not listed.
- The list holds up to 40,000 characters, 4,000 per text and 10 sources per proposal. When it gets longer, the last proposals are shortened to 600 characters per text and 3 sources; when that is not enough, the last ones are left out. Both are marked. Paths, credentials and e-mail addresses are redacted, which can also cut a long link; the original stays on the card.
- Write remarks on a proposal on the card, not in the notification cell: an edit there stops the updates of the row.
- Each approved item gets one row, which follows its task until it is done or failed. Open, deferred and rejected items get none, and neither do tasks that were over before the switch was turned on.
- Task IDs start with `portal-proposals:`. The queue skips such rows with reason `portal_mirror_row`, whatever their Agent ID and status are. The Portal leaves the Agent ID empty and never writes the claim, `contextFields`, `cardFields` columns or `Input Context`.
- A new row is inserted below the last filled one and takes the formulas, formats and validation prepared there. Columns are found by header name. A column computed by a formula stops the creation.
- Edits in the rows start nothing: decisions are made on the card. When a person changes a status, stage, notification, output or commit cell, or fills in the Agent ID, the Portal stops updating that row and shows the conflict on the card. It goes on once the cells hold its values again.
- When rows moved during an update and it hit another row, a `write_displaced` alert names that row and its columns for restoring by hand; their earlier texts are in the app log. The same applies when Google's answer to the update was lost: the next pass looks at the rows first. The Portal does not write there again and updates its own row with the next pass.
- Two rows with one Task ID are reported and not written. A removed row is not added again until the switch is turned off and on.
- A pass runs every minute and reads the sheet only when something changed, and every 10 minutes to notice edits. Failures are retried after 1 minute, then with a growing delay up to 1 hour. Approvals and tasks never wait for the tracker.

## Counters

`GET /api/workflow-board/proposals?since=<epoch ms>` answers `counters` (items, duplicates, refusals, decisions, tasks, runs started by agent calls) and `trackerRows`: `problem`, `conflicts`, `syncedAt` and `counters` with `created`, `updated`, `retries`, `conflicts` and `tasksFromRows`. `startedByAgentCalls`, `runsOfDiscussionCard` and `tasksFromRows` must stay 0. `since` applies to the first group only.

## Live check with one row

Do this before a pilot. It writes one row and starts no task.

1. Every installation that polls this tracker runs a version that knows `portal_mirror_row`. An older one would take a row whose Agent ID a person fills in.
2. In the sheet, note the last filled row and that the columns named in `fields` exist. Keep a copy of the tab.
3. Turn `recording` on. In a MAIN chat, ask it to record one proposal whose finding starts with `TEST`. Turn `recording` off again.
4. Turn `trackerRows.enabled` on and wait two minutes. Expect exactly one new row, directly below the last filled one:
   - Task ID `portal-proposals:card-<8 characters>`, title `Improvement proposals`
   - status `Waiting for user`, stage `To decide: 1` (more if other items are open)
   - notification `Decide in Agent Portal, card "Improvement proposals". Open: 1, ...`, followed by the text of the proposal; output `Card improvement-proposals`
   - last update set; Agent ID, Input Context, start, finish and progress empty; formula columns still formulas
5. Set the status of that row to `New`. Within 11 minutes the card shows the conflict and the cell keeps `New`. No card or run appears. Set it back to `Waiting for user`; the conflict goes away within the same time.
6. Reject the `TEST` item on the card. Within two minutes the status is `Done` and the stage `Nothing to decide`; finish and progress stay empty.
7. Read the counters: `created` 1, `updated` at least 1, `conflicts` 0, `tasksFromRows` 0.
8. Turn `trackerRows.enabled` off. Delete the row if it is not wanted; turning the switch on again adds it anew.

An approval is a real task with model runs. To check an item row as well, approve one small real proposal: its row shows `In progress` with the start time, then `Done` with progress 100 % and the finish time, or `Rejected` with the reason while the standing row returns to `Waiting for user`.

## Pilot on and off

- On: note the time, turn `recording` and then `trackerRows.enabled` on. Read the counters with `since` set to that time.
- Off: turn either switch off. Recording stops with the next call and the rows stop changing with the next pass. Items, decisions, running tasks and existing rows stay as they are.
