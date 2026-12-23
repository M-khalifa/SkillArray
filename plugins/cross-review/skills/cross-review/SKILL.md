---
name: cross-review
description: >-
  Reviews code, designs, or documents with two reviewer providers, then
  cross-examines their findings. Supports Claude/Fable and OpenAI Codex,
  with first-run model setup, saved preferences, and changing models anytime.
  Use for cross-vendor review, Claude plus Codex review, or /cross-review.
argument-hint: "[setup | config | reset | lite | preflight | code | architecture | document] -- <what to review>"
disable-model-invocation: true
license: MIT
compatibility: >-
  Requires Node.js 22+, a selected reviewer runtime, and a harness that can run
  an isolated Claude reviewer and background shell processes.
  Git is recommended for source-change auditing. Claude Code is the primary target.
metadata:
  version: 1.3.0
---

# Cross Review

Reviewer A and B use two different providers by default (the product name is Cross-Array; `cross-array` is accepted
wherever the skill name is read). The orchestrator is neither
reviewer. In the two-vendor layout seat A always runs as a Claude reviewer, on either host; seat B runs
through Codex (the CLI on Claude Code, a native Codex agent on a Codex host), never as a Claude reviewer.
The second layout is two distinct models of one vendor (two Claude models, or two OpenAI models through Codex),
adversarial by default; its report says "same vendor, two distinct models". Two aliases of one model (`opus` and
`claude-opus-5-5`) are one model. A model that is no catalog model or family alias still runs, with the warning "not in
the catalog: experimental, not qualified" (its provider comes from `--a-provider`/`--b-provider` or its prefix), but it can
never reach READY. No other layout has a defined dispatch path, and `review-config.mjs`
enforces this. A run records `recipients`, the vendors that may receive any part of the target; `switch-seat` or an edited
`run.json` that adds a vendor stops before any dispatch (start a new run to add one). State the resolved provider, runtime, model, and effort before
dispatch. Do not change authentication or provider configuration during setup.

## Rules that apply throughout

After a context compaction during a review, re-read this whole file and the phase file of the step you are on before the
next command: a compaction keeps only a limited token budget of each invoked skill (its start) and may drop older skills, and the
phase steps and run checklist come later in this file.

1. **Keep the orchestrator's context small.** Run Phase 1 and Phase 2 in one
   session (a native seat resumes only from the session that started it).
   Every call re-sends the whole conversation, so the orchestrator's cost per
   step grows with its context: between reviews, start a new session or
   `/compact` once the context has grown large. Record the session's own cost with
   `review-run manifest --seat-transcript orchestrator=<session .jsonl>@<review start>/<review end>` (or `orchestrator=auto@<start>/<end>`, which finds this session's transcript; when one session runs several reviews, `review-run status` prints each run's first brief time, the latest safe `<start>`)
   (ISO times) on the review's first `review-run manifest`: in a session that runs
   several reviews, the window counts only this review's calls. The host file names the transcript file to use.
2. **Tell the user local time.** The scripts store every time in UTC (`startedAt`,
   `finishedAt`, the `Z` times). Whenever you mention a time to the user, convert it
   to this machine's local time first and put UTC in brackets: "seat B started at
   12:07 PM (17:07 UTC)". Plain `Get-Date` or `date` shows the local offset.
3. For a run that may last more than a day, keep the run directory and any
   source snapshot outside the OS temporary folder.
