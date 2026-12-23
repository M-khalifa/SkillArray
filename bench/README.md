# bench: comparing review arms

Design and decision rule: `docs/design/benchmark-harness.md`. Every command below that makes a model call
needs `SKILLARRAY_LIVE_SMOKE=1` and `--adapter live`; nothing in the tests does.

## What each arm gets

| arm | what runs | tools | brief | token budget |
|---|---|---|---|---|
| claude-alone | one `claude -p` call | Read, Grep, Glob, Bash; no Edit, Write or NotebookEdit; the run fails if the target folder changed | the shared case brief (`renderBrief`), byte-identical to codex-alone | none |
| codex-alone | one `codex-dispatch.mjs` call | read-only sandbox, can run commands | the same shared case brief | none |
| union | no call: claude-alone and codex-alone findings of the same trial, merged by file and line overlap | none | none | none, cost = claude-alone + codex-alone |
| union-verify | union plus one `claude -p` call that confirms or refutes each union finding; no exchange between reviewers | same as claude-alone | a verification brief listing the union findings | none, cost = union + the one call |
| skillarray | the full `/cross-review` protocol: two seats, exchange, auditor | each seat's own tools; the orchestrator has bypassPermissions | the skill's own protocol, not the shared brief | none |

The legacy `union` arm is a naive merge kept for comparability; the Evolution Lab's U path keeps every raw claim.

Known differences, so a result is read with them in mind: the skillarray arm gets a longer, protocol-written
brief than the solo arms. No arm has a token budget, so skillarray spends about 3 times the new tokens of one
solo reviewer; compare quality together with the token figure, not alone. Models are not pinned: each run
records the models it used (`usage.models` for Claude arms, the manifest for seats), and a model change between
runs is a change in the experiment. Tool parity between the two solo arms is close, not exact (Codex has its
read-only sandbox, Claude has a tool allowlist).

In the paid rounds so far no arm separated from another, and the corpus is too easy to show a difference. The 3 times
above counts tokens, both vendors included. Dollar cost is a different measure: it counts only the first vendor's
(Claude) process, and even so the full protocol costs at least about 4 times one Claude reviewer alone.

## Cases from review runs

`case-from-run.mjs` turns a run's own confirmed findings into ground truth, so a person must confirm every defect it
writes (it marks the file and each one `"person_confirmed": false`; set `true` with a `confirmed_by` name on all of
them, or `--adapter live` refuses the case and `aggregate.mjs` reports "not shown"). Build real-miss cases by hand: a defect confirmed later (by a later round, a commit or production), paired
with the earlier snapshot the review saw. Always report `union` and `union-verify` beside the full protocol.

## Tokens

One definition for every arm: new tokens = input that was not read from a cache + cache write + output.
Claude figures come from `modelUsage` in the `claude -p` JSON, which includes native subagents (the seat and
the auditor); the top-level `usage` field does not and is only a fallback. The skillarray arm adds every
manifest reviewer that has its own usage (a Codex seat or a Claude CLI seat, both phases; a Codex record counts
cache reads inside its input, a Claude record does not). A part that cannot be read is named
in `usage.unavailable_parts`, the record is `source: "partial"`, and the arm shows no `new_tokens` figure for
that run (`partial_runs` counts them). `estimated_cost_usd` covers the Claude process only. Old runs that
saved only the orchestrator's `usage` are not corrected; re-run them or read them as about 2.6 to 3.4 times too low.

## Usage limits

A run cut by a usage or rate limit (exit 1 with HTTP 429 or "hit your 5-hour limit") is saved as
`rate_limited`, not `failed`. `aggregate.mjs` counts it apart, leaves the pair out of the comparison, and prints
`rate-limited pairs excluded: N`. Older folders saved as `failed` are read as `rate_limited` when their saved
CLI output shows the limit. There is still no resume: re-run the missing cells after the window resets.

## Testing a branch, not the installed plugin

`node bench/run-comparison.mjs ... --plugin-dir plugins/cross-review` starts the skillarray arm with
`claude --plugin-dir <path>`. Each skillarray `result.json` then has a `plugin` record: the folder asked for
(name, version, file count, sha256 of its contents), the skill folder the run reports in `run.json`
(`used_skill_dir`), whether the two match, and the skill version from the run manifest. If the run used a
different skill folder than the one asked for, it is saved as `malformed` and not scored. Without
`--plugin-dir` the record says "installed plugin" and shows which folder it used. Unverified: whether a plugin
loaded with `--plugin-dir` takes precedence over an installed plugin of the same name; the check above is what
tells you after the first run, so look at one result before spending a full round.

