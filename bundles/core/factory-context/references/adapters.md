# Adapter contracts

An adapter is an installed skill that supplies company- or tool-specific behavior to core skills. `.agents/factory-metadata/project.json` names it under `adapters`, and the resolver passes the value through. Core skills call adapters only through the contracts below. When an adapter isn't set, a core skill skips that step and says it skipped it.

## tracker

`adapters.tracker` is the name of an installed skill, e.g. `"factory-tracker-jira"`. That skill ships `scripts/tracker.mjs` (`node:` imports only). Every command prints one JSON object on stdout and exits 0, even when it skips. Exit 1 means it was asked something it can't do, and exit 2 means bad usage.

```
tracker.mjs parse    --text <branch, title or commit message>   → {"status":"ok","ticket":"KEY-123"} | {"status":"none"}
tracker.mjs get      --ticket <KEY>                              → {"status":"ok","ticket":{"key","title","status","url","type"}}
tracker.mjs link     --ticket <KEY> --url <PR url> [--title <t>] → {"status":"ok"|"exists","detail"}   adds a remote link, then reads it back
tracker.mjs review   --ticket <KEY>                              → {"status":"ok"|"skipped","from","to","detail"}  moves to the review state; never backward
tracker.mjs close    --ticket <KEY>                              → {"status":"ok"|"skipped","from","to","resolution","detail"}  moves to the terminal status and sets the resolution to the done value; never leaves it empty
tracker.mjs publish  --file <plan.md> [--target <id>]            → {"status":"ok"|"skipped","url","detail"}       optional; plan copies
```

- `status: "skipped"` carries a one-line `detail` that the core skill repeats to the user (e.g. "already In Review", "no transition to In Review from Blocked").
- Credentials are the adapter's business. Core never reads them, and never passes them on the command line.
- `writeAllowed: false` applies: a core skill asks the user before calling `link`, `review`, `close` or `publish`.

## commentMarker

Data, not a skill. See `factory-pr-comment/references/github-pr-comments.md` §1.

## envProfile

`adapters.envProfile` names an environment profile for `factory-dev-slot`: mounts, env vars, a CA bundle and proxy rewrites a company network needs inside a dev container. An adapter skill ships it as `.agents/skills/<skill>/profiles/<name>.json` (shape: `factory-dev-slot/schemas/profile.schema.json`). `slot up` loads it by name and applies it. Unset means no profile; a name that isn't installed is an error, never a silent skip.

## personas

`adapters.personas` (from `review.personas`) lists factory-review personas. Each one is found in `factory-review/personas/` or in a persona pack, `factory-review-*/personas/`.

## reviewUI, lessonLanding

Read from the **source repo** a lesson lands in (`resolve.mjs --cwd <repo>`), not from the repo the session ran in. `factory-reflect` uses them in "Landing a lesson branch".

- `adapters.reviewUI` names the review step for a lesson branch. `plannotator-review` writes a guided review first (`factory-reflect/scripts/guide.mjs`, the guide by a subagent on the newest Sonnet), then runs `plannotator review <worktree | PR URL> --gate --json` and reads its `decision`. When the branch has an open PR, the guide and the review both go to the PR, and its comments are posted there when the review's destination is GitHub (the default). Plannotator has no flag that writes a guide on open, so the guide is written first and imported. Unset means the diff in chat, one commit at a time.
- `adapters.lessonInbox` is no longer read. An undecided lesson branch is named by the status hook at the next session start in its repo; the review step is the only place a lesson is decided.
- `adapters.lessonLanding`: `local-review` (default) fast-forwards trunk after approval and pushes; `pr` pushes the branch and opens a PR for a repo with other reviewers.

## sessionLauncher

A fact of the machine, not of a repo: `~/.agents/factory/config.json` holds it (`{"adapters": {"sessionLauncher": "factory-launcher-hc"}}`), and `factory setup` writes it when `hc` is on PATH. A repo's own `adapters.sessionLauncher` overrides it, and `null` turns it off there. `factory-reflect` uses it to hand a fact candidate to its source repo: `lessons.mjs candidate` prints the launch.

