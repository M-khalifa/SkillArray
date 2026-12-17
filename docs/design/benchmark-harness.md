# Benchmark harness — design

`bench/score.mjs` is built and tested (39 tests, `node --test
bench/tests/score.test.mjs`). The 4-arm run orchestration
(`bench/run-comparison.mjs`) is also built and tested against a fake
adapter. What's missing is the actual data: no real benchmark run has
happened yet. That needs labeled cases, live model access, and a real
budget.

## What the scorer does

`bench/score.mjs` takes a real `findings.json` (the schema is in
`review-protocol.md`) and a labeled ground-truth defect file, and
computes precision, recall, F1, severity-weighted recall, how many
independently-corroborated findings were actually real, and
cost-per-confirmed-defect when a cost figure is supplied. It also
tracks canonicalization false-merges, but only when given an explicit
origin-to-defect mapping — that can't be inferred automatically, so it
reports `null` rather than guessing zero.

It also has a `calibrationTable()` function: given scored runs with
known ground truth, it buckets findings by basis, evidence strength,
verifier confirmation, and independent discovery, then computes the
real hit rate per bucket. That's the path to eventually saying something
like "findings with EXECUTED basis and REPRODUCED evidence were right
94% of the time" — earned from outcomes, not from a model's own stated
confidence.

Matching a ground-truth defect to a finding defaults to a substring-hint
heuristic, which is weak and documented as such. A real run should use
an explicit `--mapping` file instead, produced by a human or an
independent adjudication pass.

## The four arms

`bench/run-comparison.mjs` runs:

1. Claude alone
2. Codex alone
3. Independent union (1+2's findings merged, no cross-examination — the
   baseline SkillArray needs to beat to justify its own cost)
4. Full SkillArray