4. After the exchange has started, a seat is resumed or the review is reported
   incomplete, never replaced. Before it, a seat whose provider is unavailable
   may move to another provider (review-run switch-seat; phase 1, Stalled or unavailable seats).
   Seat A keeps its provider while the auditor and verifiers run on it (they follow the auditor, on seat A's provider unless `--auditor` names another vendor).
5. Never hand-edit or retype reviewer or auditor output: return it to its seat
   and apply the reply with `review-run splice`.
6. A scan hit: delete the relabeled file and allow one redaction round per file. Each hit
   names the matched token: if the second scan names the same token, stop the run and
   report; if it names a different one, the first round fixed its token, so one more
   round is allowed.
7. Never fork the orchestrator's conversation into a seat, a verifier or the
   auditor.
8. Capture the output of `--wait` and of every script: a non-zero exit states
   its reason there. Windows PowerShell 5.1 shows a script's stderr WARNING as a
   NativeCommandError even at exit 0; read result.json as UTF-8 (in Python,
   `encoding="utf-8"`).
9. Falsification (deep verify) runs only when the user asks for it.
10. Name in the report every fix made after the reviewed snapshot as not
    re-reviewed.
11. The manifest records what happened, never what was intended.
12. The review never edits or commits the target.
13. Every report you relay or write keeps its attribution line, `Reviewed with
    <skill> <version> (SkillArray, MIT license): https://github.com/M-khalifa/SkillArray`,
    exactly as `review-run report` printed it: chat (short or `--all`), text,
    Markdown, HTML, JSON, and any PDF or document made from them. Paste the chat
    report verbatim and put your own notes after it; never shorten a report in a
    way that drops this line.
14. An unknown outcome stops; a `--redispatch` needs the user's approval.

## Quickstart

First run `node --version`. The scripts need Node.js 22 or newer: if the command is missing or reports an older version,
stop before any setup or paid call and tell the user to install a current Node.js (Windows `winget install OpenJS.NodeJS.LTS`,
macOS `brew install node`, Debian or Ubuntu the NodeSource or distribution package, or https://nodejs.org), then rerun.

With `scripts/review-run.mjs` (the sequencer) a review is these commands; open a phase file only when a step fails, a seat has to be
replaced, a scan stops the run, or you run the falsification pass or a re-review. Read `references/configuration.md` only for first-time setup and
`references/review-profiles.md` when you write the packet. Your host file (below) says how each actor is started.

```text
node "<skill-dir>/scripts/review-config.mjs" seats --host <claude-code|codex> --out "<work>/seats.json"   # decide web on or off (--repo-only) first: it cannot change once run.json exists; --falsification runs the deep-verify pass before the audit (a deep verify asked for after the audit works without it only with a native auditor, which can be resumed); from the saved choices; add --a <model> --b <model> (also --a-provider, --a-runtime, --a-effort) to override them for this run only, --auditor <model> to run the auditor on another model than seat A (a model of another vendor adds that vendor to the recipients), --repo-only when web verification is off; an adversarial or cross-examined review asked for an Architecture or Document packet needs --exchange on (the default there is off)
node "<skill-dir>/scripts/ready.mjs" --cd "<target>" --compact --out "<evidence-dir>/ready.json" [--exec "<test command>"] [--timeout <seconds>] [--base <commit>]   # evidence for the packet (--base: list work already committed since that commit): run the tests here, always when a seat runs on Codex, which cannot run them itself (--exec is refused with --host); keep <evidence-dir> outside the run folder
<write <run-dir>/task-packet.md from references/task-packet-template.md>
node "<skill-dir>/scripts/ready.mjs" --host <host> --cd "<target>" --run-dir "<run-dir>" --seats "<work>/seats.json" [--base <commit>] [--keep-target-copy]   # --base (the same commit as the first check): writes <run-dir>/changed-files.json so the coverage numbers count the changed files; without it they count the whole target; --keep-target-copy keeps the target as reviewed in <run-dir>-target-copy, so the run can become a bench case (bench/case-from-run.mjs --target); it holds the target's code: delete it with the run folders
node "<skill-dir>/scripts/review-run.mjs" phase1 --run-dir "<run-dir>" --start --local     # starts CLI seats; native seats get a prompt file; in Claude Code auto mode run it directly; only if the permission check refuses it, give the user this exact line to run as `! <line>` (the `!` in the first column, no leading space, or it arrives as chat text and does not run), then go on with --wait; never reword the command to get past the check
<spawn each native seat with the prompt file the output names>
node "<skill-dir>/scripts/review-run.mjs" phase1 --run-dir "<run-dir>" --wait --native-agent <native seat: A or B>=<agent id, Codex thread id or rollout path>   # rerun on exit 3
node "<skill-dir>/scripts/review-run.mjs" switch-seat --run-dir "<run-dir>" --seat B --model <id> --reason "<why>"   # Phase 1 only, CLI seats only (review-config seats --transport cli): a seat that hit a usage limit or is unavailable moves to another model; the finished seat is kept; run it with the review-run of the skill the new pair needs
node "<skill-dir>/scripts/review-run.mjs" phase2 --run-dir "<run-dir>" --start   # then resume each native seat with its prompt file
node "<skill-dir>/scripts/review-run.mjs" phase2 --run-dir "<run-dir>" --wait   # the agent ids given in phase 1 are remembered
node "<skill-dir>/scripts/review-run.mjs" audit --run-dir "<run-dir>" --prepare
node "<skill-dir>/scripts/review-run.mjs" audit --run-dir "<run-dir>" --finish   # spawn a native auditor with its prompt file, then:
node "<skill-dir>/scripts/review-run.mjs" audit --run-dir "<run-dir>" --finish --native-agent auditor=<agent id, Codex thread id or rollout path>
node "<skill-dir>/scripts/review-run.mjs" manifest --run-dir "<run-dir>" --init --seat-transcript orchestrator=auto@<review start>/<review end>   # optional: a body to edit (what only you know) and this session's own cost
# Fill in the body: "step0": {"ran": true|false, "findings": <n|null>, "fixed_before_review": <n|null>} (your own code review before this one). "interventions": <n>, your retries and by-hand redispatches or workarounds.
node "<skill-dir>/scripts/review-run.mjs" manifest --run-dir "<run-dir>"   # collects every input and reads that body; writes <run-dir>/manifest.json (without --init, give --seat-transcript orchestrator=... here: one call is enough)
node "<skill-dir>/scripts/review-run.mjs" report --run-dir "<run-dir>" --format chat   # the report for the chat window: paste the output verbatim as your reply, never retype it; add --all only when the user asks for every finding, criterion and the cost; --out report.md for a ticket, --html page.html only when the user asks, --sarif f.sarif for CI
node "<skill-dir>/scripts/review-run.mjs" outcome --run-dir "<run-dir>" F1=fixed F2=wrong:"<reason>" --by owner   # after the author acts on the report: one word per Fix now and Fix next finding (fixed, wrong, intentional, not-worth-it, pre-existing, decided; a reason after the colon for all but fixed and pre-existing); --by owner when the user judged them, --by agent when an agent did; the report, recheck and rules-suggest read it
node "<skill-dir>/scripts/review-run.mjs" stats --runs-root "<runs folder>" [--repo "<repository>"] [--json]   # read-only, counts and ids only: per skill and seat model, findings, auditor confirmed/refuted, author outcomes, precision, fix rate, tokens per confirmed and per fixed finding, and whether the exchange ran and what it changed; it says when the sample is too small to read
node "<skill-dir>/scripts/review-run.mjs" fix-tasks --run-dir "<run-dir>" --out "<new folder>" [--all]   # after the report: one Markdown task file per Fix now finding (--all adds Fix next) for a coding agent, plus verify-spec.json for /skillarray:verify (on Codex, $verify) from "Reproducer: `<command>`" evidence lines; writes only into --out (not inside the run folder or the target), no model call
<write <run-dir>/phase3/field-report.md when a step failed, was retried, needed a workaround or printed an unclear message (Run checklist step 8)>
```

Step 0 on Claude Code, by default for a code review (the packet's Profile includes Code) of a change in git: before the evidence ready check, run Claude Code's own `/code-review` on the change (the `code-review` skill, at medium, without `--fix` or `--comment`; it reviews the whole uncommitted diff and returns a list of findings, in one test about 6 minutes and 130k tokens), show the user its findings and let the author fix the real ones first (real = it still fails when run through the entry point the program uses, with the steps that run before it; `/code-review` may call an inner function directly, and a path the entry point never reaches is not worth hardening); then run this review on the fixed code. Do not copy its findings into the packet: a hypothesis both seats confirm counts as found by both, so a handed-over finding would skip the bar an independent finding must clear. Skip step 0 when the user says so, for an Architecture or Document review (a plan, a design, a document), when the target is not a change in git, and on a Codex host, which has no `/code-review`. `/code-review ultra` is an option only, never a default: it reviews the branch with several agents in the cloud, so it uploads the code, and it can cost usage credits. Offer the user the command to run themselves, never run it, and ask first when the code may not leave the machine (customer data, a no-upload rule). Do not run tests or mutation sweeps on the same tree while `/code-review` runs: it runs the target's tests too, and the overlap causes false failures.

Project knowledge: when you write `task-packet.md`, first read the project's own instructions (CLAUDE.md, AGENTS.md, REVIEW.md), the user's memory notes and local skills that concern this target, and its docs. Put the facts that matter for this review into the packet (Scope or Start here, Known deviations, Hypotheses to test), after you remove model and vendor names and earlier review verdicts (a finding marked fixed comes back as a hypothesis to recheck; one decided or accepted goes under Known deviations). The user's own bug checklists come from `review-config.mjs checklists`. No seat is given the user's memory or skills, so the packet is how that knowledge reaches them. A CLI seat reads only the target and the project's CLAUDE.md, AGENTS.md and REVIEW.md. A native seat or auditor (started with the host's agent tool) also gets whatever the host loads into every agent, such as the user's global instructions and memory: its brief tells it to treat that as unchecked context, never as evidence. Use CLI seats when that matters. REVIEW.md is for code reviews only: the second ready check reads it only when the packet's Profile line names Code. A REVIEW.md that git does not track, or that the working tree edited, is not used (the change under review could have written it) unless the user approved that exact copy with `review-run rules-write`: ready check warns, and when it is the user's own rules file, show them the whole file and ask, then run `review-run rules-write --repo <repository> --approve-existing` (or they commit it on the default branch; a commit on the feature branch is still not used).
Each `review-run` phase call (`phase1`, `phase2`, `audit`) prints at most ten lines and a `next:` line; exit 3 means a seat is still running, so rerun the same command (a larger `--max-wait`, default 480 s, means fewer reruns; keep the shell timeout above it; a background subagent in an interactive session uses 160, see the host file). A CLI seat whose call never reached the CLI, or that the CLI refused before running it (login, model, flag), is restarted alone by the next `--wait` of its phase, once; the seat that finished is kept, so never start the phase over. A seat that stopped part way (a reboot, a crash, a killed worker, a failure after its session began, including a real login or model error that arrives after a session id, a usage limit after one, a time-out) has an UNKNOWN OUTCOME: its call may have run and been charged, so `--wait` stops and names the attempt and its session or thread id. Ask the user, then rerun with `--redispatch` (a possible duplicate charge; the attempt is kept as `result.attempt-<n>.json`; Phase 1 resumes its session, Phase 2 starts its exchange again on its Phase 1 session) or report the review incomplete. A second failure stops the step the same way. The real CLIs issue the session or thread id before any API call, so practically every usage limit needs `--redispatch` after the reset (the `next:` line names `--limit-passed <seat> --redispatch` when both are needed).
`review-run status --run-dir <a> --run-dir <b>` prints one line per run (its step, and each seat's progress) and runs nothing, for several runs at once. `review-run cleanup --run-dir <dir>` lists the seats' scratch folders of a finished run with their sizes, and `--yes` deletes them (a seat may not be allowed to delete its own). It keeps the run's Codex profiles, `profile-record.json` and deny ACLs until the report is published; `--abandon` removes them for a run that will not continue. `review-config seats ... --out <file> --replace` overwrites an existing seats file, for example to switch a seat's transport before ready check.
`phase1 --start --forecast` (optional, off by default) prints a token forecast from earlier runs of this repository with the same models (`--runs-root <dir>`, default the run folder's parent, then one folder up); `--max-tokens <n>` or `--runs-root` alone also turns it on, and `--max-tokens` refuses to start above it, as a start gate only (`references/phase-1-independent-passes.md`).
When `phase1 --wait`, `phase2` or `audit --finish` stops because the target changed after the Phase 1 snapshot, it names the changed files. If they are outside what the review covers (another session edited the same repository), rerun the same command with `--accept-drift`: the manifest and the report record it, and say that a seat or the auditor may have read the changed files. `phase1 --start` never accepts drift. A run started with an older release whose target had untracked cache files may still stop on cache-only changes; rerun with `--accept-drift`.
Do not pipe a script into `Select-Object -First` or `head` on PowerShell: PowerShell itself reports exit 255 (-1) for any program it stops early, even `node -e` with no script of ours. The output is already short; redirect it to a file instead.
Warning: `--exec` runs the target's own code on this machine: for a repository you do not trust, run it inside a VM or container, or leave out `--exec` and give test output as evidence.

A large target reviews better as several runs, each with a packet scoped to one area (for example one feature, then the merge with upstream), than as one run over everything: each seat reads its area in full. A test suite too heavy for this machine (it was stopped for low memory, or it hits `--timeout`) can run outside `--exec`; cite its log and the snapshot it ran on in the packet.
A review of two repositories works: give the second one to both ready checks with `--repo <path>` (its snapshotHash is recorded and `review-run` warns if it changes) and run its tests with `--exec-in <path> "<command>"` (or `--exec-in-file <path> <file>`, one command per line as `--exec-file`, for PowerShell 5.1 and quoted paths with spaces); the packet names both paths.
For three or more (both flags repeat), prefer one run per repository or area, or a target folder with full copies of all of them: a partial copy leaves seats unable to run checks.
Give a shell call that waits a timeout above `--max-wait` plus 60 s. On a host low on memory, the host may stop background shells: run `--wait`, `--exec` and test steps in the foreground. The scorecard is `<run-dir>/phase3/scorecard.md`.

On a Codex host the second `ready.mjs` needs `--allow-trial --probe-claude-session --yes-paid` (seat A is a Claude CLI seat: the probe is one paid check that its session survives a call). On Claude Code it needs no extra flag.
When `codex doctor` shows a failed sandbox row, the second `ready.mjs` stops until you add `--yes-paid` (one small live `codex exec` probe) or `--skip-codex-doctor`; on a Codex host use `--skip-codex-doctor`, because a nested `codex exec` is blocked there.
On macOS an ASCII run-folder path is still the safe choice: the handling of a folder name quoted in another Unicode form is not yet verified on a Mac. With git 2.36 or later the review's own git commands turn the fsmonitor daemon off; with older git set `core.fsmonitor=false` for the target if your git config turns it on (each snapshot would start a daemon that outlives the run). Put the run folder, the evidence folder and the work folder outside the target, and the evidence folder outside the run folder (a packet that names the run folder is refused at `phase1 --start`; the second `ready.mjs` warns first): the second `ready.mjs` refuses a run folder inside it, because every dispatcher's write check would count the run's own files as target writes. With a Claude CLI seat keep them also outside the target's git repository, or in a folder that repository git-ignores: that seat's worktree snapshots the whole repository and the run's own files would break the Phase 2 resume.
Each CLI seat runs with a filtered environment (inside a job object on Windows), and a Codex CLI seat runs with every MCP server off in a read-only sandbox that may not reach paths outside the target, temp files or ports. Read [configuration.md](references/configuration.md), "Seat environment and sandbox", when a seat needs more environment variables (a Bedrock seat), its tests fail in the sandbox, or ready check warns about a tool or path the seat cannot reach.
Every seat runs on its default effort unless the user saved one or asks for one for this run (`--a-effort`, `--b-effort`, `--auditor-effort`): never pick an effort for the user. `review-config seats --preset quick|standard|deep` is the user's own choice for one run (quick: low, deep: high plus deep verify), never the orchestrator's. A Codex seat's default is `model_reasoning_effort` in the user's Codex `config.toml`, else the model's own default; `review-config seats` notes this for a Codex seat on default. The manifest records the effort the rollout ran with (`effort_resolved`; `codex-default (not reported)` when the rollout logs none).

If a native agent replies that it cannot read its brief (its shell or file tools time out), that is a host tool failure, not a reviewer finding: keep the agent and the run folder, do not respawn or hand-write its file, and report the review as incomplete until the tools work again, then resume the same agent. With `--native-agent`, `--wait` detects this itself: once the agent's transcript shows its turn ended and the file is still missing, or its last reply starts with `blocked:` (a partly written file), it fails with that reply quoted (agents are told to reply `blocked:` and the error). `--native-done` for an agent whose file is missing or has no claim fails after a short grace, naming the file.

## Host table

Support is decided per actor (host, runtime, transport) in `scripts/host-support.mjs`. On Claude Code
everything in this skill is supported.
Cross-review on a Codex host is a trial that ready check must prove first: the Claude CLI seat is usable only if its
session survives a call there (`--probe-claude-session --yes-paid`; see [Codex](references/hosts/codex.md)).
Match the tools you actually have, in this order, and
pass the result to `ready.mjs --host`:

| Order | Condition | Host |
|---|---|---|
| 1 | A `--host` value that is valid and does not contradict a tool family that is present | that value |
| 2 | Both a Claude Code agent tool family and a Codex agent tool family are present | ambiguous: ask the user |
| 3 | An agent-spawn tool and `SendMessage` | `claude-code` |
| 4 | The Codex agent tool family (its tool names are not observed: pass `--host codex`) | `codex` |
| 5 | None of the above | ambiguous: ask the user |

`CODEX_THREAD_ID` and `CLAUDECODE` are hints only; both markers cross host boundaries, and both
CLIs are often installed. A non-interactive run that is ambiguous fails with "pass --host".
A run reads this file, ONE host file —
[Claude Code](references/hosts/claude-code.md) or [Codex](references/hosts/codex.md) — and a phase
file only in the cases under What to read. The host file holds the native spawn and resume rules, or the dispatch
commands and the Codex sandbox finding.

## Start here: model setup

On first-time setup read [references/configuration.md](references/configuration.md); on every later review run `show` and use the saved choices.
Run the bundled configuration helper's (`scripts/review-config.mjs`) `show` and
`catalog` commands. Without
saved choices, ask for each seat's provider, runtime, model, and optional effort.
Show the catalog returned by the helper; it is the only list of curated model
choices, so never offer a model from memory or from an older copy of these
docs. Fable must be offered with the Claude choices when the harness exposes
it. For a Codex seat, `codex debug models` shows what the installed CLI can
actually run. Its output is about 500 KB of JSON, so never print it raw; use
the parse command in model-capabilities.md's "Codex seat" section. Do not inherit an unidentified runtime
default.

**What to read.** With `review-run`, the Quickstart and your host file are enough; configuration.md is for first-time setup and
review-profiles.md for the packet. Open the phase file for the phase you are running only for a failed step, a replaced seat, a
redaction round, the falsification pass or a re-review. [references/review-protocol.md](references/review-protocol.md)
holds the rules the seats, the auditor and the verifiers follow, and
`review-run` copies them into their briefs: read the sections a phase file
names (its section index gives their lines), not the whole file. In
model-capabilities.md read only the section for each runtime you selected.

`/cross-review setup` changes choices anytime; `/cross-review config` shows them.
The skill starts only when named: `/cross-review` on Claude Code, `$cross-review` on Codex. It is not chosen from
a plain request, and a request to change either seat enters setup only inside a named start. This switch
is not a spending boundary. Setup, config, and reset do not dispatch reviewers.
With this setting Claude Code does not preload the skill into subagents, and a session-scoped scheduled task whose
prompt is the skill will not start it; automation must type the explicit command (`/cross-review ...`). On Codex,
`allow_implicit_invocation: false` in `agents/openai.yaml` is not yet tested on a live Codex host: if `$cross-review`
stops working, remove that file (it holds only this setting), and type the skill name in lower case.

## Invocation

```text
/cross-review setup
/cross-review config
/cross-review reset
/cross-review [lite] [code|architecture|document] [reviewer-a] [reviewer-b] -- <task>
```

`lite` runs the two seats blind (Phase 1), skips the Phase 2 exchange and goes to the auditor (Phase 3): cheaper, for small
changes and re-checks. Build the seats file with `review-config seats --mode none`; the run records mode `none`, and the
manifest and report state that no exchange ran. Use the full run for designs and high-risk
changes; for an Architecture or Document packet that means `--exchange on`, also when the user asks for an adversarial
review. `lite` is not `--preset quick`, which only lowers effort.

The Phase 2 exchange is on by default when the Profile includes Code and off for Architecture or Document alone (the seats
go straight to the auditor). `review-config seats --exchange on|off` overrides it for one run; Preflight always keeps it.
The manifest and report record the setting and what the exchange changed. A HIGH or CRITICAL claim needs a `Harm:` line
and a real `Trigger:`, or the seat file is refused; the auditor may lower a severity with a reason, never raise it.

A first word `code`, `architecture` or `document` sets the packet's Profile line (Code, Architecture, Document); join two
with `+` (`architecture+code`). Without it, pick the profile from the target as before (review-profiles.md).

`/cross-review preflight <word> -- <plan>` reviews a plan before anyone runs it, with two vendors (`/preflight` picks the
skill; `/pair-review preflight` forces one vendor). Words: `implementation`, `change`, `migration`, `recovery`, `recheck`.
Run `scripts/preflight.mjs` first (secret screen, plan record, writer record, route check, packet header; no model call),
then follow [references/preflight.md](references/preflight.md). `lite` is refused for Preflight.

Use the delimiter when task text could look like a model selector. Existing
positional calls remain supported when unambiguous. IDs containing colons must
be supplied as a named seat with a separate effort in natural language.

To request the opt-in Falsification pass (see references/review-protocol.md),
ask for it in the task text, in any words (for example "deep verify disputed
high-severity findings"). It is a paid step: the orchestrator never starts it
on its own, and it does not run without an explicit request from the user.

The auditor re-checks every claim, also the ones the other reviewer conceded and the ones both reviewers raised: agreement between two seats is not proof that a finding is right. It runs on seat A's provider unless `--auditor` names a model of another vendor; two Codex reviewers on Windows need `--auditor opus` (or another Claude model), which adds anthropic to the recipients.

Explicit choices override saved values for one run only. A changed provider,
runtime, or model resets that seat's old effort to `default` unless effort is
also supplied. Cross-review uses the adversarial exchange (or none, in lite
mode, never collaborate). Its seats use two providers, or two distinct models of one vendor (Claude or OpenAI);
collaborative mode is pair-review's.

## Ready check

1. Resolve preferences and inspect
   [references/model-capabilities.md](references/model-capabilities.md) when a model is not already in the saved configuration.
   Verify both models are available through their selected runtime. Unknown or
   unsupported explicit choices require user resolution, never silent fallback.
2. Check the selected runtime only: Claude harness model metadata for `claude`,
   `codex --version`, `codex login status`, `codex exec --help`, and
   `codex exec resume --help` for `codex`. Do not read
   credential files. Confirm the two seats are two distinct models (two vendors, or two models of one vendor).
3. Resolve this skill's actual directory from the loaded SKILL.md location.
   Verify the linked references and bundled dispatcher exist. No sibling skill
   installation is required.
4. Read the target, discover its checks, and freeze the task packet and selected
   settings in a unique run directory. Configuration changes apply to subsequent
   reviews. An explicit request to change models during this review starts new
   independent passes; never relabel existing findings.
5. Resolve the host (Host table above) and run
   `ready.mjs --host <host> --cd <target-dir> --run-dir <run-dir> --seats <seats.json>`.
   It checks that this skill ships the dispatchers the seats need, that `claude -p --help`
   lists every flag the Claude CLI dispatcher uses, and writes `<run-dir>/run.json`, the seat
   table every later script reads. The check is free; `--probe-dispatch` only prints the one
   paid probe it would run unless `--yes-paid` is also given.

## Review phases

The phase references (when to read one: What to read, above):

1. [Independent passes](references/phase-1-independent-passes.md):
   run both seats concurrently against the same snapshot.
2. [Cross-examination](references/phase-2-cross-examination.md):
   exchange completed findings once, preserving both original passes.
   `review-run phase2 --start` builds both delta briefs and `--wait`
   appends both rebuttal files.
3. [Scorecard](references/phase-3-scorecard.md):
   verify contested claims and retain unresolved disagreements. An opt-in
   Falsification pass independently checks a specific HIGH/CRITICAL disputed
   claim before synthesis, when the task explicitly requests it.

`scripts/review-run.mjs` runs the three phase commands from `run.json`: `phase1`, `phase2`
and `audit`, each with two halves (`--start` and `--wait`; `--prepare` and `--finish`), then
`manifest` and `report`. It builds every brief, appends the rebuttals and stages the auditor's
folder. It stops at the first failed step and keeps
every artifact. The phase files say what each step does and checks. `review-run splice` and
`review-run scan` are the redaction round's tools, `review-run verifier-brief` builds a
falsification verifier's brief, and `review-run recheck` drafts a re-review packet;
`review-run --help` prints every option. Full-tool readers (the Claude seat, the auditor) write
their own result files; the orchestrator never retypes a reviewer's or auditor's output.

`review-run` passes each seat's resolved model on every call, including resume, and its effort
only when the runtime supports it and the user explicitly selected it (never for `default`). A
native Claude seat uses the host's explicit model/effort mechanism. All arguments come from the
`run.json` snapshot of the run; the seat runs do not load user preferences.

Result metadata records requested model/effort; it is not proof of server-side
selection. Use runtime evidence for resolved values, otherwise record `null`
and explain what could not be verified. Any dispatcher error or missing seat
means the review is incomplete; do not synthesize a completed two-reviewer verdict.

## Run checklist

1. Setup and Ready check above; state the resolved seats.
2. [Phase 1](references/phase-1-independent-passes.md): run directory,
   `ready.mjs`, the frozen `task-packet.md`, then `review-run phase1 --start`
   (both briefs, both seats at the same time) and `phase1 --wait`.
3. Completion gate: `review-run phase1 --wait` validates both seat files against
   the target and the task packet and passes only when both are valid. The strict seat-file format, its one rewrite and the blocked-seat rules: Phase 1, Completion gate.
4. [Phase 2](references/phase-2-cross-examination.md): `review-run phase2 --start`
   (relabel, scan, both delta briefs; a CLI seat is resumed on its Phase 1 session, a native
   seat by the resume action the host file names), then `phase2 --wait` (appends both rebuttal
   files and validates). Extra tasks the user asked for (a
   fix design) run after it (phase 2, Extra tasks after the exchange).
5. [Phase 3](references/phase-3-scorecard.md): `review-run audit --prepare` (coin flip and the
   auditor's staged folder); falsification verifiers only on request; `audit --finish` (the fresh
   auditor, translate, the scorecard, cache and worktree cleanup).
6. `review-run manifest` and `review-run report`.
7. After the author acts on the report: `review-run outcome`, one word per Fix now and Fix next finding.
8. After the report: if any step failed, was retried, needed a workaround, or a script message was unclear, write
   `<run-dir>/phase3/field-report.md`: one block per item with step, command, expected, actual, suggested fix,
   and OBSERVED or INFERRED. Never include target code, secrets or customer data: describe the problem
   instead of quoting it, and replace any value that could be secret or customer data with `<redacted>`.
   Tell the user the file path; never open a GitHub issue.

## Reviewing the same code again

To fix the findings the user picks and re-review the fix once, follow Fix pass in [phase-3-scorecard.md](references/phase-3-scorecard.md).

Each fix pass adds new code, and the next review mostly finds bugs in that new code: in a four-round series on one module
about half of each round's findings came from the previous fixes. Review again after a fix pass only when the last round had a
finding that only one seat raised on code that was changed. Stop after the first round where each finding was raised by both
seats, or where nothing new is on changed code: another round costs the same tokens and finds less. A packet from `review-run recheck` carries a `Review round: N` line, and from round 3 the report asks you to step back: a test over every input combination the findings name, or a redesign, usually beats another round (for a review without Code in its Profile: rewrite the section the findings keep landing in). The packet never names the old run folder (its manifest names the seats' models): `previous-run.json` next to the packet records it for you; keep it out of the seats' reach. Every `recheck` option is in [phase-3-scorecard.md](references/phase-3-scorecard.md), Re-review.

For a last check of a small fix diff, one fresh reviewer can be enough. Draft the packet with `review-run recheck
--from-run <old-run-dir> --out <new-run-dir>/task-packet.md` (or write the short packet in references/task-packet-template.md), spawn one fresh
agent (never a fork) with it, ask it to return its findings as text in its reply (a subagent may not be allowed to write a report file), and require evidence that fits each finding: a command and its output when the finding can be run, otherwise the cited lines (file:line and the quoted passage). Treat what it reports as leads to verify:
there is no blind exchange and no auditor, so it does not replace a review round.

Your own bug checklists: `review-config.mjs checklists` lists the files in `<config dir>/checklists/` (next to your saved choices,
outside the repository, one `- item` per line) and `checklists --name NAME` prints one. Add each item to the packet as a
hypothesis `[H<n>]`. An item is one more check for each seat, so keep a list to about eight items; it widens round 1 so that
old bugs are found before the first fix pass.

Bugs that keep coming back in one repository: `review-run rules-suggest --runs-root <runs folder> --repo <repository>` lists the
confirmed findings of its earlier runs (author-confirmed from `review-run outcome`, otherwise review-confirmed) and the state of
its REVIEW.md, and writes nothing. Group the findings that share one bug class across two or more runs into at most three
lines for REVIEW.md (Always check, with the evidence a finding of that class needs), show them to the user, and only after they agree write them
with `review-run rules-write --repo <repository> --line "<rule>"` (it creates REVIEW.md at the repository root or adds the lines
under Always check, refuses more than 8 KB of REVIEW.md text, and records the approved copy so the next review reads it without a
commit); never commit it. Only code-review runs count, and REVIEW.md lines are for code reviews only.

## Maintenance

This directory is independently installable. Its configuration helper, helper
tests, configuration reference, model-capability reference, review protocol, and
review profiles are also bundled with pair-review. Keep those copies identical
when maintaining both packages; neither package imports files from the other.
The shared scripts include `snapshot-utils.mjs` (imported by `ready.mjs`) and
`build-brief.mjs`, which reads only the shared review-protocol.md, and
`exchange.mjs`, which runs the shared `blind-relabel.mjs` and `build-brief.mjs`.
The phase references are maintained here and do not require updates to another skill.

Shared scripts, identical in both skills and checked by the repository-level `scripts/validate-repository.mjs`
(in the SkillArray repository, not in this folder): `claude-dispatch.mjs`, `codex-dispatch.mjs`, `detach-utils.mjs`, `worktree-utils.mjs`, `rollout-utils.mjs`,
`run-descriptor.mjs` (reads and writes `run.json`), `review-run.mjs` (the sequencer) and
`ready.mjs`, with their tests. The host files `references/hosts/claude-code.md` and `references/hosts/codex.md` are not
parity files: each skill's host files differ where its transports differ.
