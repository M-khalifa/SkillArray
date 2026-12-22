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
  Requires Node.js 22+. The engine scripts ship inside this plugin. Running
  the two-reviewer review (Phase 1 onward) also needs the cross-review or
  pair-review plugin installed, and qualified reviewer seats (saved reviewer
  choices).
metadata:
  version: 1.3.0
---

# Preflight

Front door for plan review. Its job: prepare and check the plan packet, then hand it to `/cross-review` or `/pair-review` for the review. It reviews a plan, never runs one, and a human decides: READY FOR APPROVAL is not an approval.

```text
/preflight <word> -- <plan>
```

Words: `implementation`, `change`, `migration`, `recovery`, `recheck`. `lite` and `quick` are refused: Preflight needs the exchange.

1. Find the engine. On Claude Code run `node "${CLAUDE_PLUGIN_ROOT}/scripts/locate-engine.mjs" --need preflight.mjs`. On Codex run `node ../../scripts/locate-engine.mjs --need preflight.mjs` from this skill's folder (use the full path to this folder). It prints one JSON line: `script` is `preflight.mjs` and `skillDir` is the engine folder bundled in this plugin (`<plugin>/engine`, checked against its `MANIFEST.json`; `SKILLARRAY_ENGINE_DIR` overrides it). No other plugin is needed to find it. `--route cross` or `--route pair` only matters for an external engine. Show the user every `warning:` line it prints. If it exits 2, show its message to the user and stop: it names what to reinstall or update. Read `references/preflight.md` in `skillDir`.
2. For `recheck` (a plan already reviewed once), skip to step 6: it does not use `prepare`. Otherwise ask the user for the inputs folder (`plan/`, `basis/`, optional `ticket/`, `requirements/`, `evidence/`), who wrote the plan (human, or an AI and which model) and any ticket number. A Preflight seat cannot run tests or probes: put runnable test or probe output in `evidence/`, produced with `ready.mjs --exec`.
3. Run `node <script> prepare <word> --inputs <folder> --header-out <file> --writer <kind>` (add `--writer-model`, `--external-ref`, `--sync-data` as needed). It screens the inputs for secrets, creates the plan record, checks the models and names the route: stop and show its output if it refuses. A secret hit lists file and line; the user replaces the file, you never edit or redact it.
   If `skillDir` is not a folder named `cross-review` or `pair-review` (the bundled engine folder is named `engine`), pass `--skill cross-review` (or `--skill pair-review` for `--route pair`) to every engine command that sets up or shows a skill: `review-config.mjs`, `ready.mjs` and `review-run.mjs switch-seat`. `review-run.mjs phase1|phase2|audit` takes the skill from the run's `run.json`. Without the flag those commands refuse and name it.
4. Write `task-packet.md` as the header it wrote plus the packet sections. Phase 1 onward is run by the cross-review (or pair-review) plugin, which is a separate install: the bundled engine has the scripts but not the phase steps. Before continuing, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/locate-engine.mjs" --phase-skill cross` (`pair` for the pair route; on Codex use the path from step 1). That plugin must be the same major.minor version as skillarray or newer, else it is refused with its version named. If it exits 2, show its message to the user and stop: the packet is ready, the review is not run. If it succeeds, continue as the chosen skill (`/cross-review` or `/pair-review`, its Preflight steps), starting Phase 1 with the auditor the front door named; the review steps are that skill's.
5. First run on a machine: a result can reach READY only after each reviewer program passed the paid seat-isolation qualification (`node <script> qualify --route cross|pair --runtime claude|codex`; without `--yes-paid` it prints the call count and starts nothing; 25 paid calls for a Claude seat, 7 for Codex, repeated after every CLI update). On Windows a Codex seat runs under a permission profile, so qualify it with `node <script> qualify --route cross|pair --runtime codex --yes-paid --model <model> [--effort <level>] --mechanism profile`; the qualification record is per skill, runtime, OS and mechanism. Tell the user this and ask before running it. Also ask which transport the reviewers use (`native` agents or `cli`; `review-config.mjs seats --preflight --transport native|cli`; always pass `--preflight` when building the seats file for a Preflight run): Preflight seats run as CLI seats in a staged folder, with no shell and no web.
6. For `recheck`, run `node <script> recheck --from-run <earlier run dir> --inputs <folder> --out <new run dir>/task-packet.md`. Its output is a packet only, not reviewed, and shows no headline.

`/cross-review preflight <word>` and `/pair-review preflight <word>` do the same with one skill forced; the checks are identical.
