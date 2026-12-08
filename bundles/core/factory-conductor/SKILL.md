---
name: factory-conductor
description: Take a ticket to a merged PR as fresh phase agents that hand over through one state file.
disable-model-invocation: true
---

# Conductor

Run a ticket as a chain of short-lived phase agents instead of one long session. Each phase starts fresh, reads one state file, does one job, leaves notes and exits. The conductor only dispatches, records decisions and watches the state. It never does phase work, so its own context stays small for the whole ticket.

Why: one long session carries everything forward, so context only ever grows. Planning detail is still loaded during CI polling, and every review round and skill reload is paid for again on every later turn. Splitting the work into phases keeps each context small. It also makes each phase measurable on its own, so you can improve one phase without touching the rest.

## The phases

| Phase | Job | Uses | Hands over |
|---|---|---|---|
| intake | Ticket to plan | tracker adapter, `factory-plan-create`, `factory-feature-map` (read, seed, replay) | `plan`, `feature_entry` |
| work | Build and prove it | `factory-dev-slot`, a browser subagent driven by `feature_entry`, `principle-prove-it-works` | `head_sha`, fixed findings; driving steps added to `feature_entry` |
| review (opt-in) | One fresh review of one commit range | `factory-review` (its "Rounds" section) | `reviewed_range`, `findings` |
| deploy | Open the PR | `factory-pr-create`, `factory-feature-map` (update; a bundled map queues to its source) | `pr`, `ci` |
| ci-monitor (opt-in) | Watch CI and comments until merged | `factory-pr-ci-monitor` (its "Under the conductor" section) | `ci`, `findings` |
| close | Clean up and learn, once | `factory-feature-map` (after-merge check), `factory-teardown`, `factory-reflect` | nothing |

Each phase's prompt is in `references/phases/`: `intake.md`, `work.md`, `review.md`, `deploy.md`, `ci-monitor.md` and `close.md`. Each one ends with `_exit.md`, the notes-and-exit steps they share. A **recipe** replaces any of them: set `recipe` to an installed skill, and its `phases/<phase>.md` is used instead for the phases it has. The others keep the default. This is how a project adds its own steps without forking the conductor.

Phases of one ticket run **in order, in the ticket's one worktree**. Never run two phases of one ticket at once. The exception is a fix loop while CI runs: the ci-monitor run ends first, then the conductor starts a work run.

## The state file

`scripts/state.mjs` owns it. The file is `<stateRoot>/conductor/state.json`, where `stateRoot` is the factory-context resolver's for the ticket's worktree. Its shape is `schemas/state.schema.json`. Every write is checked against that schema, and a write that would break it is refused.

```bash
S() { node .agents/skills/factory-conductor/scripts/state.mjs "$@"; }   # a function: zsh doesn't word-split a variable
S init --worktree <path> [--ticket <key>] [--plan <path>] [--recipe <skill>] [--harness <name>] [--approval auto-review|user]
S intake-revision --state <file>
S intake-check --state <file> filing|work
S launch --state <file> <phase|conductor> [--task "<work>"] [--what "<name>"] [--require "<check>"]... [--model <id>] [--effort <level>] [--run] [--timing]
S receipt --state <file> <phase|conductor> --run-number <n>
S wait --state <file> <phase> --run-number <n> [--seconds <n>]              # 1–600 s; exits 3 while open, 4 if stalled
S status --state <file>                                                      # one line
S show --state <file> [--field phases.work.runs]                             # the state, or one field by dotted path
S live --state <file> [--tag <tag>]                                         # open sessions, or one exact run
S context [--window <tokens>]                                               # latest input context for this session
S kill --state <file> <phase> --why "<reason>"
S set --state <file> key=value ...                                           # a fix the conductor makes by hand
S digest --state <file>                                                      # every run's notes, for reflect
```

A phase ends its own run with `state.mjs end --state <file> <phase> --run-number <n> --notes <file>`. The notes follow `schemas/phase-notes.schema.json`. Their `handoff` object carries phase results. During intake, save the proposed scope before presenting it for approval.

