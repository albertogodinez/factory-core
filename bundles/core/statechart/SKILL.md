---
name: statechart
description: "Check a TLA+ model of a system that moves between states, such as a product flow, a protocol, or a service, and draw it as a Mermaid statechart with the shortest path to each state that breaks a rule. Or check a Lean 4 proof and draw its lemmas and proof tree in plain English, with unproven gaps, failing steps, native code, and custom axioms marked. Use for /statechart, or to show a bug as a path through states."
disable-model-invocation: true
---

# Statechart

The chart shows how a system moves between states, or how a Lean 4 theorem is proved, in the words of the person who reads it. That person, the reader, decides whether the behavior or the proof is right.

## Run

Work in `<stateRoot>/statechart/<name>/`, and never in the project's tracked tree. Get `<stateRoot>` with `node .agents/skills/factory-context/scripts/resolve.mjs --field stateRoot` (`mkdir -p` it first).

`scripts/statechart` is a `sh` launcher for `scripts/statechart.ts`. It needs Node 22.18 to 22.x, Node 23.6 or later, Bun 1.1.5 or later, or Deno 2.0 or later. On Node 22.17 or earlier, use Bun. On native Windows, run `node --disable-warning=ExperimentalWarning <skill dir>/scripts/statechart.ts` with one of those Node versions, or `bun <skill dir>/scripts/statechart.ts`.

The first argument picks the mode: a `.tla` file checks a TLA+ model, and a `.lean` file checks a Lean 4 proof. In both modes, `--out DIR` must be a new or empty folder.

### TLA+ models

Write a TLA+ spec and its config. Then run:

```sh
<skill dir>/scripts/statechart SPEC.tla [--config FILE] [--view FILE] [--out DIR]
```

The first run installs TLC and Java with mise and needs the network. Without mise, set `TLA2TOOLS` to a downloaded `tla2tools.jar` (v1.7.4, the version `run.ts` pins) and `JAVA` to a Java 11 or later binary, and keep the jar in `<stateRoot>/statechart/tools/`. `--tactics` is for Lean 4 only, and the command exits 2 when you pass it with a `.tla` file.

### Lean 4 proofs

The `.lean` file must be pinned to Lean `v4.34.1`, or be a standalone file with no `lean-toolchain`. Run:

```sh
<skill dir>/scripts/statechart FILE.lean THEOREM [--view FILE] [--tactics] [--out DIR]
```

- `THEOREM` is the full name of a theorem in `FILE.lean`, or a dotted suffix that only one theorem in it has. An unsafe declaration, or a definition that is not a theorem, exits 2.
- Always pass `--out` with a folder under `<stateRoot>/statechart/`. Without it, the command writes `<short-theorem>-proof/` next to `FILE.lean`, in the project tree.
- `--view FILE` gives the plain-English words for `lemmas.mmd` and `proof.mmd`.
- `--tactics` shows the raw Lean tactic lines in the boxes of `proof.mmd`.
- `--config` is for TLA+ only, and the command exits 2 when you pass it with a `.lean` file.
- The command looks for Lean in this order: `LEAN_SYSROOT`, then `lean` and `lake` on `PATH` from the package root, then a `mise` `http:lean` install pinned to `v4.34.1`. Each binary it finds must report `v4.34.1`. Any other pin or version exits 2.
- In a Lake package, the command runs `lake setup-file` in place. That writes the `.lake/` folder, and it can create `lake-manifest.json` when the package has none. So copy the package to `<stateRoot>/statechart/<name>/` first, and run the command on the copy.

## TLA+ workflow

### Write the spec

- Write each rule that the reader agrees to as an INVARIANT. A rule can be about a screen, a result, a stored value, or a message. If the model has no variable for a rule, add the variable. Never weaken a rule to make it hold.
- Write `Next` as a disjunction of the actions, such as `YouPressPlay \/ YouPressStop`. If you do not, TLC names every step `Next`.
- A state with no step out breaks `NoDeadlock`, also when it is a correct end state. When an INVARIANT or a PROPERTY already has that name, the rule is `CHECK_DEADLOCK`. Add to `Next` an action that is true only in the end states and changes nothing, such as `Done == phase \in {"paid", "failed"} /\ UNCHANGED vars`, and give it a label in `step()`.

### Pick the TLA+ chart

You do the work that needs judgment: the words on each state and arrow, the phases and their colors, the title, and the report to the reader. Put your work in a view module, and give it with `--view`.

To show the reader's words, the view exports `state(vars)`. The value that `state()` returns picks the form:

- A string gives a flat chart: `export const state = (v) => (v.paid ? "Paid" : "Paying");`
- An array gives parent states: `export const state = (v) => v.main.split(".");`
- An object gives one parallel region for each key: `export const state = (v) => ({ Playback: v.playback, Volume: v.volume });`

Label each state with what the reader can see or cares about, such as "Paying" or "Lease held, write pending". Keep variable names out of labels. In `vars`, a TLA+ sequence is an object with keys from 1, so `v.pc[1]` is `pc[1]`. A set is an array.

