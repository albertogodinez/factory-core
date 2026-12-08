# Phase: intake

Get to a plan the work phase can follow without asking, and a ticket it belongs to. Read the state file first: `ticket`, `plan`, `worktree`.

Start from what the run was given:

- **A ticket and no plan:** read the ticket through the project's tracker adapter (factory-context names it). Research only what the plan needs, citing each source. Write the plan with `factory-plan-create`.
- **A plan (with or without a ticket):** the plan is the source of truth. Read it in full. Fill only the sections the plan template requires that it lacks, and don't rewrite or shorten what's there. With a ticket as well, read the ticket and check the two agree. A conflict in scope or acceptance becomes the `blocked` question.

A ticket that changes what renders also follows `references/visual-fix.md` in the factory-conductor skill: measure the base first.

Then, either way:

1. If the project has a feature map (`factory-feature-map`), find the entry this ticket changes and hand it over as `feature_entry`. Every later phase gets it in its prompt. Without it, work drives the app from scratch.
   - **The map is this repo's own** (not in `.agents/factory-metadata/skills-lock.json`): `feature_entry` is the entry's file. With no entry, write one with `status: in-progress`.
   - **The map came from a bundle:** you can't edit it here. Copy the entry, or write a new one with `status: in-progress`, to `<stateRoot>/feature-map/<map skill>/features/<id>.md`, and hand over that path. `stateRoot` is `node .agents/skills/factory-context/scripts/resolve.mjs --field stateRoot` run in this ticket's worktree; each ticket has its own, so never write a draft under another's. Deploy sends it to the map's source.
   - **No entry applies:** say so in the notes summary (`feature map: no impact, <why>`, or `feature map: none` when the project has no map). Don't end `pass` with neither a `feature_entry` nor that line.
   - Before the plan relies on its driving steps, replay the first two or three.
2. Open every source the ticket, plan, task or an earlier run's notes names (a pasted link, a recording, a prototype, a thread) in this run, and list them in the notes' `evidence`. A source you can't open (too large, behind a login, a failed fetch) is a dependency with gate `filing`, owner `user`, status `pending` and the source as its evidence, plus its own question. Never scope from someone else's summary of it. Then compare each requested item with trunk, active PRs and tickets. Trace relevant triggers and inputs to their owners. Put corrections that belong in active work there as a proposed route. Split out owner decisions and prerequisites from the slice this ticket can deliver. Each open question names the decision and who makes it.
   - **Overlap search:** one call, `gh pr list --state open --limit 200 --json number,headRefName,baseRefName,files`, filtered locally against the plan's files; never `gh pr view` per PR. Add the plans of sibling tickets in the same batch. `overlap` names each PR or sibling that touches a plan file, with the base this ticket stacks on or the reason it doesn't.
   - **A declared contract:** when the plan sends fields to something the project validates against (an event registry, an API schema), run that contract's own check now, before the scope gate, in its verbose form. List each field the plan sends beside what the contract declares, and make each undeclared field a `filing` dependency owned by the contract's owner.
   - **Stacked on a sibling:** name each identifier this ticket takes from the parent (a token, a prop, an export) and grep the parent's plan and branch for it before the scope gate. One the parent doesn't name is a `filing` dependency owned by the parent.
3. Save the plan path and proposal in state with `set plan=<path> intake=<JSON>` before requesting scope approval. Each number in it cites the command or source that measured it, or says `estimate`. A reused primitive's behaviour (an override, a default) is read at each call site the plan relies on, not assumed. One proposal could look like this.

   ```json
   {
     "slice": "Add the remaining control and its acceptance checks",
     "owner": "UI team",
     "overlap": "PR 17 owns the related controls",
     "disposition": "file",
     "evidence": ["src/controls.js:42", "PR 17"],
     "exclusions": ["Backfill stays with the data team"],
     "dependencies": [
       {"item": "Parent branch available", "owner": "API team", "evidence": "PR 17", "gate": "work", "status": "pending"}
     ]
   }
   ```

   Use `reuse` for a linked ticket covering the approved slice, `file` for a new ticket, `existing-work` for a correction routed to active work, `defer` when ownership or scope is still unsettled, and `untracked` if there is no tracker adapter. Record explicitly when the overlap search found none. Use gate `filing` when a prerequisite affects what can be filed and `work` when it only affects when implementation can begin. Include the intended base and its availability when stacked.
4. **Scope gate.** Print the proposal's revision with `intake-revision --state <file>`. Each planned change quotes the line of the ticket, feedback or saved source it answers; a change with no such line is marked `our addition`. Open every URL or file the task cites before quoting it. Present the slice, routing, exclusions and prerequisites in the existing scope decision. If the revision has no approval, end `blocked` with the question and revision. The conductor records the user's decision in the existing log as phase `intake`, decision `approve-scope`, and the full revision in the evidence column. A change to the plan path, slice, owner, overlap, exclusions or dependency disposition requires new approval: once a revision exists, edit the plan in place, never into a new file. Updating the readiness status of an existing prerequisite preserves the revision.
5. **File or link.** Run `intake-check --state <file> filing` before any tracker write. File the plan's proposal only when it returns `action: file`. Search for the same approved scope before retrying a tracker call. Save the resulting key in state and in the plan. A slice routed to existing work or deferred ends with its confirmed disposition in the notes. A ticket can be linked while a work prerequisite remains pending. Record the exact prerequisite in the handoff summary so the conductor can hold work.

Handoff: `plan` (the path), `feature_entry` when the project has a feature map, and `ticket` when this run filed it.

Read `_exit.md` in this directory and follow it.