Further ablations are still just design ideas, not built: running the
same model twice instead of two different ones, disabling identity
blinding (`docs/design/blinding-ablation.md`), and adding the
Falsification pass (`docs/design/ux-modes.md`'s DEEP tier).

## The budget problem

SkillArray needs to win on more than raw spend. Arm 4 uses more tokens
than arms 1-3 by construction, so a fair comparison holds total token
spend constant and asks which arm gets the best precision/recall at that
budget — comparing a single strong model run at 3x effort against
SkillArray at its normal effort, not against SkillArray at 3x too.
Dollar cost matters alongside token count too, since pricing differs
across providers. Any comparative claim needs to state the budget it was
measured at, or it isn't really a claim.

That comparison isn't fully possible yet: `codex-dispatch.mjs` and
`opencode-dispatch.mjs` now report token usage from each provider's own
event stream, but `estimated_cost_usd` is still always null (no price
table), `pair-review`'s Claude subagents report no usage at all, and
`bench/adapters/live.mjs`'s `skillarray`/`union` arms only capture the
outer process's usage, not what a spawned Codex reviewer used inside the
run.

## Getting labeled cases

A few ways to build the case set, roughly cheapest to hardest:

- Seeded mutation defects — fully controlled ground truth, cheap to
  build. An existing bug checklist from real work is a natural seed.
- Real historical PR defects — closer to organic bugs, but needs a
  repository with clean bug-fix history and licensing that allows reuse.
- Security defects — rare enough in the wild that they probably need
  their own seeded corpus (known CWE patterns injected into a fixture).
- Architecture/document contradictions — a planted contradiction in a
  design doc, to exercise the Architecture/Document review profiles.
- Licensed public benchmarks, only where reuse is explicitly permitted.
  None vetted yet.

## Keeping it reproducible

Every arm's raw artifacts — task packet, Phase 1/2 output, manifest,
findings, and whatever mapping file scored it — need to be kept under a
run directory keyed by arm, dataset, and timestamp. That way a reported
number can be recomputed from `bench/score.mjs` alone, without re-running
expensive, non-deterministic model calls. This is the plan; no run has
happened yet to actually store anything under it.

## Counting false positives on a known-clean target

A run on a target believed to have no defects in scope measures how often the
review reports a problem that is not there. It is paid (a full review), so ask
the owner before starting it.

1. Pin the target: a public repository at a fixed commit, and a scope of about
   three components (the packet template's limit). Record the commit in the packet.
2. Run a normal review with `ready.mjs --host ... --keep-target-copy`, so the
   reviewed code stays available.
3. Write a ground truth with no defects (`{"defects": []}`) and score the run:
   `node bench/score.mjs --findings <run>/phase3/findings.json --ground-truth <file>`.
   Every surfaced finding then counts as a false positive. The scorer counts every
   finding not dropped as speculative, also the `settled-refuted` ones; leave those
   out of the count, because the review itself withdrew them.
4. Check each surfaced finding by hand before calling it a false positive: "known
   clean" is a belief, and a finding that is confirmed in the code is a real defect,
   not noise. Record each finding as false positive, real defect or not settled,
   and report the three counts apart; an unsettled finding is never counted as
   either.

## Aggregating a run: `bench/aggregate.mjs`

`node bench/aggregate.mjs --run <out dir> [--split eval|dev|all] [--baseline union|union-verify|claude-alone|codex-alone] [--baseline-run <dir>] [--seed N] [--min-cases N] [--min-diff POINTS] [--confidence PERCENT] [--json]`
reads a run folder from `run-comparison.mjs` (single case, or `--case` repeated / `--cases <dir>`
writing `<out>/<case-id>/trial-<n>/<arm>/`). Per arm folder it uses `result.json` (it carries the case
id, `kind` and `split`), the case's `ground-truth.json` (from `bench/cases/`, or `--cases <dir>`),
an optional `mapping.json` and an optional `usage.cost_usd`; all are passed to `scoreRun`.

Per arm it reports recall (defect-weighted over the split's defects, completed runs), recall with
failed runs counted as misses, severity-weighted recall, false alarms per clean case (kept out of
recall), total cost and cost per found defect, and counts of completed, failed, rate-limited, timed out
and malformed runs. Token totals are in `summary.json` (`new_tokens`), not here. A run cut by a usage
limit (HTTP 429, "hit your limit") is `rate_limited`, not `failed`; an older run saved as `failed` is read
as `rate_limited` when its saved CLI output shows the limit. Rate-limited runs are left out of every
paired comparison, are not counted as misses, and their number is printed
(`rate-limited pairs excluded`).

If `skillarray` or the baseline arm has no runs, the report says which arm is missing, with verdict
"not shown"; it does not stop. `--baseline-run <dir>` reads the baseline arm from another run folder, for
a round that ran only `skillarray`.

The decision rule is a paired statistical rule, fixed before the run. It replaces an earlier fixed
"+15 points" bar, which could not detect the +7.5 point gain the plan expects:

- Unit of pairing is the case. Point estimate is defect-weighted: defects found by skillarray minus
  defects found by the baseline, summed over the paired cases (per case the mean over trials in which
  both arms completed), divided by the summed defects of those cases, in percentage points.
- Interval: percentile bootstrap over cases (resampled with replacement, the same defect-weighted
  difference recomputed on each resample), 10,000 resamples, seeded PRNG (mulberry32, default seed 1).
  Confidence 90% two-sided (`--confidence`), which equals a one-sided 95% test of "is skillarray better".
- Minimum meaningful difference: 5 points (`--min-diff`). A smaller gain is not worth the extra cost
  even when it is real.
- Better: whole interval above 0 and mean at least +5 points. Worse: whole interval below 0 and mean at
  most -5 points. Anything else is "not shown": the data neither show a difference worth acting on nor
  rule one out. There is no "no difference" verdict; with a few dozen cases the data cannot prove equality.
- Fewer than 5 paired cases (`--min-cases N`, default 5, recorded in the JSON) is "not shown" whatever
  the interval; the text output says "too few paired cases (n < 5)".
- Also printed: the interval half-width (the smallest difference this run could show), about how many
  cases would bring the half-width down to the minimum meaningful difference, a two-sided exact sign
  test over the cases (wins, losses, ties, p), and the number of trials where both arms found every
  defect (ceiling trials, which add no information). The sign test is a cross-check, not the decision.
- Size: a +7.5 point gain is shown only when it is consistent. 9 one-defect gains and no loss over 40
  three-defect cases read "better"; 6 gains and 3 losses over 40 cases read "not shown". Use the
  pilot's per-case spread to pick the case count before a paid run.
- A trial where either arm did not complete (or whose mapping failed validation) is listed under
  `excluded` and left out of the difference; a case with no such trial drops out entirely.
- Planned size: eval split of at least 30 planted defects over at least 10 defect cases plus at least
  4 clean cases. The dev split is for tuning and is never the reported result.

## What this isn't

This document is design, not a result. No arm has actually run yet, so
nothing here supports a claim about SkillArray's review quality relative
to a single model or an undebated union.
