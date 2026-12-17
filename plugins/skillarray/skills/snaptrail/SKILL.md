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
  version: 1.2.4
---

# SnapTrail

Reads a finished review run and writes the paperwork for the change. It makes no model call and never changes the run folder.

```text
/snaptrail <capture|report> --run-dir <review run dir> --out <dir> [options]
/snaptrail <history|compare|changes|export> [options]
/snaptrail snapshot --target <dir> --label <name> --out <store dir>
/snaptrail delta --from <snapshot> --to <snapshot> [--out <file.md>] [--json]
/snaptrail link --snapshot <snapshot> (--run <review run dir> | --plan <plan>)
/snaptrail check --snapshot <snapshot> --target <dir>
```

1. Find the engine. On Claude Code run `node "${CLAUDE_PLUGIN_ROOT}/scripts/locate-engine.mjs" --need snaptrail.mjs`. On Codex run `node ../../scripts/locate-engine.mjs --need snaptrail.mjs` from this skill's folder (use the full path to this folder). It prints one JSON line with `script`, from the engine folder bundled in this plugin (checked against its `MANIFEST.json`; `SKILLARRAY_ENGINE_DIR` overrides it). If it exits 2, show its message to the user and stop: it names what to reinstall or update.
2. Run `node <script> --help` and use its options. `capture` writes `snaptrail.json` only. `report` also writes `commit-message.txt`, `pr.md`, `ado-comment.md` and `before-after.md`. Existing files are never overwritten.
3. Ask the user for the review run folder and the output folder if they did not give them. Add `--ticket`, `--component`, `--type`, and `--repo` with `--base` when the user has them.
4. Show the output. Every `FILL:` line is a value SnapTrail could not find: the user fills it, you do not invent it. A `FILL:` followed by `(you write: ...)` needs a person (summary, root cause, links, test environment); the others are fixed by rerunning with `--ticket`, `--type`, `--component`, `--repo` and `--base`, or `--evidence`. Without `--evidence`, SnapTrail uses the ready-check result the run's `task-packet.md` names, if it exists and matches the run's snapshot. Byte-identical copies of a file (twin plugins, the generated engine bundle) are listed once with their copies.
5. `history`, `compare`, `changes` and `export` only read earlier `snaptrail.json` records under `--dir`.
6. `snapshot` writes a write-once manifest (path, size, sha256 per file, tree digest; no contents; secret-like names such as `.env` and `*.pem` by name only). `delta` lists added, removed and changed files. `link` records which review run or plan used a snapshot and whether the run's `snapshotHash` matches. `check` reports freshness and link validity on separate lines and exits 1 when the target no longer matches or a linked review was made on other bytes (`link mismatch`); a fresh target never hides a link mismatch. When the target no longer matches it reports each linked record as "evidence stale". Run `check` before relying on an old review.
