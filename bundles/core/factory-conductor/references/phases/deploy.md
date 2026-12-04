# Phase: deploy

Open the pull request. Read the state file first: `ticket`, `branch`, `head_sha`, `plan`, `pr`.

1. If `pr` is already set, update its body and stop there. Before ending, run `factory-pr-ci-monitor`'s `open-findings.mjs` with `--self <PR author>`: reply in-thread to each of that account's comments still in `open` (its step 4.4 and 4.5), and list `others` in the notes. Don't end `pass` while one of the author's threads has no reply.
2. Open it with `factory-pr-create` (it links the ticket, when there is one, and any stack). Tell it this is a conductor deploy so the monitor and bot threads stay with the PR handoff. With no `ticket`, open it unlinked and say so in the notes. Use the evidence the work phase recorded; don't re-record.
3. If the project has a feature map, update the feature's entry from `feature_entry`. An anchor that only exists on the branch gets `pending_pr`. A map that is this repo's own is committed on the branch now, before the merge. A map installed from a bundle is published by its source repo's triage, never committed by you: keep the draft under `stateRoot`, queue it as `factory-feature-map`'s "Add or update one feature" step 2 says, and put the candidate's path in the notes as the receipt. Queue it with `--now` instead when the map's check is failing a hook or commit in this repo: that fix can't wait for triage. Checker errors in other entries don't stop the queue; name them in the notes. With no map change, the notes summary says why (`feature map: no impact, <why>`).
4. Move the ticket with the tracker adapter, if the project has one and `ticket` is set.
5. Refresh the branch's stack claim with `--base` and `--pr` (`factory-stacked-pr`'s `stack.mjs claim`). On a stacked PR, record `stack.mjs peers` in the notes: who owns the parent.

A ticket that changes what renders also follows `references/visual-fix.md` in the factory-conductor skill: measure the base first.

Handoff: `pr`, `base` (the branch the PR targets: trunk, or the parent's branch when stacked), `ci: pending`, and `head_sha` when this run added a commit to the branch (a map entry sourced there). Include the confirmed PR URL and whether it is a draft in the notes summary.

Read `_exit.md` in this directory and follow it.
