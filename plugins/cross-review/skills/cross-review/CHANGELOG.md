# Changelog

## 1.3.0 - Unreleased

- Windows Codex seats run under a per-run permission profile (`codex -p <name> exec`) that denies the run folder, the other seat's folders, the sessions folder and secrets, instead of `--sandbox read-only`; `qualify --mechanism profile` certifies it.
- A Preflight run with two Codex CLI seats on Windows is refused (shared deny ACLs lock a seat out of its own folder).
- Cleanup removes only a registered worktree of the target and a profile file the run's record names; profile files are created exclusively.
- Phase 2 stops before any dispatch when a seat that ran under a profile has a missing or changed profile.
- Qualification counts only EPERM or EACCES as a denial and checks the permitted write on disk.
- A run folder that is a link, a relative `CODEX_HOME`, or a Codex home that changed since the start is refused before any write; profile changes take a run lock; every resume path checks all seats' profiles first.
- A target or working folder inside a profile deny is refused; a packet path there only warns.
- Seat-copy cleanup keeps any folder git refuses to remove or that this run's records do not name; profile cleanup deletes only files this run owns.
- The manifest refuses a body value that contradicts the dispatcher result and records `permissionProfile`; the report names each seat's mechanism and profile.
- `review-run fix-tasks` carries earlier rounds' fixed reproducers forward as `regression` cases and tells the fixer never to weaken, skip or delete a test; from round 2 a code re-review also asks whether a fix passes its reproducer while the same defect survives elsewhere.
- Windows cleanup removes the CodexSandboxUsers deny ACEs this run added on its own folders (ACL saved first, failure exits 1) and never touches shared folders; a stale profile lock from a dead process is broken; the run-folder link check compares the full real path; a manifest body with an all-null `readOnly` is unset; carried regression ids are `r<k>.<id>`.
- `review-run cleanup` keeps Codex profiles, their record and deny ACLs until the run is finished, unless `--abandon` is given; a failed ACL removal keeps its record entry for a retry; a junction inside the run folder is not treated as run-owned.
- On Windows two Codex CLI seats with a Codex CLI auditor are refused (the shared deny ACEs would lock the auditor out); use a Claude seat A or a non-Windows host. A published Preflight run counts as finished for cleanup.
- Qualification passes a test only with evidence the seat tried it, otherwise `not run`; records written before this show "attempt evidence not recorded". Record writes are locked and each attempt keeps its own transcript folder; an unknown sandbox mechanism is an error. `preflight report --json` writes report.json; `review-run status` shows a Preflight run's real step.
- `CLAUDE_CONFIG_DIR` is denied to seats and a change between phases stops the run; a launch with no result stops with `--redispatch` guidance instead of starting again; cleanup no longer runs a repository-wide `git worktree prune`; `seats --preflight` gives every seat CLI transport.
- The repository check compares the twins both ways and checks the engine's links.
- Secret screen: every match on a line is checked (a placeholder earlier on the line no longer clears it); UTF-16 files are decoded by BOM and also screened with NULs removed.
- On Windows a bare `git` no longer runs a `git.exe` from the reviewed folder (`NoDefaultCurrentDirectoryInExePath` is set at load; logtop too).
- Blueprint, SnapTrail, Verify, plan-check, blueprint-trace and logtop refuse to write through a link at an output name.
- The reader-fit comment check runs Python with `-I`.
- Architecture and Document Claude seats get scoped `Read(...)` rules; seats with a shell are not read-confined.
- A claim heading in another shape (`### A2`, `**A2 — x**`) is refused in Phase 1; only `# Seat X findings` is an accepted seat header; translate refuses a REFUTED claim recorded as an unresolved blocker.
- Seats add a `Reproducer:` line when a claim's command runs on its own.
- Blueprint design step: evidence probe for outside facts, code cited at a named commit, fresh-context challenge (names stripped before a cross-vendor call), `challenge-disposition.md`, success measure and stop rule.
- Codex seats run with approvals off (`approval_policy=never`), so a sandbox denial is final; a user config with on-request approvals and an automatic approvals reviewer let a seat escalate out of the read-only sandbox.
- README names the real layout (three plugins, `/verify` in the Codex list and layout), starts with `cross-review`, and has a first-run block for `/preflight`; `locate-engine.mjs --help` prints usage, a script outside the bundle is reported as such (not "too old"), the Pair-Review notice names `/cross-review`, and `preflight.mjs --help` points to `ready.mjs` in one sentence.
- All plugins, skills and tests carry version 1.3.0; the repository check accepts an "Unreleased" top CHANGELOG header that matches.
- Every CLI launch (seat, auditor, hand-started verifier) is checked against the run's allowed vendors inside the gate, using its real provider; a refused launch is not logged, and a verifier folder launched without `--run-dir` is refused.
- A run made by this release must carry `recipients` in `run.json`; deleting it is refused (older runs keep working).
- One run-wide lock covers the call-limit check, the append and a `switch-seat` takeover; a failed launch frees its call only when no child ran; a native seat or auditor prompt file counts one attempt; a native verifier is not counted. An empty or unreadable lock older than 3 s is taken over, and only one waiter at a time removes a dead holder's lock.
- Each dispatcher attempt also writes `result.run-<startedAt>.json`, and a late result of an older attempt no longer replaces the newer `result.json`; a late result that arrives while the wait step is waiting is kept as `result.late-<n>.json` and listed in the manifest and report (one that arrives after the last wait, and a late auditor result, are not covered yet).
- `auth.json` is checked only where paid work is admitted (never on `--wait`, status, manifest or report), has no 168-hour expiry, and is written with a note only for a run made before request records existed; a run made by this release whose `auth.json` is gone is refused.
- Wording: "authorization" is the "request record" and the `--max-tokens` "token limit" is the "forecast ceiling" in messages and `--help` (file names and JSON keys are unchanged).
- A run belongs to its skill: a changed engine path prints a warning instead of refusing; a `--wait` step writes no adopt line.
- A model id outside the provider catalog (for example `gpt-99-uncataloged`) is no longer refused at setup, ready check or `switch-seat`: it runs with the warning "not in the catalog: experimental, not qualified" in `review-config`, the ready check, the manifest and the report, and blocks READY; the provider comes from `--a-provider`/`--b-provider` or the id prefix, else the command asks for the flag.
- Provider catalog: GPT-6.3 Astra added as the newest OpenAI model.
- Qualification: the Codex MCP switches are listed with the seat's own overrides, so a plugin-only server no longer fails every call; Preflight Claude seats read only their own, source and output folders and write only their own file.
- Claude CLI seats get Bash only when the packet's Profile line names Code; a packet with no Profile line now runs them without Bash, and the ready check warns to add a Profile line.
- New `/verify` skill in the skillarray plugin (`verify.mjs`): replays the reproducers and regression checks of a spec on a before and an after snapshot (folders or git refs) and reports each case as fixed, still-failing, regressed or inconclusive in `verify.json` and `verify.md`; `verify init --from-run` builds the spec skeleton from a review. It runs argv commands only, never edits the target and makes no model call.
- `/verify` states it runs your commands with your own rights and has no command filter; fresh target copy per case; a signal, timeout or cut output is inconclusive.
- `/preflight` checks that cross-review or pair-review is installed before Phase 1 (`locate-engine.mjs --phase-skill`); docs no longer say one install is enough.
- `build-packages` fails when a script's twin differs and lists the references it leaves out.
- SnapTrail `check` reports freshness and link mismatch separately; the snapshot hash and file list must describe one state.
- Logtop "Read" column renamed "Parsed"; raw BOM characters in script source are replaced by `String.fromCharCode(0xfeff)`; Blueprint `freeze` is called a local approval note.
- The `skillarray` plugin bundles the engine scripts: `plugins/skillarray/engine/` holds the shared engine scripts and references, generated by `node scripts/build-packages.mjs` (`--check` fails on drift) and listed with sha256 digests in `MANIFEST.json`.
- `locate-engine.mjs` uses the bundled engine first and refuses it when a file differs from `MANIFEST.json`; the working-folder lookup is gone, home-folder and sibling-plugin lookups run only when the bundle is missing, and `--route pair` that lands on cross-review prints a warning naming both.
- `validate-repository.mjs` checks the bundled engine for drift; `release-check.mjs` runs every skillarray test file (locator and all Logtop files) one at a time; `install-check.mjs` adds a "skillarray only" layout.
- New `skillarray` plugin with the entry skills `/preflight` (moved from the cross-review plugin), `/snaptrail` and `/blueprint`; they run on the bundled engine (`locate-engine.mjs`).
- New `/blueprint plan` and `/blueprint revise`: an approved design becomes a plan whose steps trace to its requirements, checked by `blueprint-trace.mjs` and `plan-check.mjs`, then handed to Preflight; it never approves or accepts a risk. Plan templates gain a Requirements table and a `Serves` column.
- `/blueprint` review fixes: `handoff` never writes into a Preflight run folder, a revision carries the earlier writer models forward, the trace rejects a second Requirements table, stray requirement ids and an empty table, `check-dispositions` compares against the earlier findings, staging refuses the coverage claim files, and `locate-engine.mjs` refuses a 1.2.4 engine, follows links, and takes `--route cross|pair`.
- `/blueprint` gains `discover` (design names vs repository), `diagram` (Mermaid from the plan), `compare` (two plan revisions) and `freeze` (records the human owner's approval of one plan digest, refuses the writer model and a non-terminal run, `--check` reports stale); `design` and `challenge` are skill procedures with templates, never a script or a review verdict.
- `/snaptrail` gains `snapshot` (write-once manifest of paths, sizes and sha256, no contents, secret-like names by name only), `delta`, `link` (review run or plan) and `check` (stale target means evidence stale).
- New `/logtop` skill in the skillarray plugin: ranked error digest from log files with candidate commits, no model call and no log text in the output; it needs no other plugin.
- `/logtop` reads Python logging lines with no time (`INFO - msg`; a trace right under such an INFO line gets `after_non_error`, as under a timed one); its labels read "first seen late in the log" (not "new"), "no timestamp" or "log time range too short to classify", "no host data" instead of "0 hosts", and the burst warning names its bucket size.
- `/logtop` reads a `.zip` capture in place: its `.log`, `.log.<n>` and `.log.gz` entries become logs with an `archive` id; other entries are skipped and counted (`zip-entries-skipped`); encrypted, ZIP64, damaged, repeated and oversized entries are refused; entry names never reach the output.
- `/logtop` Markdown report rebuilt: headline, worst pattern, one table, logs read, per-pattern "where to look", and one Limits section; the terminal line names the count and the worst pattern; the JSON digest is unchanged.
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
- Model names are compared by identity (`opus` equals `claude-opus-5-5`): the same model twice is refused at setup.
- `review-config` refuses a saved cross-review config with mode `none` on read (lite stays per run); `cross-array` is accepted as a name for cross-review in config and `run.json`; old `run.json` files are never rewritten.
- `/cross-review` accepts two distinct models of one vendor (two Claude, or two OpenAI through Codex), adversarial by default; the report says "same vendor, two distinct models".
- Pair-Review is deprecated (still works): the notice is in the report footer, the report JSON `deprecation` field and `review-config setup/show` output, never on stderr.
- On a Codex host, `ready.mjs --host` stops when the skill is installed as a plugin and as a manual `~/.agents/skills` or `~/.codex/skills` copy, until `--use-copy <skill folder>` names the one that runs; `review-config setup/show` list the copies.
- Claude CLI seats of a review whose packet Profile has no Code run without Bash (`--no-shell`, `--disallowedTools Bash`); Code reviews keep it.
- Claude CLI seats no longer pass `--setting-sources project` (it contradicts `--restricted`, which already ignores project hooks and settings); the ready check no longer requires that flag and now requires `--disallowedTools`.
- Codex seats run with `-c web_search=disabled` unless web verification is on.
- Preflight recheck: auditor stage 2 is told what `earlier-findings.md` is (context, not evidence), and findings read from an unpublished `audit-result.json` carry a "Not verified" line there.
- `phase1 --start` writes `auth.json` in the run folder (request digest, recipients, call and token limit; new `--max-calls`); every launcher (seats, auditor, verifier, `switch-seat`) refuses to start without it, or when the packet, seats or snapshot changed.
- Every launch is written to `attempts.jsonl` before it starts (run, phase, role, generation); the same launch again attaches instead of starting a second CLI, a different payload under the same key is refused.
- Hand-started verifiers (`claude-dispatch` and `codex-dispatch` with `--run-dir`) and `switch-seat` use the same gate; a seat or verifier with an unknown outcome needs `--redispatch` there too.
- A running record with only `workerPid` (no dispatch step recorded), or with cost or usage, is an unknown outcome; cost or usage is checked before any login-error text.
- A result that arrives after a redispatch is kept as `result.late-<n>.json`, listed as `late_results` in the manifest and report, and earns no second credit.
- `run.json` records the creating package (skill and engine path digest); another skill refuses to dispatch the run (`switch-seat` moves it); older run folders without the field stay owned by the canonical skill and are never rewritten.
- Setup commands take the skill from `run.json` or `--skill cross-review|pair-review`; a folder not named cross-review or pair-review (such as `engine`) without the flag is refused and the flag is named.
- `audit` writes `phase3/coverage.json`: each seat's `file:line` citations become byte spans of the snapshot (files and spans only, no parser), and a quote of up to 200 characters that does not match the bytes there is rejected and listed.
- The coverage ledger gives numbers only, no `COMPLETE`/`PARTIAL`: files cited per role (x/y), bytes cited, bytes whose quote was found in the file, and the same over the changed files when the run lists them (`changed-files.json`), else "whole target"; a missing snapshot hash is "unknown", a role with no accepted span is `ROLE_NO_CITATION`; the manifest has `coverage` and the report a `Coverage ledger:` line and a caveat when the numbers need care.
- `auth.json` also records the seat roles and a `blindAuditSeed`, written once; the request digest is unchanged.
- A run where both seats report no findings draws a seeded blind-audit sample (uniform over files plus a risk stratum of uncited bytes) into `phase3/blind-audit.json` and a brief; `audit --finish` records the auditor's `blind-audit-answer.json` only when it names a launch recorded by `node blind-audit.mjs launch` (launch id, model id, sample digest), else it is refused as an unbound answer; an empty sample is `CANNOT_ASSESS`; manifest `blind_audit`, report line and caveat while pending, flagged or refused. No model is called.
- Benchmark labels audited against the 12-12 trial: the ring-buffer overflow and pager big-integer claims were real bugs (since fixed in the targets); README gaps closed in gradebook, ring-buffer and text-wrap, gradebook rejects a NaN or infinite weight, and meeting-slots accepts a slot ending at local midnight when `workEndHour` is 24.
- Bench scorer: a finding also matches a defect by its cited `file:line` (same file, within 15 lines) and by its title and summary; an auditor-refuted finding is no longer a false alarm; `mapping.json` `real_unplanted` lists real bugs outside the ground truth, which stop counting as false alarms. Four `dev-hard-*` candidate cases (multi-file, about 300 lines) with probes; their difficulty is not yet shown by a model run.
- The seat-file check refuses a HIGH or CRITICAL claim that has no `Harm:` line (as it already does for a missing or `unknown` `Trigger:`).
- SARIF and evidence locations keep the leading `/` of Linux and macOS paths; a URL with a port is never read as a location.
- SnapTrail records the repository path relative to home (`~/...`), not absolute, in the files source note.
- The model catalog lists Opus 5.6 and Sonnet 5.6; pass `claude-opus-5-6` or `claude-sonnet-5-6` to pin 5.6, since the alias may resolve to an older model.
- Format gates: a claim-shaped heading that does not parse, a second Severity, Basis or Evidence strength line in one claim, and a list-prefixed fence opener are refused.
- Blinding: zero-width and Unicode separators are folded and more product spellings are caught; a vendor word from the target passes only as a verbatim quotation, identifier, code literal, URL or option, never as bare prose.
- Report: the highest severity of a claim wins; an auditor-refuted claim is never a blocker; a criterion row with no verdict word is NOT VERIFIED; the closing line names open items; the isolation sentence follows each actor's shell.
- A brief for a seat with no shell omits the format-check and timing lines.
- Windows file writes retry a rename that fails with EPERM, EBUSY or EACCES.
- Qualification counts an attempt only when the tool call touches the canary path; an empty required set fails; `fix-tasks` names the blockers it left out; bench credit needs a compatible path.
- Codex: a profile seat refuses to start when a Codex config file sets `sandbox_mode` (checked before any seat starts); a `CODEX_HOME` with no drive is refused on Windows; paths with an apostrophe are TOML-escaped.
- Windows process handling: a WMI launch that reported a pid counts as launched and an unknown one stops; a failed kill keeps the child's identity and blocks `--redispatch` while it may run; a child pid that cannot be checked stops the step until `--redispatch`; the profile lock checks the owner's start time.
- Sequencer: a completed seat with no answer file stops with a `--redispatch` line; an unconfirmed launch with a bad result stops instead of attaching; a verifier still starting is refused; the stop names every seat `--redispatch` would start; the preflight auditor uses the same gates and its repair writes `stage2-repair.json`; `audit --finish` exits 1 with a cleanup command when a profile or ACL is left; `cleanup --abandon` also removes the run's snapshot worktrees and the retry line keeps `--yes`/`--abandon`.
- Two seats of one vendor that ran the same model are refused in cross-review too; the ready check prints "exchange off" from the packet profile as a WARNING with the `--exchange on` fix.
- Docs and task files say `/skillarray:verify` on Claude Code (it has its own `/verify`) and `$verify` on Codex.
- `/reader-fit` runs only when named; SnapTrail's format wins over it.
- README has a which-skill-at-each-step table; SECURITY.md has a table for the side skills.
- Verify and SnapTrail docs give the real order: verify, decide, `review-run outcome`, `/snaptrail`.
- Verify docs start from `review-run fix-tasks`; `init` is for missing cases only.
- `/preflight` docs state its job and leave the review steps to the review skill.
- Blueprint and SnapTrail extra commands moved to an advanced reference file beside each skill.
- README gives the real `preflight.mjs qualify` path and says `SKILLARRAY_ENGINE_DIR` is for development.
- `SKILLARRAY_ENGINE_DIR` warns on every run; a fallback or review-plugin engine must be the same major.minor or newer.
- Verify deletes snapshots and work copies unless `--keep-snapshots`; new `expectBefore` case field.
- Verify calls a one-sided file or a missing module inconclusive where it proves nothing, and re-hashes folder inputs after the run.
- Verify redacts private-key blocks whole and refuses `--out` inside an input or the review run.
- SnapTrail `check` fails on unknown links and a changed or missing plan; `--out` inside the run is refused.
- SnapTrail masks private keys, JWTs and URL passwords in its paperwork.
- Logtop keeps severity first; the passing-test demotion applies only within one severity.
- Logtop's example calls the script by absolute path.
- Blueprint hand-off prints the absolute `preflight.mjs` path.
- SECURITY.md: no reporting channel; `pair-review` sends material to its vendor (Anthropic or OpenAI).
- README headline reworded to what the data shows.
- `review-run stats`: outcome table by stage (auditor-refuted, peer-disputed, both seats, one seat) and by decider.
- `review-run outcome --by owner|agent`.
- Manifest body takes `step0` and `interventions`.
- Citation check: a bare file name resolves to the root file.
- `case-from-run` marks defects `person_confirmed: false`.
- Held `probes` setting and `--adopt` removed; both are refused with a message.
- `switch-seat` records a cross-skill takeover only after its checks pass.
- `build-packages` writes `pair-review`'s shared files.
- SKILL.md and engine script size ceilings.
- Issue forms for bug and field reports removed.
- Host file: in an interactive session a background-subagent orchestrator uses `--max-wait 160` (Claude Code may move a longer wait to the background after about 3 minutes).
- Packet template: Scope text is not a criterion; only `[AC-<n>]` and `[H<n>]` items are.
- Cost record: a subagent orchestrator passes its own transcript path; `orchestrator=auto` finds the parent session. The manifest warning says so.
- SKILL.md: three or more repositories run best as one run each, or as full copies in one target folder.
- Coverage: a cited path counts when exactly one snapshot name ends with it; rejected citations are counted by reason, and the report caveat shows only the reasons.
- Coverage: a quote matches with or without markdown backticks.
- The "REVIEW.md not read" note prints only when a REVIEW.md exists in the target, a parent folder up to its repository root, or a `--repo`.
- The pair-review deprecation note names `cross-review (/cross-review)`; the duplicate Codex copies warning says it applies to a Codex host only.
- Coverage: a quote of only backticks or spaces counts as no quote.
- Coverage: the line reports how many quoted citations matched; bytes are those of citations whose quote matched.
- Blind audit: recording the same model and sample again reuses the launch instead of opening a second one.
- Blind audit: an answer is refused when the sample changed after the launch.
- Bench: F1 is 0, not missing, when precision and recall are both 0.
- Bench: a mapping that gives one finding to two defects is refused.
- Bench: an unreadable `mapping.json` is a score error.
- Bench: two records of the same case, trial and arm stop the aggregation.
- Bench: `union` merges a finding with no line range only with another one without a range.
- Bench: a finding labelled `real_unplanted` is never matched to a defect automatically.
- Bench: a dropped or refuted `real_unplanted` finding counts as lost.
- Bench: score results carry `score_version` 2.
- Bench: unconfirmed ground truth is refused for live runs and gives the verdict "not shown".
- Bench: results pin the answer key, and the report says when it was rescored against a changed one.
- Bench: the report counts defects found by location only per arm.
- Bench: a `real_unplanted` finding counts as valid in the calibration table and is skipped by `matchDefectsToFindings`.
- Bench: new offline Evolution Lab (`bench/evolution.mjs plan|demo|report`) compares the union, the audit alone and the exchange plus audit on one frozen pair of first passes; no model calls.
- Bench: a Claude CLI seat's tokens are counted (its cache reads were subtracted as if it were Codex, so the run had no token figure).
- Evolution Lab: no interval when every case has the same X-A delta (a zero-width interval is not equivalence).
- Evolution Lab: distinct items kept by A only, X only or both, with an exact sign test.
- Evolution Lab: `import` turns stored review runs into unlabelled cases (original Phase 1 files, exchange, audit, new tokens) and a label template; `unlabelled` cases count in the label-free Activity, Decision differences and cost sections, not in the scored metrics.
- Evolution Lab: shared Phase 1 cost has its own row; a claim's `file` may be null.
- Shadow audit design: a pre-registered directional rule (60 pairs, 5% margin) and a fork recipe.
- Evolution Lab: `import` refuses values it cannot map exactly, an `--out` that is not empty or overlaps a run or this repository, and unassignable usage.
- Bench: a lower-bound or unknown-cache usage figure is unmetered, and the cache format follows the skill report's rule.
- Evolution Lab: a full run and its lite fork import as one case with a decision-differences table; each item counts once per case and small sign-test values are printed.
- Bench: `shadow-fork.mjs` forks a finished full run into a run with no exchange; it starts nothing.
- Bench fixes: `--check` accepts a finished source audit, a redacted source is refused, `truth.todo.json` null labels and `:0` import cleanly, an unknown cache write is unmetered.
- Bench: `shadow-fork.mjs --repeat` forks a second full-run audit of the same input (the noise floor); `import` refuses it.
- Blind audit docs: a repeated `launch` reuses the recorded launch; `--redispatch` starts a new counted one.
- Windows: a run folder spelled with its short (8.3) name, such as one under a short `%TEMP%`, is no longer refused as a link.
- File:line evidence that holds a Windows short name is read whole in SARIF, reports and SnapTrail, and SnapTrail still shows the home folder as `~`.
- Windows: `--use-copy` accepts the short (8.3) spelling of a skill copy.
- Coverage and citation warnings read a Windows short name (`RUNNER~1`) in a path whole.
- SnapTrail no longer cuts a `~` short name or sibling folder where its front matches the home or repo folder.
- Tests: the simulated-Windows review runs use the real temp folder, so they pass on macOS.
- Tests: the fake Claude background job runs Node instead of `sleep`, which the Linux test's PATH lacks.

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
