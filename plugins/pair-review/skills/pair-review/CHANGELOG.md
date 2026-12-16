# Changelog

## 1.3.0 - Unreleased

- New `skillarray` plugin with the entry skills `/preflight` (moved from the cross-review plugin), `/snaptrail` and `/blueprint`; they find the installed cross-review or pair-review engine.
- New `/blueprint plan` and `/blueprint revise`: an approved design becomes a plan whose steps trace to its requirements, checked by `blueprint-trace.mjs` and `plan-check.mjs`, then handed to Preflight; it never approves or accepts a risk. Plan templates gain a Requirements table and a `Serves` column.
- `/blueprint` review fixes: `handoff` never writes into a Preflight run folder, a revision carries the earlier writer models forward, the trace rejects a second Requirements table, stray requirement ids and an empty table, `check-dispositions` compares against the earlier findings, staging refuses the coverage claim files, and `locate-engine.mjs` refuses a 1.2.4 engine, follows links, and takes `--route cross|pair`.
- New `/logtop` skill in the skillarray plugin: ranked error digest from log files with candidate commits, no model call and no log text in the output; it needs no other plugin.
- `/logtop` reads Python logging lines with no time (`INFO - msg`; a trace right under such an INFO line gets `after_non_error`, as under a timed one); its labels read "first seen late in the log" (not "new"), "no timestamp" or "log time range too short to classify", "no host data" instead of "0 hosts", and the burst warning names its bucket size.
- `/logtop` reads a `.zip` capture in place: its `.log`, `.log.<n>` and `.log.gz` entries become logs with an `archive` id; other entries are skipped and counted (`zip-entries-skipped`); encrypted, ZIP64, damaged, repeated and oversized entries are refused; entry names never reach the output.
- `ready.mjs` warns when a non-Code target names the words the blinding scan flags (a paraphrase of them is not exempt); the report adds one caveat for findings that hold a `[redacted: <what>, line N]` placeholder.
- `/cross-review lite`: blind passes and the auditor, no exchange (mode `none`, as in pair-review); the full run stays the default.
- Both skills start only when named (`/cross-review`, `$cross-review`): `disable-model-invocation: true` on Claude Code, `agents/openai.yaml` on Codex; not a spending boundary. Claude Code does not preload the skills into subagents or start them from a scheduled task (type `/cross-review ...`); the Codex setting is not yet tested live (remove `agents/openai.yaml` if `$cross-review` stops working).
- A CLI seat or auditor whose call may have run and been charged (unknown outcome) is no longer dispatched again by `--wait`; it stops with its receipts and `--redispatch` starts it with a duplicate-charge warning.
- A usage limit after a session or thread id is also an unknown outcome (practically every limit) and needs `--redispatch`; its `next:` line names `--limit-passed <seat> --redispatch`; status, the manifest and the report list it. A limit before any receipt still restarts after the reset.
- An empty, unreadable or malformed dispatch lock, seat `result.json` (`--start`) or auditor `result.json` stops with a `next:` line; `--start` takes the dispatch lock; status and the manifest show unknown outcomes of the auditor and of replaced seats, also for an incomplete run; an auditor audit with zero findings counts as completion evidence.
- A first word `code`, `architecture` or `document` (or two joined with `+`) after `/cross-review` or `/pair-review` sets the packet's Profile line.
- `review-config seats --preset quick|standard|deep` sets seat effort and deep verify for one run; anything you set yourself is kept.
- Optional `phase1 --start --forecast` prints a token forecast from earlier runs of the same repository and models; new `--max-tokens` (turns the forecast on, as does `--runs-root`) refuses to start above it.
- Phase 2 writes `phase2/flip-log.json` (each CONCEDE and whether it cites new evidence); the manifest copies `exchange.flips` and the report notes a concession without new evidence.
- `review-run report --sarif <file>` writes the audited findings as SARIF 2.1.0 for CI.
- The setup check is now `ready.mjs` (messages say `ready:`); `preflight.mjs` is now the Preflight front door, so old `preflight.mjs` calls print where the check moved.
- New `/preflight <word> -- <plan>` (also `/cross-review preflight`, `/pair-review preflight`): plan review with a secret screen, plan record, four-model check and `recheck`; see `references/preflight.md`.
- `preflight.mjs qualify` runs the six seat-isolation tests (`--dry-run` for fake seats, `--yes-paid` for real ones); Preflight accepts a seat qualification only with matching transcript hashes, the run's own CLI version (now recorded as `cliVersion` in seat `result.json`) and a passed positive check; an expired record is "isolation not shown".
- change-plan template: recovery strategy per step, data written after cutover, RPO and RTO, partial failure, retry safety, timeouts, rollback failure, latest safe abort time, observation period.
- `--exec` warning in SKILL.md and SECURITY.md: it runs the target's own code with no OS sandbox.
- A profile counts as Code only when a profile name is "code" (names split on `+`, `,`, `/`, `&`, "and"); "Infrastructure-as-code" no longer switches on the code-only steps.
- New `snaptrail.mjs`: `capture` writes the run record; `report` adds the commit message, PR text, work-item comment and before/after table.
- `snaptrail.mjs history --dir <folder>`: one line per recorded change, newest first (`--oldest-first` gives a timeline).
- `snaptrail.mjs compare --a <record> --b <record>`: what moved between two records (status, fixed findings, files, tests).
- `snaptrail.mjs changes --dir <folder>`: which files appear in the most records, with lines added and deleted.
- `snaptrail.mjs export --dir <folder> --format csv|json|md --out <file>`: one flat table of all records, secrets masked, never overwrites (copies when the drive has no hard links).
- SnapTrail views: `changes` shows unknown line counts as `?`; `compare` warns on missing or repeated finding ids and marks a changed title as a different finding; the folder walk reads 3 levels below `--dir` and warns about deeper ones; one warning at the 5000-record cap; read errors show the error code, not the path.
- New change-plan template (`references/change-plan-template.md`) for infrastructure change reviews.
- `run.json` records `recipients` (the vendors that may see the target); `switch-seat` or an edited `run.json` that adds a vendor stops before any dispatch and names the way to re-authorize.
- Model names are compared by identity (`opus` equals `claude-opus-5-5`): the same model twice is refused at setup, and `ready.mjs --host` and `switch-seat` refuse a model that resolves to no catalog model or family alias.
- `review-config` refuses a saved cross-review config with mode `none` on read (lite stays per run); `cross-array` is accepted as a name for cross-review in config and `run.json`; old `run.json` files are never rewritten.
- `/cross-review` accepts two distinct models of one vendor (two Claude, or two OpenAI through Codex), adversarial by default; the report says "same vendor, two distinct models".
- Pair-Review is deprecated (still works): the notice is in the report footer, the report JSON `deprecation` field and `review-config setup/show` output, never on stderr.
- On a Codex host, `ready.mjs --host` stops when the skill is installed as a plugin and as a manual `~/.agents/skills` or `~/.codex/skills` copy, until `--use-copy <skill folder>` names the one that runs; `review-config setup/show` list the copies.
- Claude CLI seats of a review whose packet Profile has no Code run without Bash (`--no-shell`, `--disallowedTools Bash`); Code reviews keep it.
- Claude CLI seats no longer pass `--setting-sources project` (it contradicts `--restricted`, which already ignores project hooks and settings); the ready check no longer requires that flag and now requires `--disallowedTools`.
- Codex seats run with `-c web_search=disabled` unless web verification is on.
- Preflight recheck: auditor stage 2 is told what `earlier-findings.md` is (context, not evidence), and findings read from an unpublished `audit-result.json` carry a "Not verified" line there.
- `phase1 --start` writes `auth.json` in the run folder (request digest, recipients, call and token limit, expiry; new `--max-calls`); every launcher (seats, auditor, verifier, `switch-seat`) refuses to start without it, after it expired, or when the packet, seats or snapshot changed.
- Every launch is written to `attempts.jsonl` before it starts (run, phase, role, generation); the same launch again attaches instead of starting a second CLI, a different payload under the same key is refused.
- Hand-started verifiers (`claude-dispatch` and `codex-dispatch` with `--run-dir`) and `switch-seat` use the same gate; a seat or verifier with an unknown outcome needs `--redispatch` there too.
- A running record with only `workerPid` (no dispatch step recorded), or with cost or usage, is an unknown outcome; cost or usage is checked before any login-error text.
- A result that arrives after a redispatch is kept as `result.late-<n>.json`, listed as `late_results` in the manifest and report, and earns no second credit.
- `run.json` records the creating package (skill and engine path digest); another install refuses to dispatch the run without `--adopt`; older run folders without the field stay owned by the canonical skill and are never rewritten.
- Setup commands take the skill from `run.json` or `--skill cross-review|pair-review`; a folder not named cross-review or pair-review (such as `engine`) without the flag is refused and the flag is named.
- `audit` writes `phase3/coverage.json`: each seat's `file:line` citations become byte spans of the snapshot (files and spans only, no parser), and a quote of up to 200 characters that does not match the bytes there is rejected and listed.
- The coverage verdict is `COMPLETE` only when every role x file cell is cited; a role with no accepted span is `PLANNER_FAILURE`, an empty file set fails the vacuity floor (`UNKNOWN`); the manifest has `coverage` and the report a `Coverage ledger:` line and a caveat when it is not `COMPLETE`.
- `auth.json` also records the seat roles and a `blindAuditSeed`, written once; the request digest is unchanged.
- A run where both seats report no findings draws a seeded blind-audit sample (uniform over files plus a risk stratum of uncited bytes) into `phase3/blind-audit.json` and a brief; `audit --finish` records the auditor's `blind-audit-answer.json`; manifest `blind_audit`, report line and caveat while pending or flagged. No model is called.

