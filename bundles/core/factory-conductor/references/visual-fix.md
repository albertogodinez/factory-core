# A visual fix: measure the base first

For a ticket that changes what renders (a size, a gap, a color, a position). A fix that sets the value the code already has looks done and explains nothing.

- **Intake** measures the reported value on trunk in the running app (computed style or box size) and names the measured root cause in the plan. When the requested value is what trunk already renders, the cause is elsewhere: end `blocked` with both numbers.
- **Work** measures again on the merge base before editing (`git worktree add --detach <path> $(git merge-base HEAD origin/<base>)`, served from its own slot). A baseline that already meets the target ends the run `blocked` with the measurement.
- **Capture before and after in one script run**: the same script, viewport and data against the base worktree and the head. Name files by state (`<name>-base.png`, `<name>-head.png`), never by time. After a restack or merge, re-shoot both.
- **Deploy** writes into the PR body only deltas measured between base and head. Drop any claimed change that already shows on the base.
