---
name: preflight
description: >-
  Reviews a plan before anyone runs it (implementation plan, change, migration
  or recovery runbook) with two blind reviewers and a fresh auditor, and picks
  cross-review or pair-review from the plan's writer and the saved models.
  Use for plan review or /preflight.
argument-hint: "<implementation | change | migration | recovery | recheck> -- <plan>"
disable-model-invocation: true
license: MIT
compatibility: >-
  Requires Node.js 22+ and the cross-review or pair-review plugin (or skills
  folder) installed, with its saved reviewer choices.
metadata:
  version: 1.2.4
---

# Preflight

Front door for plan review. It reviews a plan, never runs one, and a human decides: READY FOR APPROVAL is not an approval.

```text
/preflight <word> -- <plan>
```

Words: `implementation`, `change`, `migration`, `recovery`, `recheck`. `lite` and `quick` are refused: Preflight needs the exchange.

1. Find the engine. On Claude Code run `node "${CLAUDE_PLUGIN_ROOT}/scripts/locate-engine.mjs" --need preflight.mjs`. On Codex run `node ../../scripts/locate-engine.mjs --need preflight.mjs` from this skill's folder (use the full path to this folder). It prints one JSON line: `script` is `preflight.mjs` and `skillDir` is the cross-review or pair-review skill folder (the file is the same in both). If the user or the saved config already names the review skill, add `--route cross` or `--route pair` so that plugin is preferred; otherwise leave it out (cross-review is preferred, then pair-review) and, if step 3 names the other route, run the locator again with `--route`. If it exits 2, show its message to the user and stop: it names the plugin to install or update. Read `references/preflight.md` in `skillDir`.
2. Ask the user for the inputs folder (`plan/`, `basis/`, optional `ticket/`, `requirements/`, `evidence/`), who wrote the plan (human, or an AI and which model) and any ticket number.
3. Run `node <script> prepare <word> --inputs <folder> --header-out <file> --writer <kind>` (add `--writer-model`, `--external-ref`, `--sync-data` as needed). It screens the inputs for secrets, creates the plan record, checks the models and names the route: stop and show its output if it refuses. A secret hit lists file and line; the user replaces the file, you never edit or redact it.
   If `skillDir` is not a folder named `cross-review` or `pair-review` (the bundled engine folder is named `engine`), pass `--skill cross-review` (or `--skill pair-review` for `--route pair`) to every engine command that sets up or shows a skill: `review-config.mjs`, `ready.mjs` and `review-run.mjs switch-seat`. `review-run.mjs phase1|phase2|audit` takes the skill from the run's `run.json`. Without the flag those commands refuse and name it.
4. Write `task-packet.md` as the header it wrote plus the packet sections, then continue as the chosen skill (`/cross-review` or `/pair-review`, its Preflight steps), starting Phase 1 with the auditor the front door named.
5. For `recheck`, run `node <script> recheck --from-run <earlier run dir> --inputs <folder> --out <new run dir>/task-packet.md`. Its output is a packet only, not reviewed, and shows no headline.

`/cross-review preflight <word>` and `/pair-review preflight <word>` do the same with one skill forced; the checks are identical.