## Run a ticket

**Default route:** intake → work and local verification → deploy → report the PR URL and end this run. Review and CI monitoring start off, including for older states without `automation`. A mention in a ticket, plan, or PR is context. Enable a phase when the user asks for it or has configured a standing opt-in:

```bash
S set --state <file> automation.review=true        # review this ticket in the conductor
S set --state <file> automation.ci_monitor=true    # monitor this ticket's PR in the conductor
```

Set a flag to `false` to disable it again. For a standing repo preference, set the corresponding boolean under `adapters.conductor` in `.agents/factory-metadata/project.json`. `init` copies those defaults to new tickets. Use `set` for an existing ticket. Users can also invoke `factory-review` or `factory-pr-ci-monitor` directly for a one-off without changing the ticket's choices.

1. **Set up.** Create or find the ticket's worktree, then `init`. A plan-first run (a detailed plan, no ticket yet) passes `--plan` alone. Intake files the ticket after the user's scope yes, and until then tabs are named after the plan. On a ticket whose base is an unmerged PR, `set base=<that PR's branch>` now: review, ci-monitor and work read `base` from the state, so it can't wait for deploy. Cut the branch with `--no-track` and `git push -u origin <branch>`; a branch cut from `origin/<base>` otherwise tracks the parent, and a bare `git push` lands there. Check `git rev-parse --abbrev-ref @{u}` names this branch before any push. Claim the branch in the stack ledger with the state's `slug` as owner (`factory-stacked-pr`'s `stack.mjs claim`). A refused claim means another session owns it: ask the user. Start a decision log with `show-me-your-work` and `set decisions=<its path>`. Every call the user makes goes there, one row each. A phase reads the log, never the conversation.
2. **Launch the next phase.** Check `intake-check work` before dispatching a worker. Report a pending prerequisite or routing decision using the recorded owner and evidence. For scope approval, use the existing decision log and append the user’s yes with `log.mjs <path> intake approve-scope "<reason>" <revision> approved`. Use `revoke-scope` with that revision if the user withdraws approval. Log a ruling item by item, each row with its condition and what it applies to (`applies to: this fix only`). A conditional yes is not an approval until its condition's evidence is logged, and an item or wider task the ruling doesn't name is asked again. Carry the plan's changed Decisions row in place. Restart intake to finish its handoff after a blocked decision. Read the two opt-ins from `status`. After work, launch review only when enabled, then deploy. After deploy, launch ci-monitor only when enabled. Otherwise give the user the confirmed PR URL, draft or open status, and local verification summary, say CI monitoring is off for this PR, and offer `factory-pr-ci-monitor` once. CI and PR feedback are their handoff. While monitoring is off, run its `open-findings.mjs` before each launch and each report to the user on that PR, and name every comment in `open` and `others`. End the run here without launching close. `launch` starts the selected phase and works out where it opens:
   - **A session launcher is configured** (`adapters.sessionLauncher`, see factory-context's `references/adapters.md`). The phase opens as its own session, in the worktree, tagged `conductor:<slug>:<phase>:<n>`. Pass `--what` with a few words on what this run does (`CI on #1029`, `fix page-view reset`, `review round 3`): that's the session's name in the tab and the sidebar, which is how the user tells a ticket's stages apart. Without `--what` the tab is `<ticket> · <phase>` and the sidebar keeps its default. With the hc launcher, that's a Herdr tab and its sidebar row. Pass `--run` to open it, or run the `command` it prints, then its `after` command. Never start a phase with your own `hc run` (or `--name`): the session then belongs to your tab, unnamed, and `live` can't see it.
   - **Required checks.** Pass each plan acceptance item and each check the user named for this run as `--require "<check>"`. The phase's pass must record each as passed in its notes' `checks`.
   - **No launcher** (`via: subagent`). Dispatch the printed `prompt` to a general-purpose subagent, unchanged. A launch with explicit session options may return `via: manual` and a command for the selected harness.
3. **Wait for the handoff.** After a successful launcher start, run `wait` in a background command with the returned phase and run number, looped for a long phase: `until S wait --state <file> <phase> --run-number <n> --seconds 600; do [ $? -eq 3 ] || break; done`. It returns the exact run’s outcome and notes path. When the launcher reports an exit, `wait` rechecks the run before recording a missing handoff. While the run is open it prints `waiting: true` and exits 3; with `liveness: live` the agent is still open. `liveness: idle` (exit 4) means the session finished its turn or errored without ending its run: read its tab, then `kill` it with the reason and relaunch narrower. `liveness: unknown` means the launcher could not establish liveness. Check older runs without launcher metadata using `live --tag <tag>`. For a subagent, wait for its completion event. After a saved handoff of any outcome, and after `kill`, an adapter closes its owned idle tab; a missing handoff stays open for inspection. If cleanup returns `busy`, wait again for that run before dispatching the next phase. Any other watcher (a monitor, a loop on some other condition) reads the state through `show --field`, never with its own parse of `state.json`: runs live under `phases.<phase>.runs`, not at the top level. Before arming it, run its predicate once on a run that has already ended, and see it fire.
4. **Route on the outcome.**
   - `pass`: follow the enabled route above. A ci-monitor run moves on to close only when `ci` is `merged`. A `pass` with any other `ci` is a rollover while monitoring is enabled. A PR that's `closed` without merging goes to the user.
   - `fail` from review or ci-monitor, with open findings: launch `work` with `--task "fix <ids>"`, then follow the enabled route. When review is enabled, the next round covers only the commits since `reviewed_range`. When a finding lands on a symbol an earlier fix round already changed, the next run is a **design pass**, not another patch: launch work with `--task "redesign <symbol>: <findings>"`, asking for the shared cause and one change that settles every finding on it.
   - `blocked`: ask the user the one `question`, log the answer, and launch the phase again if enabled. Resume a parked ci-monitor when the user says the PR has moved and monitoring is enabled. When review is enabled, check that `reviewed_range` ends at `head_sha` before calling the PR reviewed. Review any later commits first.
   - Stuck: the phase is looping, a session vanished, or the same check failed twice. `kill` it with the reason and relaunch it with a narrower `--task`. The reason is evidence for reflect.
5. **Close.** When the enabled monitor confirms the merge, launch `close`. For a manually monitored PR, resume close only when asked and after verifying the merge. Close runs `factory-reflect` once for the ticket over `digest`.

## Session settings

Set the harness and approval routing at intake with `init --harness <name> --approval <auto-review|user>`. For an existing ticket use `set session.harness=<name> session.approval=<choice>`. The selection follows the ticket through replacement conductors and phase launches. For Codex, `auto-review` uses `--approve-for-me`. For Claude, it selects the harness’s auto permission mode. An unset approval choice uses the harness default. Phase model and effort use harness defaults unless that launch passes overrides.

Start or replace a conductor with `launch conductor --task "<handoff path and next action>" --run`. It adopts the state and open phase. Codex selects the highest-ranked listed model supporting medium effort from its local catalog. When the harness has no readable ranked catalog, choose its highest available model in the harness picker and pass its ID with `--model`. The conductor runs at medium effort. For the known Codex selection, pass `--model gpt-6.2-sol` if the catalog is unavailable.

A fresh session runs the printed `receipt` command at startup. It stores the settings the harness reports and compares them with the launch request. Report a mismatch before proceeding. A receipt with missing fields reports which settings remain unverified. `wait` repeats a mismatch as `settings_mismatch` in the handoff. A launch `warning` naming an inherited `CLAUDE_CODE_SUBAGENT_MODEL` means the phase would run on that model: pass `--model` unless that's the intent.

## Rules

- **Check context at transitions.** Run `context` before a new phase, a substantial follow-up discussion, or reflection. At 250K input tokens, tell the user the session is approaching its handoff point and keep new evidence by path. At 300K, write a handoff and continue in a fresh context. At 350K, limit this session to saving the handoff and reporting where work resumes. A reported model window lowers these thresholds to at most 55%, 65%, and 75% of its size. `--window` supplies a known window when the harness omits it. `unknown` means there is no usable reading. Use task boundaries then. These live input thresholds include cached context.
- **Split architecture decisions early.** When a follow-up opens a separate question about ownership, contracts, or system design, say what decision is needed and start a fresh planning session even below the context warning. Give it the ticket or PR, feature-map and plan paths, the current design, and the decision or acceptance checks. Use a fresh launch or a context-free subagent. The planner returns options or a plan path. Record the user's choice in the decision log and pass the approved plan and checks to the implementation worker. Use the same bounded handoff at the context limit, with the state path, current head, last completed run, and next action so a successor can adopt open work.
- **The user's words reach phases verbatim.** Save the user's or a stakeholder's feedback once, as raw text, under `<stateRoot>/conductor/sources/`, and pass that path and every URL or file they cited in `--task` and in any review or side-quest brief. A paraphrase drops what they pointed at. Quote whole sentences from the saved file, never a clipped part.
- **Read the notes before speaking for a phase.** Before telling the user what a phase did or didn't read or find, read its notes or `digest`. A re-check brief carries the earlier run's notes path and asks whether each of its findings holds or is contradicted, with evidence.
- **No phase work in the conductor.** Side quests go to their own agent: a Slack draft, an explainer page, a demo, a dev server that keeps dying. That agent returns a link or a one-line status, never its working context. A brief for anything a stakeholder will see (an explainer, a decision aid) asks for each number with its measuring command or source, or an `estimate` label, and a preview the user approves before it is shared.
- **Only agent sessions get a tab.** A dev server, watcher or other plain process that the conductor or a phase starts in the terminal app runs as a child of the session that started it, with no tab of its own. With hc that's `hc run --bg --keep --name <short-name> --cwd <dir> -- <cmd>`, with no `--no-parent` and no `herdr.tab` or `herdr.space` label. Herdr then lists it under its parent in the sidebar. This applies even when a plan or an earlier note says new terminals open in their own tab: that rule is for agents.
- **Stop a phase with `kill`, never a message.** When the user halts a phase before it pushes, replies or resolves a thread, run `kill` at once and then check what reached the remote. A message lands after the step it meant to stop.
- **Nothing outward on an open question.** While the user is still questioning a change ("what is this for?"), don't launch a run that pushes, replies or resolves on it. Answer first. A scope revision that adds a new abstraction names the simpler alternative it rejects.
- **One question at a time goes to the user,** and only one a phase has marked `blocked`. Answer a phase's question from the plan or the decision log first.
- **No screenshots, recordings or long logs in the conductor.** Keep the path, not the bytes.
- **Diagnose slow launches with `launch --run --timing`.** It reports preparation, process start, and tab registration in milliseconds. Default launches omit timings. The launcher handles terminal placement and naming.
- **Notes before exit, always.** The exact-run wait records a missing handoff for a phase that exits without saving notes. A failed run teaches the most.
- **Measure per phase.** `digest` totals the runs, wall time, rounds, turns and peak context for each phase, with tokens, model time and a `by_model` split for the runs `end` measured from their session logs (`scripts/usage.mjs`; `measured` counts them). Compare these across tickets before you change a phase's prompt, skill or model.
- **Look before you spawn.** Before `launch` for a ticket, check `live`, the session launcher's own list, `gh pr list --search <KEY>`, and the worktrees and branches for the key. An existing run is adopted, not duplicated.
- **Look before you alarm.** Before telling the user a worker's worktree holds changes nobody made, read `git log -3`, `git reflog -5`, run `git fetch`, and read the worker's last notes. A merge in progress looks like foreign staged files.
- **Verify a branch claim.** A worker's hand-off attaches `git rev-parse HEAD origin/<branch>`. Check `git ls-remote` or `gh pr view` before writing the tracker or telling the user the work is pushed.