## Reading a result

`node bench/aggregate.mjs --run <out> --baseline <arm>` prints better, worse or not shown with the interval, the
minimum meaningful difference (5 points), the interval half-width, and a sign test. "Not shown" means the data
neither show a gain worth acting on nor rule one out. For a round that ran only `skillarray`, give the stored
baseline with `--baseline-run <folder>`; if the arm is still missing, the report names it instead of failing.
When the baseline found 95% or more of the defects in the compared trials, or both arms found every defect in
every compared trial, the report adds a WARNING line (JSON: `headroom_warning`, `ceiling_warning`,
`baseline_recall`): the test set is too easy to show a gain.

## How the scorer matches findings

Order: your explicit `mapping.json` entries, then keyword hints (`matches`) over a finding's id, title, summary
and evidence, then location. A defect with `file` and `line` matches an unmatched finding that names a compatible
path (one path is the tail of the other, folder by folder, any case) within 15 lines, read from `location` and from
any `name.ext:N` or `name.ext:N-M` in the title, summary or evidence. The closest pairs are assigned first, and each
finding and defect is used once. `match_method` in the JSON says `explicit`, `hint`, `location` or `null` for each
defect. Location-only matches are listed for a hand check (`location_only_defects`, counted per arm by
`aggregate.mjs` as `location_only_found`, column "loc-only"); the same file name in another
folder is listed but never counted (`path_mismatch_candidates`).

Findings the auditor refuted (`settled-refuted`) are not surfaced, like `dropped-speculative` ones: they are not
false positives and do not count for precision or recall. The pool of non-surfaced findings now holds both; a
defect matched only there counts as lost (`false_dropped_speculative`, key name kept for compatibility).

If a human judges a surfaced finding to be a real bug that the ground truth lacks, list its id in
`mapping.json` as `"real_unplanted": ["F7"]`. It is then not a false positive and counts for precision, not
recall. The id must exist and must not also be an explicit mapping value. A labelled id is never matched to a
defect automatically, so a finding that covers both a planted bug and a real extra must be split or left unlabelled.
`aggregate.mjs` totals the surfaced ones per arm (`real_unplanted`, column "unplanted real"). A labelled finding
that was dropped or refuted counts as lost (`false_dropped_speculative`, `real_unplanted_dropped_ids`).

Each result stores `truth_digest` (defect id, severity, file, line, matches). When the answer key has changed since
the run, `aggregate.mjs` still rescores, lists the runs under `rescored` and says so on the verdict line; older
results without a digest are listed under `truth_unpinned`.

## Isolation

Each arm run reviews a fresh copy of the case target (no `.git`, symlinks skipped) made under the OS temp
folder, or under `--work-root <dir>`, and removed afterwards. The copy has no `bench/cases/` above it, so the
reviewer cannot read `ground-truth.json`. `--work-root` inside the repository is refused, and the live adapter
refuses any target inside the repository.

## Checking the scorer against hand labels

`node bench/scorer-agreement.mjs --results <out> --labels <labels.json> [--cases <dir>] [--json]` compares the
scorer's finding-to-defect matches with yours. It prints the cells compared, the agreement count and percent,
and each disagreement. Bad input exits 1 with a message. The label file lists each finding you judged; `defect`
is the ground-truth defect id it reports, or `null` if it reports none:

```json
{ "labels": [
  { "case": "eval-pager", "arm": "skillarray", "trial": 1, "finding": "F1", "defect": "D1" },
  { "case": "eval-pager", "arm": "skillarray", "trial": 1, "finding": "F2", "defect": null }
] }
```

## Evolution Lab v0 (`evolution.mjs`)

Takes ONE frozen pair of blind Phase 1 seat outputs and compares three paths over it. Offline and deterministic:
it makes no model call and runs no review; you give it decisions, it scores them.

| path | what counts as surfaced |
|---|---|
| U | every claim of both seats (also reported per seat) |
| A | claims the auditor kept, with no exchange (like cross-review "lite") |
| X | claims the auditor kept after one exchange round |

