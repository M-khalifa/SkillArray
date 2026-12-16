---
name: snaptrail
description: >-
  Writes the change paperwork (commit message, PR text, work-item comment,
  before/after table) for a change that was reviewed with cross-review or
  pair-review, and compares or lists earlier records. Use for /snaptrail.
argument-hint: "<capture | report | history | compare | changes | export> -- <options>"
disable-model-invocation: true
license: MIT
compatibility: >-
  Requires Node.js 22+. The engine scripts ship inside this plugin; no
  other plugin is needed.
metadata:
  version: 1.2.4
---

# SnapTrail

Reads a finished review run and writes the paperwork for the change. It makes no model call and never changes the run folder.

```text
/snaptrail <capture|report> --run-dir <review run dir> --out <dir> [options]
/snaptrail <history|compare|changes|export> [options]
```

1. Find the engine. On Claude Code run `node "${CLAUDE_PLUGIN_ROOT}/scripts/locate-engine.mjs" --need snaptrail.mjs`. On Codex run `node ../../scripts/locate-engine.mjs --need snaptrail.mjs` from this skill's folder (use the full path to this folder). It prints one JSON line with `script`, from the engine folder bundled in this plugin (checked against its `MANIFEST.json`; `SKILLARRAY_ENGINE_DIR` overrides it). If it exits 2, show its message to the user and stop: it names what to reinstall or update.
2. Run `node <script> --help` and use its options. `capture` writes `snaptrail.json` only. `report` also writes `commit-message.txt`, `pr.md`, `ado-comment.md` and `before-after.md`. Existing files are never overwritten.
3. Ask the user for the review run folder and the output folder if they did not give them. Add `--ticket`, `--component`, `--type`, and `--repo` with `--base` when the user has them.
4. Show the output. Every `FILL:` line is a value SnapTrail could not find: the user fills it, you do not invent it.
5. `history`, `compare`, `changes` and `export` only read earlier `snaptrail.json` records under `--dir`.
