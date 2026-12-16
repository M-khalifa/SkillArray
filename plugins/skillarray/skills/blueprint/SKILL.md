---
name: blueprint
description: >-
  Turns an approved design into a traceable plan that Preflight can review
  (implementation, change or recovery), and revises it after a Preflight
  review. It writes the plan; it never reviews or approves it.
  Use for plan writing or /blueprint.
argument-hint: "<plan | revise> -- <design file>"
disable-model-invocation: true
license: MIT
compatibility: >-
  Requires Node.js 22+ and the cross-review or pair-review plugin installed
  next to this one (its scripts are the engine).
metadata:
  version: 1.2.4
---

# Blueprint

Plan writer. Approved design in, traceable plan out, structure checks clean, inputs ready for `/preflight`. A human decides what happens next.

```text
/blueprint plan -- <design file>
/blueprint revise -- <plan> <earlier Preflight run folder>
```

`discover`, `design`, `compare`, `challenge`, `diagram` and `freeze` are not built. If asked, say so; do not improvise them.

## Never

- Review, grade or approve the plan, or say it is ready. That is `/preflight`.
- Accept a risk, answer an indicator question, mark evidence, or decide that a finding is waived.
- Write the Preflight packet (`task-packet.md`), `basis/`, `evidence/`, the plan record or any run folder.
- Run a plan step or touch a live system.
- Invent a fact about a live system (window, owner, abort authority, RPO). A missing fact stays a placeholder and goes into `questions.md`.
- Edit a check, a template column or a policy row to make a check pass.
- Call the writer human. The writer is you: say which model you are.

## Setup

1. Find the engine. On Claude Code run `node "${CLAUDE_PLUGIN_ROOT}/scripts/locate-engine.mjs" --need blueprint.mjs`. On Codex run `node ../../scripts/locate-engine.mjs --need blueprint.mjs` from this skill's folder (use the full path to this folder). It prints one JSON line; `skillDir` is the cross-review or pair-review skill folder (the files are the same in both). The route is not known here, so no `--route` is passed (cross-review is preferred, then pair-review). If it exits 2, show its message to the user and stop: it names the plugin to install or update. Below, `scripts/` and `references/` mean those folders in `skillDir`. Read `references/blueprint.md` and the template `references/plan-templates/<kind>.md` there.
2. Ask the user for: the approved design file (and who approved it: you cannot prove approval), the plan kind (`implementation`, `change` or `recovery`), the repository path (implementation plans), the folder for `blueprint-run/` (outside the owner's inputs folder), the owner's inputs folder, and your own model id for `--writer-model` (self-reported). Optional: the design's own review report.

## /blueprint plan

1. Read the design. List its obligations as `R1`, `R2`, ... with the source span (`design.md:12-14`) and one line of text each. Put every ambiguous sentence in `blueprint-run/questions.md` as `- [ ] <question>`; never assume.
2. If a question blocks the plan, stop and ask the owner. Record the answer in `questions.md` and tick the item.
3. For an implementation plan, read the repository. Every file or function a step names must exist, or be written `NEW:path`.
4. Draft the plan from the template. `## Requirements` is the table of step 1. Every step has: reason, a check (a command or measurable test), an expected result that is not taken from the code being written, a recovery strategy, depends-on, paths, and `Serves` (its requirement ids). Change and recovery plans fill the timing tables from facts the owner stated.
5. Each open finding of the design review becomes a step or an `Open risks` line with an owner and a reason. None is dropped.
6. Run, and fix until clean:
   `node scripts/blueprint-trace.mjs <plan> --design <design>` and `node scripts/plan-check.mjs <plan> [--repo <repo>]`.
   A failing timing rule is a plan defect to fix, not to explain. After 3 fix rounds with errors left, stop and show them.
7. Run `node scripts/blueprint.mjs handoff --plan <plan> --design <design> --out <blueprint-run> --inputs <inputs folder> --writer-model <your model id> [--repo <repo>] [--human-edited]`. It writes the run files and prints the `preflight.mjs prepare` command with `--writer ai --writer-model <id>`. Show that output and the list of what the owner still supplies (`plan/`, `basis/` with the design, evidence, ticket). Stop there.

The coverage claim and `requirements.json` stay in `blueprint-run/`. Never put that folder in the inputs folder.

## /blueprint revise

1. `node scripts/blueprint.mjs findings --from-run <earlier run> --out <dispositions.json>`.
2. Keep a copy of the earlier plan, then edit the plan. Keep the requirement ids; a removed or changed requirement needs `R<n>: <reason>` in `questions.md`.
3. Set each finding's disposition: `fixed` (name the step), `disputed` or `needs-owner`, each with a reason. Never `accepted`, `approved` or `waived`: that is the owner's act.
4. `node scripts/blueprint.mjs check-dispositions --file <dispositions.json> --plan <plan>`, then run step 6 of `plan`.
5. `node scripts/blueprint.mjs handoff ... --previous <earlier plan> --recheck-from <earlier run>`. It prints the `preflight.mjs recheck` command with the earlier writer models carried forward (it reads the earlier plan record); never drop one. Show the dispositions and stop.
