---
name: blueprint
description: >-
  Turns an approved design into a traceable plan that Preflight can review
  (implementation, change or recovery), revises it after a Preflight review,
  and grounds, drafts, compares, diagrams designs and plans and records a
  local approval note (freeze).
  It writes; it never reviews or approves. Use for plan writing or /blueprint.
argument-hint: "<plan | revise | discover | design | challenge | compare | diagram | freeze> -- <files>"
disable-model-invocation: true
license: MIT
compatibility: >-
  Requires Node.js 22+. The engine scripts ship inside this plugin; no
  other plugin is needed.
metadata:
  version: 1.3.0
---

# Blueprint

Plan writer. Approved design in, traceable plan out, structure checks clean, inputs ready for `/preflight`. A human decides what happens next.

```text
/blueprint plan -- <design file>
/blueprint revise -- <plan> <earlier Preflight run folder>
/blueprint discover|diagram|compare|freeze ...   (scripts, no model)
/blueprint design|challenge ...                  (procedures for you, below)
```

## Never

- Review, grade or approve the plan, or say it is ready. That is `/preflight`.
- Accept a risk, answer an indicator question, mark evidence, or decide that a finding is waived.
- Write the Preflight packet (`task-packet.md`), `basis/`, `evidence/`, the plan record or any run folder.
- Run a plan step or touch a live system.
- Invent a fact about a live system (window, owner, abort authority, RPO). A missing fact stays a placeholder and goes into `questions.md`.
- Edit a check, a template column or a policy row to make a check pass.
- Let `challenge` output stand as a review verdict: it is advisory. Never run `freeze` as the approver or pass `--i-am-the-approver` yourself.
- Call the writer human. The writer is you: say which model you are.
- Say a design is approved (only the owner can; nothing checks it), or propose a reviewer roster (Preflight's job).

## Setup

1. Find the engine. On Claude Code run `node "${CLAUDE_PLUGIN_ROOT}/scripts/locate-engine.mjs" --need blueprint.mjs`. On Codex run `node ../../scripts/locate-engine.mjs --need blueprint.mjs` from this skill's folder (use the full path to this folder). It prints one JSON line; `skillDir` is the engine folder bundled in this plugin (`<plugin>/engine`, checked against its `MANIFEST.json`; `SKILLARRAY_ENGINE_DIR` overrides it). If it exits 2, show its message to the user and stop: it names what to reinstall or update. Below, `scripts/` and `references/` mean those folders in `skillDir`. Read `references/blueprint.md` and the template `references/plan-templates/<kind>.md` there.
2. Ask the user for: the approved design file (and who approved it: you cannot prove approval), the plan kind (`implementation`, `change` or `recovery`), the repository path (implementation plans), the folder for `blueprint-run/` (outside the owner's inputs folder), the owner's inputs folder, and your own model id for `--writer-model` (self-reported). Optional: the design's own review report.

## /blueprint plan

1. Read the design and the original request. List the design's obligations as `R1`, `R2`, ... with the source span (`design.md:12-14`) and one line each; cite one numbered "Proposed change" item per span, or name each (`obligations 2, 3`). Put every ambiguous sentence in `blueprint-run/questions.md` as `- [ ] <question>`, and any obligation of the request the design dropped as `- [ ] BLOCKING: <question>` (the owner decides whether the design changes); never assume.
2. A question that blocks the plan is `- [ ] BLOCKING: <question>`: stop, ask the owner, record the answer, tick it. `handoff` gives no command while one is open.
3. For an implementation plan, read the repository. Every file or function a step names must exist, or be written `NEW:path`.
4. Draft the plan from the template. `## Requirements` is the table of step 1. Every step has: reason, a check (a command or measurable test), an expected result that is not taken from the code being written, a recovery strategy, depends-on, paths, and `Serves` (its requirement ids). Change and recovery plans fill the timing tables from facts the owner stated.
5. Each open finding of the design review becomes a step or an `Open risks` line with an owner and a reason. None is dropped.
6. Self-check, then run and fix until clean:
   `node scripts/blueprint-trace.mjs <plan> --design <design>` and `node scripts/plan-check.mjs <plan> [--repo <repo>]`.
   A failing timing rule is a plan defect to fix, not to explain. After 3 fix rounds with errors left, stop and show them.
7. Run `node scripts/blueprint.mjs handoff --plan <plan> --design <design> --out <blueprint-run> --inputs <inputs folder> --writer-model <your model id> [--repo <repo>] [--human-edited]`. On exit 0, show the whole handoff output (it holds the `preflight.mjs prepare` command, with `--writer ai`, or `--writer mixed` with `--human-edited`, and what the owner still supplies); otherwise its reason, no command. Then stop.

The coverage claim and `requirements.json` stay in `blueprint-run/`. Never put that folder in the inputs folder.

## /blueprint revise

1. `node scripts/blueprint.mjs findings --from-run <earlier run> --out <dispositions.json>`.
2. Keep a copy of the earlier plan, then edit the plan. Keep the requirement ids; a removed or changed requirement needs `R<n>: <reason>` in `questions.md`.
3. Set each finding's disposition: `fixed` (name the step), `disputed` or `needs-owner`, each with a reason. Never `accepted`, `approved` or `waived`: that is the owner's act.
4. `node scripts/blueprint.mjs check-dispositions --file <dispositions.json> --plan <plan>`, then run step 6 of `plan`.
5. `node scripts/blueprint.mjs handoff ... --previous <earlier plan> --recheck-from <earlier run>`. It prints the `preflight.mjs recheck` command with the earlier writer models carried forward (it reads the earlier plan record); never drop one. Show the dispositions and, on exit 0 only, the command; otherwise its reason. Stop.

## Other commands

Engine located as in Setup; none calls a model. Input: `discover` reads a design; `diagram`, `compare` and `freeze` read a plan, so run `plan` first (they refuse a design file).

- `discover --repo <dir> --design <file> --out <report.md>`: which backticked paths and symbols of the design exist in the repository (`git ls-files`) and which are missing; also writes `<report>.json`. A file name found in several folders is `ambiguous` with every match listed; a symbol lists code files before docs. Write a file the design will create as `NEW:path` or `path` followed by (new); a name with `<...>` is a placeholder, not checked. Use it before `plan` and put each MISSING name in `questions.md`.
- `diagram --plan <plan> --out <file.md>`: Mermaid flowchart of steps, dependencies and the requirements each serves.
- `compare --plan <older> --plan <newer> [--out <report.md>] [--json]`: requirements and steps added, removed or changed; a changed step shows each changed column, old and new. Refuses a file with no Requirements or Steps table.
- `freeze --plan <plan> --approver "<name>" --approval-note <file> [--writer-model <id>]`: appends a local approval note for this exact plan digest to `<plan>.approvals.jsonl`. The note is self-declared (the tool cannot prove who ran it): a record, not an approval. Only the owner runs it, in their own terminal. It refuses a missing approver, the writer model as approver, and a non-terminal run unless the owner passes `--i-am-the-approver`. `freeze --plan <plan> --check` says fresh or stale (exit 1): any plan change makes the note stale. Never run it for the owner.

## /blueprint design and /blueprint challenge

These need a model: your procedures, not scripts. Setup above is for `plan` and `revise` only. First read `design-template.md` or `challenge-template.md` in this skill's own `references/` folder, not the engine's.

- `design -- <brief>`: write `design.md` and `questions.md` into one folder the owner names (outside the owner's inputs folder), with the template's sections, one statement per line so requirements can cite `design.md:12-14` (the file's own line numbers; add no number prefixes). Every unknown stays an open question; invent no fact. Check each external fact you rely on with a doc or a free, read-only probe (GET, no login, no internal names), save its output next to the design and cite it; with no public doc, use vendor-shipped code or a capture, else mark it `OPEN:`. Cite code at a named commit. Search again for every "X does not exist or is not called" claim just before the challenge: it is the easiest claim to get wrong. When the brief sets a cost or speed limit, measure the dominant cost once before designing around it. Then run the challenge in a fresh context (Self-check below). The owner approves the design; you cannot.
- `challenge -- <design or plan>`: write `challenge.md` listing assumptions, gaps and risks, each with a quote and a question for the owner. It is advisory, never a verdict, never "ready" or "approved"; a real review is `/cross-review` or `/preflight`.

## Self-check (design and plan)

For a design, give the brief and `design.md` only (no conversation, no other files) to a fresh context: a new subagent on Claude Code, a separate `codex exec` on Codex. Before a call to another vendor's model, replace people, customer, host and internal repo names in a copy of both files and search the copy for them. It writes `challenge.md` from `challenge-template.md` next to the design; you then fix what evidence settles and list the rest as `OPEN:`, and write `challenge-disposition.md`: one row per item (fixed, question, risk or declined with a reason), so none is dropped. After editing, check every `obligation N` and `design.md:N` reference still points where it should. Your own in-context check misses what a fresh reader finds. For a plan, and after fixing a design, ask your draft the `challenge-template.md` questions plus, scaled to the task: does it solve the original request, not your summary; which assumption is unchecked (check it, or mark it unverified); who else uses or links each changed thing; the simplest alternative, no change included; how every check could pass while the owner still loses what it protects; can every copy be undone; is every obligation still there; what is lost if a step fails halfway, runs twice or hits a cap; what each output says when its evidence is missing or stale. Fix what evidence settles; show only real changes, what stays unverified, and the owner's decisions as `BLOCKING` questions.
