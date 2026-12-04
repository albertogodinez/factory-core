# Phase: review

Review one range of commits, once, as a fresh agent. Read the state file first: `reviewed_range`, `head_sha`, `trunk`, `findings`.

1. The range is `<end of reviewed_range>..head_sha`, or `<trunk>...head_sha` when nothing has been reviewed yet. When `base` is set and isn't `trunk` (a stacked PR), use `origin/<base>...head_sha` instead: `<trunk>` would review the parent PR's commits too. Never pick the base by hand: a base past the end of `reviewed_range` leaves commits unreviewed.
2. Give each reviewer the plan's acceptance items quoted verbatim and the path of any saved user source, never a summary: narrowed wording narrows the review. Run `factory-review` on that range with the round rules in its "Rounds" section: dispatch the panel selected for that round and check the reviewer returns. Record missing coverage in the notes, including on small follow-ups.
3. Don't fix anything. Record each blocking finding with a stable `id`, its `severity`, a one-line `summary` and `status: open`.
4. The conductor sends open findings back to a work run with a `Task:`, then starts a new review round on just the new commits.

Handoff: `reviewed_range` (`<base>..<head_sha>`) and `findings`. Outcome `pass` with no open blocking findings, else `fail`. Only a review run hands over `reviewed_range`, and `end` refuses one whose end `head_sha` doesn't contain; a later head that drops it (a force-push) resets it to null.

Read `_exit.md` in this directory and follow it.
