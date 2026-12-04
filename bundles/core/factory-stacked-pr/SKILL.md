---
name: factory-stacked-pr
description: 'Create, maintain, and land a stack of dependent pull requests, with GitHub''s `gh stack` where the host has it, else chained base branches. Covers CI that never runs because of a base-branch filter, a squash-merged parent (the child conflicts or revives deleted files), and a child whose diff bloats after its parent is rebased. Triggers on "stack this PR", "stacked PR", "split into dependent PRs", "PR 2 of 3", "my parent PR merged", "restack", "retarget the PR", "re-merge the parent".'
user_invocable: true
---

# Stacked PRs

**Reach for `gh stack` before hand-rolling anything.** GitHub ships a first-party stacked-PR feature and
it automates the one step that is easy to get wrong.

```bash
gh stack --help                      # if this errors, it tells you the install command
gh extension install github/gh-stack
gh skill install github/gh-stack     # optional: the extension ships an agent skill too
```

Docs: [How-to](https://docs.github.com/en/pull-requests/how-tos/stacked-pull-requests) ·
[CLI reference](https://docs.github.com/en/pull-requests/reference/stacked-prs-cli-commands)

## First: is `gh stack` available on this repo's host?

If a `factory-stacked-pr-*` companion skill is installed, read it first. It carries host facts and repo names.

**Stacked PRs are a github.com feature.** The extension's local commands run anywhere, but `submit` / `link` / `merge` / `unstack` need a GitHub-side stack object that GitHub Enterprise Server may not have. Get the host from the resolver (`project.remote.host`, see `factory-context`). `github.com` means `gh stack`; any other host: probe it.

```bash
GH_HOST=<host> gh api graphql -f query='{__type(name:"PullRequest"){fields{name}}}' \
  -q '.data.__type.fields[].name' | grep stack   # "stack"/"stackEntry" = supported, empty = not
```

Empty means use the manual fallback below. A stack that spans repos on different hosts cannot be one `gh stack` stack.

| need | `gh stack` |
|---|---|
| start a stack | `gh stack init [--base <trunk>] [branches...]` |
| add a branch on top | `gh stack add [-Am "msg"] [branch]` (run from the topmost branch) |
| push branches only, no PRs | `gh stack push` |
| push + create/update all PRs and the stack link | `gh stack submit [--auto] [--open]` |
| **adopt branches you already made** (worktree flow) | `gh stack link [--base <trunk>] [--open] <bottom> … <top>` |
| see it | `gh stack view [--short\|--json]` |
| move around | `gh stack up/down/top/bottom/trunk`, `gh stack switch` (picker) |
| resume someone's stack, or one you left | `gh stack checkout <stack-no\|pr-no\|pr-url\|branch>` (bare = picker) |
| restructure (drop/fold/reorder/rename) | `gh stack modify` (`--continue` / `--abort`) |
| **parent merged, or you amended a lower commit** | `gh stack sync [--prune]`, or `gh stack rebase [--downstack\|--upstack]` |
| land it | `gh stack merge [<stack-no>\|<pr-no>] [--squash] [--yes]` |
| stop tracking | `gh stack unstack [--local]` |

Read exit codes, not just stderr: `2` not in a stack, `3` rebase conflict, `4` API failure,
`6` branch belongs to multiple stacks, `7` rebase already in progress, `8` stack locked.

### `gh stack link` fits a worktree workflow

If you already create branches by hand (one worktree per branch), `init`/`add` would redo that work. `link`
takes them **bottom -> top**, pushes, opens any missing PRs with the base chain correct, fixes any PR
whose base is wrong, and stores no local tracking state, so it cannot desync from the worktrees.

```bash
gh stack link --base <trunk> --open \
  refactor/PROJ-101-parent \
  refactor/PROJ-102-questionnaire \
  refactor/PROJ-103-child

gh stack link --base <trunk> 557 573 581   # or adopt already-open PRs, in stack order
```

Two things `link` does that bite:

- **It needs to resolve the repo.** With an SSH-alias remote (`git@<alias>:...`) it can fail with *"none of the git remotes ... point to a
  known GitHub host"*. Prefix `GH_REPO=<org>/<repo>`.
- **It rewrites the bottom PR's base to its idea of the trunk.** Without `--base` it can retarget
  the bottom PR from the real trunk to another long-lived branch and root the stack there. Always pass
  `--base <project.trunk>` from the resolver, then confirm:

```bash
GH_REPO=<org>/<repo> gh stack link --base <trunk> 716 722 723
gh api graphql -f query='{ repository(owner:"<org>",name:"<repo>"){ pullRequest(number:723){
  stack { number size baseRefName entries(first:20){ nodes { position pullRequest { number } } } } } } }'
```

Fixing a wrong base afterwards is `gh pr edit <bottom> --base <trunk>`, which an auto-mode
classifier may refuse; then the user has to run it.

`link`, `unstack` and `modify` can also change PRs you didn't name (one `link` marked a draft ready).
Snapshot every PR in the stack before, read it again after, and report or undo any change outside the
operation:

```bash
for n in <pr>...; do gh pr view $n --json number,isDraft,baseRefName,headRefOid,state; done > "$TMPDIR/stack-before.jsonl"
```

To detach the top of a stack, `gh stack unstack`, then `gh stack link --base <trunk>` the PRs you keep,
bottom to top; check the stack's entry order and every snapshot field afterwards. PR authoring (title, body, ticket, timeline) lives in
`factory-pr-create`; this skill owns the stack.

Prefer `gh stack submit` when you want `gh stack` to own the branches too. `--auto` skips its editor
and creates **drafts** unless you also pass `--open`. Local state lives in `.git/gh-stack`
(uncommitted, not shared), which is why `gh stack checkout <pr-url>` exists to pick up someone else's
stack.

`gh stack rebase` is the important one: when a branch's PR has merged it *"automatically switches to
`--onto` mode to correctly replay commits on top of the merge target."* That is exactly the squash-merge
problem below, solved by one command.

`gh stack merge` is all-or-nothing and cannot bypass branch protection. On a merge-queue base it
queues instead, picks its own merge method, and the PRs may land in separate groups.
`gh stack merge <pr-no>` lands only the contiguous prefix from the bottom through that PR. Before it, list
from `gh stack view --json` the PRs it includes and the ones that stay open, and state both. After it,
match the new `origin/<trunk>` head to the `headSha` of the deploy workflow's run
(`gh run list --workflow <deploy> --branch <trunk> --json headSha,status`) before saying what deployed.

## Before you open a stacked PR: two checks

Both are cheap, both were skipped once, and both cost real time to rediscover.

### 1. Will CI actually run on this base?

```bash
grep -A8 'pull_request:' .github/workflows/*.y*ml
```

Read the `branches:` list. If your base branch does not match it, **no workflow fires for the entire
life of the stack** — and `gh pr checks` will still show a short list of *passing* third-party checks
(gitStream, size labellers), which reads exactly like a green PR.

Observed: a workflow filtered `branches: [main, master, versions/*]`. A PR
based on `refactor/parent-branch` matched none of them and had **zero** workflow runs from
creation until it was retargeted. The `paths:` filter matched fine; the base filter was the blocker.

If you accept no CI, say so in the PR body — a reviewer glancing at a green checks list will otherwise
assume it was tested.

### 2. How does this repo merge?

```bash
git log --oneline -5 origin/<trunk>
```

Single `title (#NNN)` commits mean **squash**. That determines the endgame:

| parent merged via | what the child needs |
|---|---|
| merge commit | parent's commits are ancestors of trunk → `gh pr edit --base <trunk>`. No rewrite. |
| **squash** | parent's commits are **not** ancestors → retargeting alone re-presents the parent's whole change and conflicts. Needs `gh stack rebase` / `gh stack sync`, or manual `git rebase --onto`. |

## Manual fallback

For hosts with no stack object, and anywhere `gh stack` is unavailable. There is no GitHub-side stack object
here, so the PR body is the only place the stack is legible; see the section below it.

```bash
# create
git worktree add <worktree-dir>/<type>/<name> -b <type>/<TICKET>-<name> origin/<parent-branch> --no-track
# a local-only install: the status hook prints `factory link --to <worktree>` at the next prompt; run it before using skills there
gh pr create --base <parent-branch> --head <type>/<name>

# after the parent merges (squash case): the merge-tree recipe in "After the parent moves", then
gh pr edit <N> --base <trunk>
git push origin <type>/<name>
```

> **Branch names should carry the ticket key** when the work has a ticket: `<type>/<TICKET>-<name>`.
> Tracker integrations often link off the **branch name**, not the PR title or commit messages. Renaming the branch
> of an open PR can close it; leave a pushed branch alone and link the ticket another way.

**De-risk a rebase the user approved — it is free.** Replay the commits onto trunk in a throwaway worktree and run
the suite there before touching the real branch:

```bash
git worktree add --detach "$TMPDIR/rebase-test" origin/<trunk>
cd "$TMPDIR/rebase-test" && git cherry-pick <c1> <c2> <c3>   # all exit 0?
<the repo's test command>
git worktree remove --force "$TMPDIR/rebase-test"
```

## After the parent moves

Re-check every child when its parent is rebased, merged or force-pushed, and again after `gh stack merge`:

```bash
git fetch origin
gh pr view <parent> --json state
gh pr view <child> --json baseRefName,headRefOid,changedFiles,mergeStateStatus,mergeable
git diff --stat origin/<trunk>...<child-branch>
```

- **Read the parent's `state` before choosing what to merge.** A `MERGED` parent means one merge of `origin/<trunk>` and `gh pr edit <child> --base <trunk>`; merging the parent branch first only makes a second trunk merge.
- **A `headRefOid` that isn't your HEAD** means GitHub or another session already restacked the child. Read `git log HEAD..origin/<child>`; when it holds the restack, `git reset --keep origin/<child>` and check that instead of rebuilding.
- **After a squash-merged parent, merge from the old parent head.** A plain `git merge origin/<trunk>` takes the wrong merge base: it replays the parent's change against its own squash, conflicts file by file, and brings back files the parent's review deleted. The old parent head is the one the child was built on (`git merge-base HEAD origin/<parent>` while that branch exists, else `stack.mjs since`). This needs no force-push:

```bash
OLD=<old parent head>
git merge-tree --write-tree --merge-base "$OLD" origin/<trunk> HEAD > "$TMPDIR/mt"; echo "EXIT=$?"   # 1: real conflicts, listed after the tree id: resolve them before going on
C=$(git commit-tree "$(head -1 "$TMPDIR/mt")" -p HEAD -p origin/<trunk> -m "Merge origin/<trunk> after #<parent> landed")
node .agents/skills/factory-stacked-pr/scripts/restack-check.mjs netdiff --before "$OLD..HEAD" --after "origin/<trunk>..$C"
git merge --ff-only "$C"   # once netdiff exits 0; then the suite, then a plain push
```

- **A rebuilt tree is unproven until `netdiff` passes**, conflicts or not: it compares the child's net diff before and after, file by file, and `resurrected` names files the rebuild adds that the child never did. A rewrite of several branches the user approved uses each PR's own old base as `OLD` and lands in one `git push --atomic` with a `--force-with-lease=refs/heads/<b>:<old sha>` per branch.
- **A clean merge proves the text, not the code.** After any restack or parent change, run the typecheck and the affected tests on the combined tree, and report the heads checked and the results. A layer that moves typed modules fixes the imports it breaks. When the parent's review changed a shared export or token, `git grep <name> origin/<child>` for its consumers, re-measure them, and say so on the child PR if an approved surface moved. Before committing a follow-up that moves files, compare its renames with each open PR between it and trunk (`gh pr diff <N> --name-only`) and merge-tree it against the stack tip.
- **A child diff far past its own files** (a 41-file diff on a 3-file change) means the parent's new commits are not in the child's history. Merge the new parent into the child (after a squash landing, the merge-tree above): a merge commit, not a rebase. Run the suite and push.
- **A merge is what GitHub itself does.** Its Update branch button writes `Merge branch '<base>' into <head>` with GitHub as committer. The stack page's "Rebase stack" rewrites the child's history, so use it only with the user's yes.
- **Every PR in the stack gets its own `mergeable` and `mergeStateStatus` read** after a split or a merge (`CONFLICTING` or `DIRTY` on a lower PR hides behind a green top one; the field values are defined in `factory-pr-ci-monitor`'s tick step 1), and `factory-pr-ci-monitor` watches all of them, not just the top. The stack is ready to merge only when every one reads `CLEAN`; name any other blocker from its rule (`factory-pr-ci-monitor`'s tick-rules, Merge state).
- **Name conflict paths with `restack-check.mjs conflicts --base <ref> --head <ref>`**, read-only: `merge` is what `mergeable` reads, `rebase` the first commit a hosted rebase (Rebase stack, `gh stack rebase`) stops at, which can conflict while the merge is clean. After a parent's follow-up push, run it for the old and the new parent head against the same base, then the new parent against the child: paths in both runs are inherited, the rest the push introduced.

## One writer per branch

Every brief for a session that touches a stack carries an `owns:` line: its worktree, its branch, its slot. A brief written by hand (an `hc run` worker, a plan-tracked session) also makes the worker claim that branch first, with `stack.mjs claim` below, so a conductor on the same stack finds it. Only the session that owns a child's worktree merges its base in; any other session reads and reports. Two sessions writing one branch leave HEAD and `origin` out of step, and the loser finds a foreign commit at push time.

The **stack ledger** makes that line checkable. `scripts/stack.mjs` keeps one claim per branch (owner, base, PR) and an event log in the repo's shared state, so the sessions on one stack find each other without scanning terminals:

```bash
S() { node .agents/skills/factory-stacked-pr/scripts/stack.mjs "$@"; }   # a function: zsh doesn't word-split a variable
S claim --branch <mine> --owner <tag> --base <parent> --pr <N> --worktree "$(git rev-parse --show-toplevel)"   # when the branch is cut; again to refresh
S peers --branch <mine>                 # the parent's owner and every child based on mine
S guard --branch <b> --owner <tag> [--rewrite]   # before a commit or push: exit 1 when someone else owns it
S event --branch <mine> --owner <tag> pushed --head <sha>    # after a push; merging --method squash before landing
S since --branch <parent> --seen <sha>  # what the parent did since the head you last merged
```

The owner tag is whatever finds the session again: a conductor's state `slug` (its short name without the hash matches too), or `hc:<terminal>`. A refused claim means another session owns the branch: ask the user before `--takeover --why`. Git refs, not the log, say whether the parent moved; the log says who moved it and what's coming.

**A pushed branch changes by merge**: trunk or the parent merged in, the base moved with `gh pr edit --base`. A rebase, amend or force-push is the user's to approve (or run), and never while another PR stacks on the branch: read `gh pr list --base <branch>` (another author's PR isn't in the ledger) and `S peers` first. In Claude Code, `scripts/guard-push.mjs` runs `guard` on every `git push` from the push's worktree, `--rewrite` on a force-push, and refuses what the ledger forbids.

## Shared checkout: stage what you mean

Before every commit in a checkout another session also uses, run `git diff --cached --name-only` and compare it to the files you meant to commit. A file another session staged rides along into your commit. Unstage it (`git restore --staged <file>`), or commit with explicit paths.

## Make the stack legible in the PR body

A stacked PR with no explanation reads as one that mistargeted its base. State the tree, the merge
order, and the retarget plan:

```markdown
## Stack

PR 2 of 3. Stacked on #557.

<trunk>
  └── #557  PROJ-101  parent            [APPROVED]
        └── #573  PROJ-103  ← this PR

Merge order: #557 → this. Retarget toward `<trunk>` once #557 lands.
```

## Things that turned out not to be true

- **"Force-pushing stales the review threads."** It did not. After a rebase + `--force-with-lease`, all
  four inline threads survived with `outdated=false` and their replies intact. Do not choose the worse
  git strategy to protect threads that are not actually at risk. On a squash-merged parent a plain
  merge of trunk is strictly worse than a rebase; the merge-tree from the old parent head (After the parent moves) is not.
- **"`gh pr checks` exiting non-zero means a check failed."** Exit code 8 means *not all passing yet*,
  which includes pending. Read the rows, not the exit code.
- **Never `cmd | tail` and then read `$?`** — that reports the pipe's status. Capture the exit code
  first: `cmd > /tmp/out 2>&1; echo "EXIT=$?"; cat /tmp/out`. Two real failures were reported as
  success this way, including an `npm install` that had failed outright.
