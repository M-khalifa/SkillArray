# Blueprint: plan writer (engine reference)

`/blueprint` turns an approved design into a plan that `/preflight` can review. It writes the plan and checks its structure. It never reviews, grades or approves the plan, never accepts a risk, and never writes the Preflight packet, `basis/`, evidence or the plan record. The skill is `skills/blueprint/` of the `skillarray` plugin; the scripts live here, beside `plan-check.mjs` and `preflight.mjs`.

## Scripts

| Script | Does | Model call |
|---|---|---|
| `scripts/blueprint-trace.mjs <plan.md> [--design f] [--previous old.md [--reasons questions.md]] [--json f] [--text f]` | Traces the plan's Requirements table to the `Serves` column of its Steps table, both ways. Checks source spans against the design. Revision: ids stay stable | none |
| `scripts/blueprint.mjs handoff ...` | Runs the trace and `plan-check.mjs`, writes the run folder, prints the `preflight.mjs prepare` (or `recheck`) command with the writer flags | none |
| `scripts/blueprint.mjs findings --from-run <run> --out <file>` | Lists the earlier Preflight findings as a disposition list, every disposition open | none |
| `scripts/blueprint.mjs check-dispositions --file <f> --plan <plan.md> [--from-run <run>]` | Checks the list against the earlier run's findings (none missing, none invented): fixed, disputed or needs-owner, each with a reason; "fixed" names a real step | none |
| `scripts/plan-check.mjs`, `references/plan-templates/` | Unchanged apart from the `Serves` column and the Requirements table in the templates | none |

All exit 0 clean, 1 with errors, 2 on usage errors. The trace proves structure only. With `--design` it also checks that each numbered item (numbered once, 1, 2, 3, ...) under the design's "Proposed change" heading is cited by a requirement whose span holds only that item, or that names it (`obligations 2, 3`); a broad span alone covers nothing. A design with no such list gets a note: completeness was not checked. It never checks that a requirement keeps the item's meaning. The check covers only that numbered "Proposed change" list: acceptance checks or numbered items elsewhere are mapped to steps by the writer, not checked mechanically; an indented next number, a second "Proposed change" heading or an unclosed code fence stops with exit 1.

## Plan format

- `Plan kind: implementation | change | recovery` and the sections of the matching template.
- `## Requirements`: one table, columns `Id | Requirement | Source`. Ids are `R1`, `R2`, ... Source ends in `:line` or `:start-end` of the design file.
- `## Steps`: the template's table plus a `Serves` column: the requirement ids the step meets (`R1, R3`). A step with no requirement, or a requirement with no step, is an error.
- Open design-review findings become a step or an `Open risks` line with an owner and a reason; none is dropped.

## Run folder (`blueprint-run/`, outside the inputs folder)

`requirements.json`, `coverage-claim.md`, `trace.json`, `plan-check.json`, `plan-check.txt`, `handoff.txt`, and the model's own `questions.md` (open items as `- [ ]`, items the plan cannot start without as `- [ ] BLOCKING: ...`; reasons for a removed or changed requirement as `R3: <reason>`). Once the output folder passes its safety checks, `handoff` renames an earlier `handoff.txt` to `handoff.previous.txt` before it reads the plan or design, so a later failure leaves no command that looks current (a usage error before that point leaves it). An open BLOCKING item in `questions.md` or the design stops it with no handoff and no command (exit 1); so does a `questions.md` that exists but cannot be read (exit 2). `handoff.txt` says whether design obligations were checked. It never checks that the design was approved. `handoff` refuses an output folder inside the inputs folder, and one that is, or sits inside, a folder holding a Preflight run (`task-packet.md`, `run.json` or `preflight/`). Staging also refuses the claim files and any file carrying the `blueprint-coverage-claim` marker. Staging copies only `plan/ basis/ ticket/ requirements/ evidence/`, so a coverage claim kept outside never reaches a seat or the auditor.

## Writer record

Blueprint does not write the plan record. `handoff` prints `--writer ai --writer-model <id>` (or `--writer mixed` with `--human-edited`) for `preflight.mjs prepare`/`recheck`. The model id is typed by the caller and self-reported; Preflight then requires seat A, seat B and the auditor to differ from it. For a revision, `handoff` reads the earlier plan record and prints every earlier writer model plus the new one (Preflight replaces the record when writer flags are given); an earlier `human`, `mixed` or `unknown` writer prints `--writer mixed`.

## Revise

1. `blueprint.mjs findings --from-run <earlier run> --out dispositions.json`.
2. Edit the plan; keep ids stable (a removed or changed requirement needs `R<n>: <reason>` in `questions.md`).
3. Fill every disposition: `fixed` (with the step), `disputed` or `needs-owner`, each with a reason. `accepted`, `approved`, `waived` are refused: Blueprint never accepts a risk.
4. `blueprint.mjs check-dispositions`, then `handoff --previous <earlier plan> --recheck-from <earlier run>`. The re-review is `preflight.mjs recheck`: a new blind review.
