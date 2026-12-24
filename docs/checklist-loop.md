# Automatic continuation of an executor

An executor often stops before all of its work is done. Without this feature every stop wakes the orchestrator. With it, the board resumes the executor while assigned checklist items are open, without a model call in between. It is off by default and set per board.

## How it works

- The orchestrator writes each piece of work in its execute plan as a line `- [ ] C1: <result that can be checked>`. A plan without such lines works as before.
- The executor ends its answer with one line per item: `ITEM C1: DONE | TRIED | BLOCKED - <evidence or cause>`. The complete answer is read, whatever its turns, and the last line about an item wins. `DONE` needs evidence.
- After a normal stop `src/iso/workflow-checklist.js` decides from recorded facts:
  - open items: resume the same session with the remaining items;
  - all items marked: start the independent audit. A mark is a claim, only the audit accepts work;
  - a blocker, no progress, an unsolved item or a used-up budget: return to the orchestrator with the reason.
- Progress is a newly marked item or a work version this assignment has not seen before. The number of rounds alone never stops the loop and never changes the model.
- A failed audit reopens the items it names with `ITEM C1: FAIL - <finding>`. A failure that names no item, or a repeated rejection of one item, goes to the orchestrator.
- `src/node/workflow-checklist-loop.js` keeps the state in `card.metadata.checklist`. A continuation is due only while the run it follows is the card's newest one, so a restart or a repeated event starts it once. A pause, a stop, a cancel, an owner reply, a safety stop and a changed task take precedence.

## Settings

Board settings on the Workflow Board: "Automatic continuation" and "Rounds without progress". They are stored in `automation.checklistLoop` of the board with these fields; `null` removes a limit.

- `enabled`: default `false`.
- `noProgressRounds`: default 2. One round would return every premature stop to the orchestrator.
- `itemAttempts`: default 3 failed attempts at every open item.
- `maxTokens` 95,000,000, `maxCostUsd` 7, `maxActiveMinutes` 120: executor budget of one assignment. The cost is an API-equivalent estimate. A run without a reported cost counts as zero there, so the token and time limits stay in force.
- `freshSessionTokens`: default 150,000, below the automatic compaction of a model with a 200,000 token window, so the board decides what the new session gets. From this context size the next executor run of the checklist starts a new session with the task, the plan, the marked items with evidence, the failed attempts, the rejected findings and the previous answer. Every model call reads the whole context again, so a long session makes each step more expensive. The same size applies to every rework of an executor run that ended normally, also on boards where the loop is off or was never set.

The context size is the prompt and answer size of the last main-thread model call, reported by Agent Pool as `stats.contextTokens` and stored in `run.usage.contextTokens`. Only the Claude Code runner reports it. With another runner the size is unknown and the session is kept.

## Trial

1. Choose one board and cards whose results can be checked item by item. Do not start with a diagnosis of a broken environment: there an orchestrator turn often adds facts the executor does not have.
2. Note a few comparable finished cards as a baseline. The inspector shows the same counters for every card of a board that has the setting, also while it is off.
3. Set "Automatic continuation" to "Enabled" and save the board. A running assignment is not affected; the next execute plan is.
4. Read the "Continuation" row in the card inspector: continuations, orchestrator and executor runs, idle rounds, new sessions, returns by reason, failed audits, tokens and API-equivalent cost. In the first run also check that `usage.contextTokens` is present on the executor run and that the plan has `- [ ]` lines and the answer has `ITEM` lines.
5. Compare orchestrator runs per executor run, idle rounds per continuation, failed audits and the cost per accepted card with the baseline. Fewer orchestrator runs are no gain if idle rounds or failed audits grow.
6. To stop, set it to "Disabled" and save. A running executor or a continuation that is already queued finishes, and its result goes to the orchestrator. The limits are kept.