## 1.2.4 - 2026-12-11

- New `review-run switch-seat` moves a seat to another model when its provider hits a limit; new `--limit-passed` tells a waiting run the limit is over.
- The default time limit is now 3600 s, and seats use their default effort unless you set one.
- Security: Windows no longer starts `claude`, `codex` or `git` from the reviewed repository.

## 1.2.3 - 2026-11-25

- New `review-run rules-write` and `rules-suggest` keep repeat-bug rules in `REVIEW.md`; new `outcome` records what the author did with each finding.
- On Claude Code a code review runs `/code-review` first, and the short report lists findings only, one line each.

## 1.2.2 - 2026-11-09

- New "Unasked change" lens for code reviews; a HIGH or CRITICAL claim names the strongest existing guard.
- The README explains how to turn on auto-update.

## 1.2.1 - 2026-11-03

- The report says how far each result was checked, and `review-run status` shows how long a seat has been quiet.
- New worked example of a task packet, and fixes for four 1.2.0 known issues.

## 1.2.0 - 2026-10-28

- `review-run` runs every step; the old step scripts and OpenCode are gone.
- Every audit re-checks every claim, and seat files use one strict format.
- New `--accept-drift` and `preflight --keep-target-copy`; `--wait` is safe to rerun and Ctrl-C stops everything.

## 1.1.0 - 2026-10-05

- Each skill is its own plugin in the `skillarray` marketplace, and pair-review can pair two OpenAI models.
- Seats can run headless through the Claude CLI, and a short chat report shows cost per seat.

## 1.0.0 - 2026-10-01

- First release: two reviewers check the target alone and trade findings blind.
- A fresh auditor settles each finding; each run leaves a scorecard and a manifest.
