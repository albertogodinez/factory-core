# Phase: work

Build the approved slice in the ticket's worktree and prove it works. Read `intake`, `plan`, `worktree`, `branch`, `test_cmd`, `feature_entry`, and open `findings` from the state file. Use the plan for implementation detail and the intake record for the approved slice and exclusions.

A decision the plan leaves open, or one you find, ends the run `blocked` with it as the question. Never ship a placeholder for it.

A `Task:` in your prompt narrows the run, such as fixing named findings. Then do only that, and keep the diff to it. A fix run applies `principle-subtract-before-you-add` and runs `factory-primitive-fit-audit` on the finding before it adds code: remove or reuse first.

Finding `stack-resync` means the parent branch moved: merge `origin/<base>` into this branch with a merge commit, as `factory-stacked-pr` "After the parent moves" says. Resolve the conflicts, run `test_cmd`, push, and mark the finding fixed.

A ticket that changes what renders also follows `references/visual-fix.md` in the factory-conductor skill: measure the base first.

0. Bootstrap the worktree before anything else: run `node .agents/skills/factory-dev-slot/scripts/preflight.mjs`. It exits 1 on a missing or symlinked `node_modules` (naming the install to run) or a Node that misses `.nvmrc`. Never link `node_modules` from the main checkout: it gives false `tsc` and test failures, and each one then reads as unrelated. Run the project's real install in this worktree (frozen lockfile), then `preflight` again.
1. Read the plan. Don't re-research what it already cites.
2. Implement it. Commit in small steps on the ticket's branch. Before each push run `stack.mjs guard --branch <branch> --owner <slug>` (`factory-stacked-pr`) and stop on exit 1; after it, `stack.mjs event ... pushed --head <sha>`.
3. Run `test_cmd` and the project's lint and build. A new or changed spec counts as proof only after you break the fix (revert it, or set the old or a wrong value), watch that spec fail, and restore it. Name the break in the notes. A threshold spec that also passes at the wrong value proves nothing. When the change sends fields to a declared contract (intake's `A declared contract`), run the contract's check on the payload a unit spec builds before any live run.
4. Validate in the running app when the change has a UI or behaviour you can see. Start the server with `factory-dev-slot`, and wait on it with `slot up` or `slot wait-ready`, not a polling loop of your own. Tell the browser subagent to wait the same way. On exit 4, read the log tail, run `slot down` and `slot up` once, then end `blocked` with the log path. Hand the browser work (driving the feature, recording, screenshots) to a subagent. Give it the `feature_entry` path and tell it to follow its `Driving it with` and `Gotchas` sections. Ask for pass or fail, an artifact path, and every driving step it had to work out (a selector, an input trick, a wait, a step that only works in one order). Ask for no images. Never read screenshots into this session. A network payload (an analytics event, a request) is not the running app: drive the UI that sends it. Hand over the artifact path as `live` in your notes, or `skipped: <step>: <reason>` when nothing can be seen; `end` refuses a work pass without it.
5. Before you end, add what the subagent had to work out to `feature_entry`: a step under `Driving it with`, a trap under `Gotchas`. Edit only that file. The next run starts from it instead of finding the same things again.
6. Apply `principle-prove-it-works` before you call it done.

Handoff: `head_sha`, `branch` when you cut or switched it (`end` refuses a pass whose checked-out branch differs from the state's), `test_cmd` if you changed it, and each finding you fixed (`status: fixed`).

Read `_exit.md` in this directory and follow it.