Primary delta: X-A (what the exchange adds when an auditor is there anyway). Also A-U (what the auditor does) and X-U.

```
node bench/evolution.mjs plan --suite pilot --seed 17 [--out <dir>]
node bench/evolution.mjs demo --seed 17 --out <dir>
node bench/evolution.mjs report --run <dir> [--out <dir>] [--json]
node bench/evolution.mjs import --run-dir <review run> [--run-dir ...] --out <new dir>
```

Every command takes `--help`. Exit codes: 0 ok, 1 invalid input, 2 usage error. `plan` prints the cells and an
upper-bound estimate of model calls for a live run (6 per cell: 2 seats, 1 auditor for A, 2 exchange, 1 auditor
for X; no retries counted) and never calls anything; `--out` writes `plan.json` and refuses to overwrite one.
`demo` writes a synthetic experiment from `evolution-fixtures/demo.json` and scores it. Its numbers are scripted:
they show that the plumbing works and say nothing about model quality. `report` writes `report.json` and
`report.md` (into the run folder unless `--out` is given); the same input gives the same bytes.

### Experiment folder

```
plan.json
cases/<case_id>/trial-<n>/phase1.json  arm-A.json  arm-X.json  truth.json
```

`plan.json`: `{ "experiment_id", "seed", "synthetic": false, "cases": [ { "case_id", "family", "split",
"kind": "defect"|"clean"|"unlabelled", "trials": 1 } ] }`. An `unlabelled` case is never scored and needs no
`truth.json`; it counts in the Activity and Decision differences sections and the cost sums. Trials are numbered 1 to `trials`. A case folder that is not in the
plan, or a case listed twice, is refused. Ids use letters, digits, `.`, `_` and `-`.

`phase1.json` (shared by both arms; keep every raw claim, do not merge duplicates):

```json
{ "target_digest": "sha256:...",
  "seats": { "A": [ { "id": "A:1", "file": "app.js", "line": 10, "title": "...", "severity": "HIGH" } ], "B": [] },
  "usage": { "input_tokens": null, "output_tokens": null, "cost_usd": null } }
```

`file` and `line` may be null. `usage` (optional) is the shared Phase 1 cost, shown on its own row.