The view can also export `step(action, from, to)`. It gets the TLC action name and the values before and after the step, and it returns the label of the arrow. Write each step label as the user sees it happen, such as "you press play" or "the connect fails". Do not name the code or the TLA+ action. Two actions that end the same in the chart get the same label, so that they share one arrow.

When a step can occur only in some conditions, end its label with the condition in brackets, in the reader's words, such as `you press play [while the file loads]`. In a regions chart, the command writes the condition on the other regions on the arrow, in the words of their labels, such as `[when Offline]`. Your brackets replace it, and two arrows from one state can then look the same. So in a regions chart, do not write brackets for a condition on another region. When a value that no label shows decides where a step goes, name the result in the label, such as "the roster read fails".

The view can also export these:

- `group(vars)` returns the name of a phase. Each chart state gets the color of its group. When the model states behind one chart state are in different groups, that state gets no color.
- `colors` gives each group name a color class.
- `title` is a string that the chart shows at the top.

The command calls `state()` and `group()` at most once for each model state, and `step()` at most once for each step. The chart and the report both use those answers. So make each function depend only on its arguments.

The chart does not draw a step that stays in one label. Split a label when the reader must see such a step.

Aim for about 20 arrows or fewer, because a busier chart is hard to read. First return coarser labels from `state()`. Give one label to values that act the same, and leave out a detail that the reader does not need, such as a call in flight whose return changes nothing. Keep each state of a bug path, and keep each mark. When a merge changes a `breaks` state to `mayBreak`, it hides where a rule breaks. Do not merge two states that break different rules, because the reader then cannot see which rule breaks where. If the chart is still too busy, return `null` from `step()` for the steps that the reader does not need, such as a reset that every state has, or a step whose arrow repeats what other arrows show. Obey these rules when you hide steps:

- Keep each chart state reachable by arrows from a start state.
- Keep at least one arrow out of each chart state that has a step out in the model.
- Hide all the steps of an arrow, or none of them. When you hide only some, its condition gets narrower.
- In the hand-off, say which steps the chart hides.

### Read the TLA+ report

- In the chart, a state that breaks a rule has the class `breaks`. When only some model states behind it break the rule, it has the class `mayBreak`. The Legend names the rules of each mark. When two rules break, it names both on one mark, so say in the hand-off which state breaks which rule. In a regions chart, a state gets a mark when each combination of region states that includes it can break a rule. When a combination can break a rule and none of its states has a mark, each state in that combination gets a mark.
- TLC goes past a state that breaks a rule, so the chart shows the states after a bug.
- Because TLC goes past bugs, a model with no limit on its states can run without end. Keep the constants small, or add a CONSTRAINT.
- With a VIEW or a SYMMETRY, TLC counts states that it treats as the same as one state, and the chart draws that one state. An arrow can lead to it rather than to the state that the step reaches, and the report says so.
- TLC checks the rules in each state past a CONSTRAINT or an ACTION_CONSTRAINT, but it does not explore that state or check it for deadlock. When TLC's shortest path for a rule ends in such a state, the chart draws that state, and the report gives that path. The chart does not draw the other states past the bound. A deadlock in such a state does not show. TLC also checks the rules after each step that an ACTION_CONSTRAINT excludes, also when it reaches the next state another way. When TLC's shortest path for a rule ends with such a step, the chart draws that step.
- The command checks the rules with TLC on the config as written, with one worker. When a rule breaks, the command removes that rule and runs TLC again, until no rule breaks. After the first break, each run stops at 100,000 distinct states, so that a large model does not run without end. When a run reaches that bound or stops on an error, the report lists the rules that it did not check under "Rules not checked", and the chart does not mark them. A rule that is not checked can hold or break. To check it, remove the rules that break from the config, or make the model smaller. The bound adds a module that changes TLC's order of the variables, so for a property TLC can find a different counterexample than a run without the bound.
- `tlc.out` is what TLC printed on the config as written. When the chart does not show the bug path of a rule that breaks, `tlc-RULE.out` is what TLC printed for the run that found it. When TLC repeats its first warning, plain TLC prints it twice, but `tlc.out` shows it once, because TLC leaves the second copy out of the output that this command reads. That happens only when Java runs with `-XX:+UseParallelGC`, since otherwise TLC's first warning is its advice to pass that flag, which it prints once.

## Lean 4 workflow

One run elaborates `FILE.lean` once and writes up to four files to `--out`:

