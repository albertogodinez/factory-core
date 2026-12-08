# Phase: close

Finish the ticket after the merge. Read the state file first: `pr`, `ci`, `worktree`, `ticket`.

1. Confirm `ci` is `merged`. Otherwise end `blocked` and say why.
2. If the project has a feature map, re-run its check against trunk, then `clear-pending-prs.mjs --pr <pr> --apply` (`factory-feature-map`). It scans this ticket's drafts under `stateRoot` too. A bundled map's entry still waiting in the source repo's queue keeps its `pending_pr`; say so in the notes. The ticket's `feature_entry` leaves close as `status: shipped` with a `last_verified` date and no `(unverified` values. An entry that was never driven ends the run `blocked`, naming the entry: drive it once (`factory-feature-map` "Add or update one feature" step 4), or ask the user to accept it undriven.
3. Move the ticket with the tracker adapter. With no `ticket`, skip this and say so in the notes.
4. Release the branch: `stack.mjs event --branch <branch> --owner <slug> merged --commit <merge sha>` (`factory-stacked-pr`). A child based on it then sees the merge in `since`.
5. Clean up with `factory-teardown`: dev slots, recordings, the worktree once nothing in it is unpushed.
6. Run `factory-reflect` once for the whole ticket, with `state.mjs digest --state <state file>` as its evidence (its "Phase notes" input). Open a transcript only to confirm a lesson the notes point at.

Handoff: nothing. The run's notes record what reflect queued.

Read `_exit.md` in this directory and follow it.