- The value names a skill that ships `launcher.json`. It's read from the repo's installed skills first, then from the `launchers` bundle beside core, so no repo has to install it. The file is: `{"argv": [...]}`, where `{repo}` is the source repo's main checkout, `{agent}` the agent CLI to start, and `{prompt}` the prompt the new session starts with. An element that is exactly `{place}` expands to the JSON array the file's `"place"` script (beside it, run as `node <script> --repo <repo>`) prints, or to nothing: that's how a launcher shows the session where the user will see it. `{tag}` expands to the file's `"tag"` array with `{tag}` replaced by a label for the session (`triage:<repo>` for a scheduled triage) or to nothing. `{name}` expands to the file's `"name"` array with `{what}` replaced by the few words the caller gave on what the session is doing (`fix page-view reset`) and `{role}` by its role (a conductor phase's: `intake`, `worker`, `reviewer`, `deploy`, `monitor`, `close`), or to nothing when the caller gave no words; the launcher decides how the terminal app shows them. Three optional scripts beside the file, all run as `node <script>`: `"live"` prints a JSON array of the tags of this launcher's sessions that are still open, so a scheduled job waits on a session that is open instead of guessing from a clock (no script, or one that fails: it falls back to the clock); `"after"` gets the launch's stdout on stdin and `--title <name>`, and names the session where the user sees it, such as a terminal app's tab (best effort: a failure is a note in the log). The skill's `tools.json` pins the CLI it runs.
- The new session starts in the source repo, so it writes only its own repo. Starting it is the only cross-repo step.
- `{agent}` is the first of: the source repo's `adapters.agentCLI`; the agent of the session doing the handoff (Claude Code sets `CLAUDECODE`, Codex sets `CODEX_THREAD_ID`; the candidate records it as `from.agent`); the machine's `adapters.agentCLI`, which `factory setup` sets from PATH and a scheduled job uses since it has no session; then `claude`. A value is `claude` or `codex`, or any name the same file's `agents` map defines as `{"bin": "...", "skill": "..."}`. `skill` is how that agent is told to run a skill: Claude gets `/{skill} {target}`; Codex gets `Read {skillPath} and follow it{forTarget}.`, which works in any agent.
- When `{agent}` is a whole element, the caller can add arguments after the CLI. Scheduled triage adds the ones that start the agent with no MCP servers (`noMcpArgs` in factory-reflect's `candidates.mjs`): Claude gets `--strict-mcp-config --mcp-config {"mcpServers":{}}`, which drops the claude.ai connectors too; Codex gets `-c mcp_servers.<name>.enabled=false` for each server its `config.toml` defines (a plugin's servers stay on). A triage run that needs an outside system uses its CLI.
- Unset, or a launcher with no `launcher.json` in either place: the candidate prints `cd <repo> && <your agent CLI>` and the prompt, for the user to run.
- A launcher that sets `"liveExact": true` accepts `--tag <tag>` on its `live` script. Return `[tag]` when that exact session is open and `[]` when it is absent. Exit nonzero if liveness is unknown. Launchers without this capability still list tags for the caller to filter.
- A launcher that also sets `"liveStatus": true` accepts `--tag <tag> --status` on its `live` script and prints `{"status": <the session's status in the terminal app, such as working, blocked, idle, done or error, or null>}`. The conductor's `wait` reports a run whose session sits `idle`, `done` or `error` without ending it.

- A launcher that sets `"placeParent": true` accepts `--parent <terminal>` on its `place` script when the caller knows its terminal address. Prefer that terminal's space and keep the usual placement fallback.
- An optional `"close"` script accepts `--tag <tag>` for a phase with a durable handoff. Check that the tag identifies one idle terminal in its owned tab before closing. Print `closed`, `absent`, `busy` or `unowned` to describe the result. Exit nonzero or print `unknown` when ownership or liveness cannot be read.
