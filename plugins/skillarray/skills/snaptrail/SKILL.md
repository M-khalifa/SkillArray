---
name: snaptrail
description: >-
  Writes the change paperwork (commit message, PR text, work-item comment,
  before/after table) for a change that was reviewed with cross-review or
  pair-review, compares or lists earlier records, and takes file snapshots
  with delta, link and stale checks. Use for /snaptrail.
argument-hint: "<capture | report | history | compare | changes | export | snapshot | delta | link | check> -- <options>"
disable-model-invocation: true
license: MIT
compatibility: >-
  Requires Node.js 22+. The engine scripts ship inside this plugin; no
  other plugin is needed.
metadata:
  version: 1.3.0
---

# SnapTrail

Reads a finished review run and writes the paperwork for the change. It makes no model call and never changes the run folder.

Record the outcomes first: after a fix (and `/skillarray:verify`, or `$verify` on Codex), the author decides each finding and records it with `review-run outcome --run-dir <run> F1=fixed ...`. Only then does a finding count as fixed here. SnapTrail does not read `verify.json`.

```text
/snaptrail <capture|report> --run-dir <review run dir> --out <dir> [options]
```

The other commands (`history`, `compare`, `changes`, `export`, `snapshot`, `delta`, `link`, `check`) are in [references/advanced.md](references/advanced.md).

1. Find the engine. On Claude Code run `node "${CLAUDE_PLUGIN_ROOT}/scripts/locate-engine.mjs" --need snaptrail.mjs`. On Codex run `node ../../scripts/locate-engine.mjs --need snaptrail.mjs` from this skill's folder (use the full path to this folder). It prints one JSON line with `script`, from the engine folder bundled in this plugin (checked against its `MANIFEST.json`; `SKILLARRAY_ENGINE_DIR` overrides it). Show the user every `warning:` line it prints. If it exits 2, show its message to the user and stop: it names what to reinstall or update.
2. Run `node <script> --help` and use its options. `capture` writes `snaptrail.json` only. `report` also writes `commit-message.txt`, `pr.md`, `ado-comment.md` and `before-after.md`. Existing files are never overwritten.
3. Ask the user for the review run folder and the output folder if they did not give them. The output folder must be outside the review run folder (`--out` inside it is refused); keep it outside the reviewed target too. Add `--ticket`, `--component`, `--type`, and `--repo` with `--base` when the user has them.
4. Show the output. Every `FILL:` line is a value SnapTrail could not find: the user fills it, you do not invent it. A `FILL:` followed by `(you write: ...)` needs a person (summary, root cause, links, test environment); the others are fixed by rerunning with `--ticket`, `--type`, `--component`, `--repo` and `--base`, or `--evidence` (a ready-check result file with its test results, not `verify.json`). Without `--evidence`, SnapTrail uses the ready-check result the run's `task-packet.md` names, if it exists and matches the run's snapshot. Byte-identical copies of a file (twin plugins, the generated engine bundle) are listed once with their copies. The paperwork is masked for known secret shapes, including private-key blocks, JWTs and URL passwords; read it before you post it.
5. Run `check` before relying on an old review ([references/advanced.md](references/advanced.md)).
