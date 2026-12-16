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
  Requires Node.js 22+ and the cross-review or pair-review skill (same plugin
  or skills folder) with its saved reviewer choices.
metadata:
  version: 1.2.4
---

# Preflight

Front door for plan review. It reviews a plan, never runs one, and a human decides: READY FOR APPROVAL is not an approval.

```text
/preflight <word> -- <plan>
```

Words: `implementation`, `change`, `migration`, `recovery`, `recheck`. `lite` and `quick` are refused: Preflight needs the exchange.

1. Find `scripts/preflight.mjs` in the `cross-review` skill folder next to this one (or the `pair-review` folder: the file is the same). Read `references/preflight.md` there.
2. Ask the user for the inputs folder (`plan/`, `basis/`, optional `ticket/`, `requirements/`, `evidence/`), who wrote the plan (human, or an AI and which model) and any ticket number.
3. Run `node scripts/preflight.mjs prepare <word> --inputs <folder> --header-out <file> --writer <kind>` (add `--writer-model`, `--external-ref`, `--sync-data` as needed). It screens the inputs for secrets, creates the plan record, checks the models and names the route: stop and show its output if it refuses. A secret hit lists file and line; the user replaces the file, you never edit or redact it.
4. Write `task-packet.md` as the header it wrote plus the packet sections, then continue as the chosen skill (`/cross-review` or `/pair-review`, its Preflight steps), starting Phase 1 with the auditor the front door named.
5. For `recheck`, run `node scripts/preflight.mjs recheck --from-run <earlier run dir> --inputs <folder> --out <new run dir>/task-packet.md`. Its output is a packet only, not reviewed, and shows no headline.

`/cross-review preflight <word>` and `/pair-review preflight <word>` do the same with one skill forced; the checks are identical.
