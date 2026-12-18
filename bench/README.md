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

Known differences, so a result is read with them in mind: the skillarray arm gets a longer, protocol-written
brief than the solo arms. No arm has a token budget, so skillarray spends about 3 times the new tokens of one
solo reviewer; compare quality together with the token figure, not alone. Models are not pinned: each run
records the models it used (`usage.models` for Claude arms, the manifest for seats), and a model change between
runs is a change in the experiment. Tool parity between the two solo arms is close, not exact (Codex has its
read-only sandbox, Claude has a tool allowlist).

## Tokens

One definition for every arm: new tokens = input that was not read from a cache + cache write + output.
Claude figures come from `modelUsage` in the `claude -p` JSON, which includes native subagents (the seat and
the auditor); the top-level `usage` field does not and is only a fallback. The skillarray arm adds every
manifest reviewer that has its own usage (the Codex seat, both phases). A part that cannot be read is named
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
