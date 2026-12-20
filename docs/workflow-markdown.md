# Workflow Markdown

The local Workflow Board imports and exports work items through
`POST /api/workflow-board/markdown/import` and
`POST /api/workflow-board/markdown/export`. Import reads the configured Team Memory
workspace's `<project>/plans/work-items/*.md` files using the `workflow-markdown/v1`
schema. Existing cards are skipped.
New cards enter the target board's intake column. The caller can select the board
and project in the import request. Export takes a `cardId` and optionally a
`markdownPath` inside the workspace.

## Format

The frontmatter contains `schema: workflow-markdown/v1`, `id`, `title`,
and optional `project_id`, `domain`, `kind`, `priority` and `task_number`.
`task_number` is the displayed Task #. A tracker task ID and its row key remain
separate structured tracker fields. The card ID identifies the board card.

The body is ordinary Markdown. Use any of the following second-level headings
as needed. Stage headings can sit below a plan or handoff.

```markdown
---
schema: workflow-markdown/v1
id: example-task
title: "Update the import"
task_number: "95"
---

## Source request
[Original request](tm:workspace/example/requests/intake.md#request)

## Brief
Preserve the source request and describe the intended outcome.

## Plan
### Stage 1
Read [the contract](tm:workspace/example/context.md#import-contract).

## Handoff
Record remaining work and link to the relevant stage.

## Report
Describe the result and evidence.

## Audit
Record findings and the evidence examined.
```

Sections are descriptive. Status, authorization, evidence records, approvals
and transitions remain in board state. Import ignores workflow snapshots and
role settings in frontmatter. A Markdown file containing Google file links in
its title or body is skipped because those links can grant task access.

## Team Memory sections

Use `[label](tm:<catalog-path>.md#<heading-anchor>)` for a source reference.
The path must exist in the Team Memory catalog. Anchors are lowercase heading
text with spaces converted to hyphens and punctuation removed. A heading may
declare an explicit `{#anchor}` suffix to keep its reference stable when
renamed. Duplicate anchors are ambiguous and cannot be resolved.

The Google Doc remains the canonical source. The board never writes to a
referenced Doc. An owner can inspect the artifact and its declared references
with `GET /api/workflow-board/markdown/sections?cardId=<id>`. Add a URL-encoded
`reference` query parameter to resolve one declared reference under the
card's execution role and project. The response includes the document ID,
revision, section text and links, or an issue for a denied or missing section.
A card without a role or project cannot resolve a section.

The reusable Team Memory session interface is
`open().resolveSections(references, { authorize })` in
`src/node/team-memory/cloud-team-memory.js`. The caller supplies an authorization
function receiving `{ path, id }` and returning a boolean promise. Links are
returned for explicit inspection and are never followed automatically. Repeated
references are returned once per call. Exports are checked against the source
revision before and after reading. A changed or unavailable revision prevents
delivery of that section.
Artifact parsing is owned by `src/node/workflow-markdown.js`. The board route
is registered in `src/node/server/routes/workflow-board-routes.js`.
