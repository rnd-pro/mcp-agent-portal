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
        "session": "Session ID"
      },
      "claimedPatch": {
        "Status": "In progress"
      },
      "donePatch": {
        "Status": "Done"
      },
      "columnId": "ready"
    }
  }
}
```

- `fields` maps each role to the tracker's column name; unset roles use the role name.
- `skipStatuses` (default `done`, `draft`, `rejected`, case-insensitive) are never taken.
- `claimedPatch`, `donePatch`, `failedPatch` are written when a claim is won and when the run ends.
- `concurrency` (default 1), `pollIntervalMs` (default 60 s), `leaseTtlMs` (default 1 h).
- `boardId` and `columnId` choose where cards land; the default is the board's intake column, where cards wait for a person. Use a column whose automation runs cards to have tasks start on their own.
- `installationId` defaults to this host plus the installation profile (`AGENT_POOL_PROFILE_DIR`), so the desktop app and a terminal portal with separate profiles are separate installations.

## Task sources

A source lists rows and updates fields of a row (see `TrackerTaskSource` in `src/node/tracker-queue/task-sources.js`). `listRows` must return fresh data and an `updateRow` must be visible to every reader once it resolves. A source that can write conditionally also implements `compareAndSet`. Register a new type with `registerTaskSourceType(type, factory)`.

Built in: `json-file`, a JSON array of records (or `{ "rows": [...] }`) on a local or shared disk, with lockfile-serialized writes and `compareAndSet`.

## Claims

- A claim is written into the row's claim field: `<workerId>@<installationId> #<token> until <ISO time>`. A claim past its time is free; a running task renews its claim every half lease.
- With `compareAndSet` the claim is a single conditional write.
- Without it the queue uses timed mutual exclusion: it reads the row, writes its claim within `maxWriteLagMs` (default 5 s), waits `settleMs` (default 15 s, must be longer), reads again and owns the task only if the row still holds its token. A claim write that took longer than `maxWriteLagMs` is withdrawn. Safety depends on the source honouring the freshness rule above.
- A running installation that finds another live claim on its task raises a `claim_conflict` alert instead of overwriting it.

## Deduplication

- The stable task id is the row's id field, or, for a row without one, an id minted from the source, assignee, title and description; it is written back with the claim.
- Rows sharing a stable id are one task: only one row is considered (the claimed or finished one, else the first). A re-published copy of a finished task is not run again.
- The installation keeps a journal of the tasks it claimed in `tracker-queue/` of its portal state folder (`PORTAL_STATE_DIR`, default `~/.agent-portal`); a task it finished stays finished there. To run a task again, give the row a new id.

Alerts (failed tasks, claim conflicts, withdrawn claims) go through the portal's plugin alerts, so the configured notification plugins deliver them.