- `lemmas.mmd` is a `flowchart TD` of the lemmas that the theorem uses, with at most 60 nodes. Each lemma shows the start of its docstring, cut at a word or a clause, above its short name. The legend says `Arrows mean uses`. A solid arrow goes only through compiler helpers. A dotted `via def` arrow goes through one of your definitions, opaques, or inductives. A thick arrow is on a shortest path to an unproven gap.
- `proof.mmd` is a `flowchart TD` of the proof tree, with at most 40 boxes, when the theorem has tactic steps. The boxes leave out the types and binders, and they drop a parent prefix such as `mp.` from a nested split. They write the standard case tags `mp`, `mpr`, `inl`, `inr`, `zero`, `succ`, `nil`, `cons`, `true`, and `false` in plain English. Without `--tactics`, each box shows the claim, the new assumptions, the lemmas it uses, and the result: `Proven`, `Unproven gap (sorry)`, `Failing step`, `Open goal`, or `Depends on unproven gap`.
- `report.md` gives the verdict, the shortest paths to each unproven gap, the full list of axioms, and the lemma statements. For each box, it gives the full hypotheses, goals, and tactic script. It also gives the Lean diagnostics for the target theorem.
- `facts.json` is the `format: 1` JSON that `scripts/lean/Extract.lean` writes.

### Write a Lean 4 view

Put the plain-English titles, claims, group names, and branch descriptions in a `--view FILE` module. It can export these:

- `title`, a string or `{ lemmas?: string, proof?: string }`.
- `lemma(info)`, which returns a plain-English string, `{ label, group?, hide? }`, `null` to hide a clean supporting lemma, or `undefined`.
- `group(info)`, which returns a plain-English subgraph title in place of the module name, `null`, or `undefined`.
- `branch(info)`, which returns a plain-English string or `{ label, detail? }` for a box of the proof tree. `info` has a stable `id`, such as `"root"` or `"root.0"`, and `goal`, `newHyps`, `tactics`, `lemmas`, `status`, `caseTag`, `rawCaseTag`, `depth`, `isRoot`, `isLeaf`, and `times`. When `times > 1` folds branches that have different goals, `info.goal` is `""` and `info.newHyps` is empty.
- `caseLabel(tag, info)`, which returns a plain-English label for the arrow into a split branch, or `undefined`.

A view cannot make a proof look better than it is. The command enforces three rules:

- A view cannot hide the target theorem, a node with `sorry` or a failing step, a custom axiom, a node that runs native code, or a lemma that depends on an unproven gap or an axiom. When a view tries to, the command exits 2.
- A view cannot change a trust class or make an unproven branch green. The status classes, the red and amber shapes, the thick arrows, and the trust badges always come from Lean.
- When a view hides a clean supporting lemma, the command draws arrows past it to what it uses, and keeps all of its axioms, so that `checkAxioms` still agrees with `Lean.collectAxioms`. The legend and `report.md` give the count of hidden lemmas.

### Exit codes

- `0`: the proof is closed and uses no axioms other than `propext`, `Classical.choice`, and `Quot.sound`.
- `1`: the check found a problem: a `sorry`, a failing step in the target theorem, an open goal, native code that Lean does not check, such as `native_decide` or `Lean.ofReduceBool`, or a custom axiom.
- `2`: a bad argument, a bad `--view` export or a view that breaks a rule above, an unsupported Lean pin, a file with a `module` header, a theorem that is missing or matches more than one name, or a failed `checkAxioms` or `checkTree` check.
- `130` or `143`: `SIGINT` or `SIGTERM` stopped the run. The command killed the worker's process group and wrote nothing.

To read the tactics, the command elaborates the package's code. So the charts explain a proof. They do not replace a build of the package or a check of its axioms.

## Show the chart

Show `chart.mmd` for TLA+ to the user as a `mermaid` code block. For Lean 4, show `lemmas.mmd` first, and `proof.mmd` when the user wants the detail.

A TLA+ chart has a budget of 500 states, counted by TLC on the config as written. Above that, the chart draws only the paths to the rules that break, and when no rule breaks, the command writes no `chart.mmd`. It still checks each rule, and the report gives the state count and each bug path. To see the whole graph, make the model smaller.

Render charts with Pele. When the user asks for an image, or a chart is too large to read as text, follow `references/render.md`. Do not use a different renderer unless the user asks for it.

Optional, when the user wants to see the chart in a browser from the terminal: `node <skill dir>/viewer/open-chart.mjs <out dir> --open` writes `chart.html` next to `chart.mmd`, drawn by Pele from the CDN with the colors in `references/render.md`, and opens it. Leave out `--open` to only write the file. This viewer is the toolkit's own and is not part of the command (`node --test <skill dir>/viewer/open-chart.test.mjs`).

## Hand off

Give each chart and its Mermaid text to the person who must decide, and the command that makes the files again, with a new `--out` folder.

- For TLA+, add one line for each bug: the rule, the reader's sentence for that rule, and the path as the report numbers it. Say what the model leaves out, and which steps the view hides.
- For Lean 4, lead with `lemmas.mmd`, and give `proof.mmd` as the detail. List each unproven path and the exit verdict from `report.md`, and say which supporting lemmas the view hides.

When a TLA+ model describes code, replay each bug path against the real code, as a test or a live repro, one step for each action. If a bug does not occur, think that the model is wrong until you show that it is not.