`arm-A.json` and `arm-X.json` (arm A has no `exchange` field; X needs `none`, `agreed` or `disputed`, the other seat's answer to the claim):

```json
{ "status": "completed", "model": null, "target_digest": "sha256:...",
  "usage": { "input_tokens": null, "output_tokens": null, "cost_usd": null },
  "decisions": [ { "claim_id": "A:1", "exchange": "disputed", "audit": "keep" } ] }
```

`status` is `completed`, `failed`, `rate_limited` or `missing`; an absent arm file is `missing`. A cell is scored
only when both arms completed; the rest are listed with their reason. A completed arm must decide every claim
exactly once. `target_digest` is optional on an arm and must equal Phase 1's when present. Unknown usage is
`null`, never 0.

`truth.json` is for the scorer only. Never give it, or the cell folder that holds it, to a seat or auditor.

```json
{ "defects": [ { "id": "D1", "severity": "HIGH" } ],
  "claims":  [ { "claim_id": "A:1", "label": "D1" }, { "claim_id": "A:3", "label": "false:F" } ] }
```

A `label` is a planted defect id, `false:<id>`, `extra:<id>` (real but not planted) or `unresolved:<id>`. Claims with
the same label are the same item. A bare `false`, `extra` or `unresolved` counts as its own distinct item, so give
duplicates an id. A clean case has `"defects": []`. The `truth.json` of an `unlabelled` case may label only some claims
(such as those the arms decide differently; a `null` label counts as not labelled); the labels are shown with the differences and never scored.

### How it counts

- TP, FP, FN, extra and unresolved count distinct items, not claims: two claims of one false alarm are one FP.
  "claims" and "duplicates" report the raw reading burden.
- Recall = TP/planted (n/a on clean cases). Precision = TP/(TP+FP) (n/a when both are 0). F1 = 2TP/(2TP+FP+FN).
  Actionable precision = (TP+extra)/(TP+extra+FP). `unresolved` items are in none of these.
- Severe misses = CRITICAL or HIGH planted defects that no surfaced claim matched.
- Events per claim and arm: `kept-valid`, `rescued` (disputed by the other seat, then kept), `lost-by-audit`
  (valid, not disputed, rejected), `lost-after-dispute` (valid, disputed and rejected), `kept-false-alarm`,
  `removed-false-alarm`, `kept-unresolved`, `rejected-unresolved`. A dispute alone proves nothing, and an event does not prove why
  the auditor decided as it did. "Valid" includes `extra`.
- Mean deltas average trials inside a case, then cases. Recall, F1 and severe misses use defect cases; FP uses all.
- With at least 5 completed defect cases in at least 2 families, the X-A recall delta gets a seeded 90% bootstrap
  interval (10,000 resamples of whole families). Otherwise the report says there are too few cases. When every case
  has the same delta there is no interval: zero width shows that no case differed, not that the arms are equivalent.
  Its coverage with few families is not checked; read it as descriptive.
- Distinct items, A against X: in one paired cell, an item is kept by a path when any of its claims is kept; each item
  counts once per case, kept over trials when kept in more than half of the trials that hold it. The table counts valid
  (planted or extra), false and unresolved items kept by both, A only, X only or neither, with an exact two-sided sign
  test on the A-only and X-only counts. Items in one case are not independent.
- Decision differences need no labels: over every paired cell, the claims the arms keep or reject differently (with
  severity and both final states), the paired cells with at least one claim, those with no difference, and the HIGH or
  CRITICAL findings settled in X but unresolved in A.
- Activity needs no labels: claims kept and rejected per arm, and for X the exchange answer of every claim and of
  every rejected claim, over every cell with Phase 1 and a completed arm (scored or not).
- Cost sums cover the arm runs of every cell that has a `phase1.json`, with the metered count; the X-A increment uses
  every cell with both arms completed and metered, labelled or not. Put the exchange and X auditor usage together in
  `arm-X.json`. Shared Phase 1 has its own row, from `phase1.json` `usage`.

### Importing stored review runs

`import` reads each run folder (never writes there) into a new or empty experiment folder, which it refuses inside this
repository or overlapping a run folder: the files hold target paths and finding titles. It refuses a run whose mode,
status, final states, peer responses or findings hash it cannot map exactly. Per run it writes one `unlabelled` case; a
full run and its lite fork (same Phase 1 files and task packet, see `shadow-fork.mjs`) become one case with both arms:

1. `phase1.json`: one claim per `## A<n>` / `## B<n>` heading of `phase1/original/<seat>-findings.md` (the files as
   the seats wrote them; the exchange appends to `phase1/`), with severity, title and the first `file:line` of the
   block. `target_digest` is the sha256 of those two files. A seat file with neither a claim nor `## No findings` is
   refused.
2. `arm-X.json` (or `arm-A.json` for a run with mode `none`): each finding's `final_state` applied to all its
   `origins`: `settled-refuted` and `dropped-speculative` are `reject`, the rest `keep`. `exchange`: `conceded` is
   `agreed`, `disputed-...` is `disputed`, `unaddressed` or no entry is `none`. A run whose findings do not cover
   every Phase 1 claim exactly once is refused.
3. Usage, in new tokens (bench/tokens.mjs) split into input and output: Phase 1 is each seat's first call, arm X is
   each seat's exchange call plus the auditor, arm A the auditor alone. The stage of a call comes from the seat's result
   files; calls that cannot be assigned (or cumulative entries), a seat or auditor without its own figures (a native
   seat) and a lower-bound figure make the value unknown. `cost_usd` is unknown.
4. `truth.todo.json`: every claim with `label: null` and `person_confirmed: false`. The report never reads it. For a
   pair it leaves out the final states, so the labeller does not see which arm kept a claim, and marks each claim
`differs: true|false`; only the differing ones need a label.

To score a case, a person sets its `kind`, labels every claim and saves the file as `truth.json`. A run imported
without its fork has one arm only, so it gives no X-A comparison.

### Limits

No live scheduling or model calls, all splits in a plan are pooled, no blind-audit branch when both seats are
silent, and no severity weighting. It trusts the labels and decisions it is given. In a real run the auditor
cannot record `settled-agree` from its own check alone, so an arm without exchange shows more `unresolved` states
for the same keep/reject decision; keep/reject does not see that difference.
