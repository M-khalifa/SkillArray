---
name: verify
description: >-
  Replays the reproducers and regression checks from a review on a before and
  an after snapshot and reports each finding as fixed, still failing,
  regressed or inconclusive. It runs the commands you give it with your own
  rights (only the target is copied) and never edits the target. Use for
  /verify.
argument-hint: "<init | run> -- <options>"
disable-model-invocation: true
license: MIT
compatibility: >-
  Requires Node.js 22+. The engine scripts ship inside this plugin; no
  other plugin is needed. It runs your commands with your own rights.
metadata:
  version: 1.2.4
---

# Verify

Re-runs a stated reproducer on the code before a fix and after it, and says what happened per finding. It makes no model call, never edits the target and never commits.

**It runs your commands with your own rights. Only the target is copied, not the machine.** There is no sandbox and no command filter (`node -e`, `python -c` and shell wrappers all run): read every `command` in the spec before you run it, and never run a spec you did not write or read.

```text
/verify init --from-run <review run dir> --out <spec file>
/verify run --spec <spec file> --before <dir|git ref> --after <dir|git ref> --out <new run dir> [--repo <git repo>] [--timeout <seconds>]
```

1. Find the engine. On Claude Code run `node "${CLAUDE_PLUGIN_ROOT}/scripts/locate-engine.mjs" --need verify.mjs`. On Codex run `node ../../scripts/locate-engine.mjs --need verify.mjs` from this skill's folder (use the full path to this folder). It prints one JSON line with `script`. No `--route` is passed, so the engine bundled in this plugin is used first (a cross-review or pair-review install is only a fallback). If it exits 2, show its message to the user and stop: the engine is bundled in this plugin, so it tells you to reinstall or update the skillarray plugin (no other plugin is needed).
2. Run `node <script> --help` and use its options.
3. `init` reads a finished review run and writes a spec skeleton: one case per finding, with the id and a short label. Every `command` is a `FILL:` placeholder. The user (or you, from the finding's own reproducer text) writes the real command. Never invent one; if the finding gives no reproducer, say so and leave the case out.
4. A case is `{ id, source, kind, command, cwd, expect }`. `command` is an argv array such as `["node", "test.js"]`, never one shell string. `cwd` is relative to the target and cannot leave it. `expect` describes the correct behavior: `exit` (default 0), `stdoutIncludes`, `stdoutExcludes`. `kind` is `reproducer` (must fail before, pass after) or `regression` (must pass both times). Paths: `cwd` is relative to the root of each copied target; relative paths inside `command` are resolved from that `cwd`; `--spec`, `--before`, `--after`, `--out` and `--repo` are resolved from the folder you run in. Sample spec (schema `verify-spec/1`):

```json
{ "schema": "verify-spec/1", "cases": [
  { "id": "F1", "source": "F1: crash on empty input", "kind": "reproducer", "command": ["node", "tests/empty.js"], "cwd": ".", "expect": { "exit": 0 } },
  { "id": "R1", "kind": "regression", "command": ["node", "tests/basic.js"], "expect": { "exit": 0, "stdoutIncludes": ["ok"] } }
] }
```

5. `run` copies the two targets into the run folder (a folder is copied; anything else is a git ref of `--repo`), then runs every case on a fresh copy of each (no copy is reused between cases). Links are copied as links; a link that points outside the target (or is absolute) is refused with a message, so a case can never write through it. It runs with a time limit (default 120 s) and a filtered environment, and writes `verify.json` and `verify.md`. The target is never changed.
6. Outcomes per case: `fixed`, `still-failing`, `regressed`, `held` (a regression check that still passes) or `inconclusive` with a reason (timeout, a run ended by a signal, output cut at 4 MB when the case checks the output, command missing, or the reproducer already passed before: `not-reproduced`). A case that checks only the exit code ignores output size. A reproducer whose before side crashed (signal) and whose after side passes is `fixed`. Only a normal exit with the wrong result counts as a failure. Exit 0 only when every reproducer is fixed and nothing regressed; 1 for still-failing or regressed; 2 for inconclusive or a usage error.
7. Show `verify.md` to the user. An `inconclusive` case is not a pass: say what is missing. Output excerpts are cut to 2 KB and secrets are removed; do not paste raw output the run did not keep.
8. `verify.json` (schema `verify/1`) holds the snapshot digests, the spec digest and the per-case results. It is evidence for `/snaptrail`, not a replacement for a review.
