# Seat A findings

## A1 — Review-owned git fsmonitor override does not reach filtered children (seats, preflight --exec), so a daemon can still outlive the run (acceptance risk for the fsmonitor criterion: MEDIUM; code risk LOW)
Severity: MEDIUM
Basis: STATIC_TRACE
Evidence strength: SUPPORTED
Trigger: user config has `core.fsmonitor=true` (the changelog's own trigger) and a seat or a `--exec` command runs `git status` or `git diff` in the target. Any default filtered run meets this, because seats are told to inspect the target with git.
Pre-existing: yes
Evidence:
```
path-utils.mjs: gitConfigNoFsmonitor() mutates process.env (GIT_CONFIG_COUNT/KEY/VALUE and a sentinel variable), called once at module load.
env-filter.mjs buildChildEnv('filtered'): keeps only the base OS list, providerAllowlist and envPassthrough. No GIT_* name is in any list.
claude-dispatch.mjs CLAUDE_ENV_ALLOWLIST (HOME, USERPROFILE, ..., proxies) and codex-dispatch.mjs CODEX_ENV_ALLOWLIST (CODEX_HOME, proxies): no GIT_CONFIG_*.
preflight.mjs:781 buildChildEnv({ envMode, envPassthrough, providerAllowlist: NETWORK_ENV_ALLOWLIST }): same.
HOME is passed, so the user's global core.fsmonitor=true still applies inside those children.
```
The fix covers only git calls made inside the orchestrator's own node processes. Seat CLIs and preflight `--exec` commands use filtered environments that drop the override, while HOME still exposes the user's global config. Git run by a seat in the target can therefore start a daemon that survives the run. The changelog says "the review's own git commands", which is accurate, but the criterion says no monitor daemon should outlive a run. SKILL.md still tells users to set the config themselves (see the next claim), so the gap is undocumented as a remaining limit.
Suggested fix: pass `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n` and `GIT_CONFIG_VALUE_n` through the dispatcher and `--exec` environments (merged with any existing count), or state in the docs that seat and exec git is not covered.
Same shape elsewhere: preflight.mjs:781 (runTier2), claude-dispatch.mjs:166 (buildChildEnv), codex-dispatch.mjs:53 (buildChildEnv), detach-utils.mjs:264. Both packages carry identical copies of each file. Searched all `*.mjs` for GIT_ and fsmonitor.

## A2 — SKILL.md in both packages still gives advice this diff makes obsolete (documentation contradiction, MEDIUM for docs, LOW for code)
Severity: LOW
Basis: SOURCE_CITATION
Evidence strength: DETERMINISTIC
Trigger: any reader of SKILL.md. It is the entry document of both skills.
Pre-existing: no
Evidence:
```
plugins/cross-review/skills/cross-review/SKILL.md:65 and plugins/pair-review/skills/pair-review/SKILL.md:65:
"On macOS give the run folder an ASCII path (a seat that quotes an accented folder name in another Unicode form stops the exchange), and set `core.fsmonitor=false` for the target if your git config turns the fsmonitor daemon on (each snapshot would start one that outlives the run)."
CHANGELOG (Unreleased): the review's own git commands no longer start fsmonitor daemons; NFC/NFD run folders are found and rewritten as the same folder.
```
Neither SKILL.md is in the diff. The advice is not wrong, only stale, and it hides that the NFC/NFD fix is unverified on a Mac. Update it to match the changelog, including the limit described in the previous claim.
Suggested fix: edit SKILL.md line 65 in both packages to describe the new behaviour and the "not yet verified on a Mac" status.
Same shape elsewhere: the old known-issues lines in the 1.2.0 changelog section are historical, so I left them. No other stale mentions in the references or README (searched `fsmonitor`, `ASCII`, `Unicode`, `NFD`).

## A3 — `claudeProjectsWritable` rethrows every error except EPERM/EACCES/EROFS, so the actionable guidance is skipped for other unwritable states (LOW)
Severity: LOW
Basis: STATIC_TRACE
Evidence strength: PLAUSIBLE
Trigger: `projects` exists as a file or its parent is a file (ENOTDIR, EEXIST), the disk is full (ENOSPC), or the sandbox reports another code such as EBUSY. This is rare.
Pre-existing: no
Evidence:
```
preflight.mjs claudeProjectsWritable: catch (err) { if (['EPERM','EACCES','EROFS'].includes(err.code)) return { ok:false, ... }; throw err; }
preflight.mjs:2125 probeEvidence = await runClaudeSessionProbe(...) has no local catch. The raw fs error surfaces instead of the "writable root" guidance and "no paid call was made".
```
Nothing paid has run at that point, so the cost is only a less helpful message. I read the code and did not execute it, because executing it would write to the home folder.
Suggested fix: return `{ ok: false, error: err.code }` for any fs error, or wrap the error with the directory name.
Same shape elsewhere: none found (searched for other callers of `projectsDir` and `claudeProjectsWritable`; both packages carry identical copies).

## Checks performed
Blocked: none
- AC-1: read `claudeProjectsWritable` and its call site. It runs before the first paid call, after the `--yes-paid` gate, and the refusal names the folder and the writable-root setting. The probe's child gets the same `CLAUDE_CONFIG_DIR` through the dispatcher allowlist, so the check and the session location agree. Not executed. PARTIAL: only the EPERM/EACCES/EROFS refusals are actionable (claim A3), and a live resume could not run here.
- AC-2: traced every `channelFor` caller. All now take the host: exchange.mjs:123 and :247, and review-run.mjs:542, 716, 877, 881, 951, 1372, 1471. `claude-dispatch` supports `--final-message-out` and its detach path, and Codex and native actors keep their channels. MET.
- AC-3: `build-manifest` now takes the model from a Codex rollout's `model_resolved`, and `build-report` adds an explicit caveat for native seats with no usage. The rollout model is runtime metadata, labelled "configured model" in the note. MET.
- AC-4: both the `GIT_CONFIG_COUNT` append and the git-version gate are correct, and existing entries are kept. Every script that uses git imports path-utils, so the override reaches all review-owned git calls. PARTIAL: filtered children lose it (claim A1).
- AC-5: `preflight` passes `NETWORK_ENV_ALLOWLIST` as the provider allowlist. Only proxy and certificate names were added, and Windows matching is case-insensitive. MET, not executed.
- AC-6: `newRun` sets `next` for both No-findings blocked paths, and `StepError.next` is rendered. `gitRepoFromProbe` shows the `fatal:` reason plus the `safe.directory` fix line. `pathSpellingsOf` adds NFC and NFD forms to every scrub and leak-guard caller. MET statically, with no macOS host and no execution.
- AC-7: all ten changed scripts compared byte-identical between the two packages with `cmp`. Docs and changelog parity looked consistent. I did not run the test suites. PARTIAL: stale SKILL.md (claim A2).
- H1: no remaining `channelFor` call omits the host, and the dispatcher flag is forwarded for the seat and auditor paths. REFUTED.
- H2: the check writes a probe file in the exact directory Claude uses, and the `CLAUDE_CONFIG_DIR` handling matches. Other directories Claude writes were not tested, and the docs report a successful resume with only `projects` writable. REFUTED, with the narrow gap in claim A3.
- H3: the model is taken from the rollout only when the rollout names exactly one model, and `typeof` guards the null case. The report caveat triggers only when neither usage source exists for a native seat. REFUTED.
- H4: PARTLY CONFIRMED. The override is kept when `GIT_CONFIG_COUNT` already exists, and the sentinel prevents duplicate entries. Filtered children lose the override (claim A1). The proxy and certificate allowlist is correct.
- H5: the blocked No-findings result and the fatal git reason are handled. NFC and NFD handling is static only. REFUTED for the code, as far as a static read can show.

web: 0 queries, 0 page fetches

## Rebuttals (from B) of A claims

### A1
Claim: A1
Action: DISPUTE
Counter-fact: Losing the Git override does not establish that a daemon outlives these children: both launch paths independently stop descendant processes, and SKILL.md already documents the configuration mitigation. The demonstrated omission supports possible daemon startup, not the stated normal-run lifetime failure.
Basis: STATIC_TRACE
Evidence strength: SUPPORTED
Evidence:
```
plugins/cross-review/skills/cross-review/scripts/preflight.mjs:666-677,714-735
runWithTimeout adds REVIEW_SEAT_RUN_ID to the filtered child environment, installs
killGroupOnExit, stops processes found by that marker when the command exits, and
uses job-object leftovers/stopLeftovers on Windows.

plugins/cross-review/skills/cross-review/scripts/cli-run.mjs:43-59,107-115,172-180
runCli independently adds REVIEW_SEAT_RUN_ID, watches tool-command process groups,
stops marked processes during cleanup, and reads the Windows job report.
These lifecycle controls do not depend on GIT_CONFIG_COUNT surviving filtering.

Executed bounded helper checks (no daemon started):
actual filtered dispatcher environment drops GIT_CONFIG_COUNT: true
actual filtered preflight configuration drops GIT_CONFIG_COUNT: true
stopMarkedProcesses with an injected marked process: returned [77777]
injected kill callback received [77777, "SIGKILL"]

plugins/cross-review/skills/cross-review/SKILL.md:65
plugins/pair-review/skills/pair-review/SKILL.md:65
Both explicitly instruct setting core.fsmonitor=false for the target.
The mitigation is therefore already documented, although its snapshot rationale
needs updating after this diff.
```

### A2
Claim: A2
Action: CONCEDE
Basis: SOURCE_CITATION
Evidence strength: DETERMINISTIC
Evidence:
```
plugins/cross-review/skills/cross-review/SKILL.md:65
plugins/pair-review/skills/pair-review/SKILL.md:65
Both still say an accented folder quoted in another Unicode form stops the
exchange and that each snapshot starts an fsmonitor daemon that outlives the run.

plugins/cross-review/skills/cross-review/CHANGELOG.md:5-12
plugins/pair-review/skills/pair-review/CHANGELOG.md:5-12
Unreleased documents the monitor-disable change and normalization support,
with the explicit qualification "Not yet verified on a Mac."

Confirmed documentation mismatch. Correct severity is LOW, matching the claim's
Severity field: the remaining instructions are conservative workarounds, not a
step that produces an incorrect review. Update their explanation and retain the
physical-host validation qualification.
```

### A3
Claim: A3
Action: CONCEDE
Basis: EXECUTED
Evidence strength: REPRODUCED
Evidence:
```
plugins/cross-review/skills/cross-review/scripts/preflight.mjs:1870-1882,2125,2305-2307
plugins/pair-review/skills/pair-review/scripts/preflight.mjs:1870-1882,2125,2305-2307
Only EPERM, EACCES and EROFS become a structured writable-directory refusal.
Other errors propagate through the session-probe caller to the top-level
"unexpected failure" handler.

Executed claudeProjectsWritable with injected mkdirFn failures and no real writes:
input ENOSPC  -> propagated ENOSPC
input ENOTDIR -> propagated ENOTDIR
input EEXIST  -> propagated EEXIST
No paid call was invoked.

Confirmed LOW severity: these filesystem failures bypass the tailored message,
but preflight still fails before spending money or claiming a surviving session.
The improvement should name the failing path and filesystem-specific remedy;
adding a writable root is not a remedy for disk-full or file-versus-directory errors.
```

web: 0 queries, 0 page fetches
