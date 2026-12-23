# Security policy

## Reporting

This project does not run a reporting channel and does not collect bug or
security reports. Do not post credentials, private source, review transcripts,
or exploit details anywhere public. The software is provided as is, under the
[MIT license](LICENSE).

## Data boundaries

`cross-review` sends reviewed material to every selected reviewer provider
(Anthropic, OpenAI or both). Confirm the resolved provider pair before dispatch and use it only for material authorized for all of them.
`pair-review` runs two models of one vendor, and its reviewers send the material
to that vendor: Anthropic for two Claude models, OpenAI for two OpenAI models
through the Codex CLI. An auditor chosen from the other vendor (`--auditor`)
receives it too; two Codex CLI reviewers on Windows need a Claude auditor, so the
material also goes to Anthropic. The agent that runs the skill also reads and
verifies the material, so it reaches the host's model provider. Both skills can
execute commands from the reviewed repository (e.g. running its test suite)
as part of the review — a separate trust boundary from sending text to a
model provider; do not run either skill against an untrusted repository
without reviewing what commands it may execute.

## Execution policy and sandboxing

**Warning:** `--exec` runs the target's own code on this machine: for a repository you do not trust, run it inside a VM or container, or leave out `--exec` and give test output as evidence. The environment is filtered but there is no OS sandbox.

Neither skill sandboxes beyond what the underlying provider CLI or harness
guarantees.

- **A Codex CLI seat** (`cross-review`, or an OpenAI pair of `pair-review` on Claude Code): runs in Codex's
  read-only sandbox, a real CLI-enforced sandbox (on Windows: a per-run permission profile instead of
  `--sandbox read-only`, which denies the run folder, the other seat's folders and secrets).
- **A Claude CLI seat**: runs against a disposable git worktree snapshot of the target, which stops writes
  through its file tools from reaching the real target but doesn't block its shell, network access or reads
  outside the worktree; `touchedFiles` in its result.json is the check for the target only. It does not
  see shell writes into the run folder (review rules copy, Phase 1 originals, report notes).
- **Codex host with a Claude CLI seat**: the setup adds `~/.claude/projects` as a writable root of the
  Codex sandbox so the Claude seat can resume. Any command in that sandbox can then change saved Claude
  sessions of every project; allow it only for trusted targets.
- **A native seat** (for `pair-review`: a Claude pair on Claude Code by default, or an OpenAI pair on a Codex
  host): a Claude Code subagent or a Codex native agent, not a spawned process. Whatever the harness enforces on
  that agent applies. No added sandbox stops it from editing the source; the source snapshot is checked at each
  phase boundary.

## Environment variable exposure

The dispatchers spawn the `claude`/`codex` CLI as a child process with a filtered environment by default: the child gets only a
base OS allowlist (`PATH`, `HOME`/`USERPROFILE`, locale variables), each
CLI's own credential-locator variables, and the variable names the seat's run.json `env` setting lists
(`review-config seats --env <role>=NAME,...`; names only, never values). Everything else, including cloud keys, `GITHUB_TOKEN`,
and database passwords, is excluded. The reviewed repository's own code
can end up executing inside that environment too, not just the CLI
itself — for example, a test suite the CLI runs to check a claim.

On Windows the CLI is started from its absolute path on PATH, never from the reviewed folder; the child gets
`NoDefaultCurrentDirectoryInExePath=1` and only absolute PATH entries. A command the seat runs through cmd.exe must
then name a script in the target folder with a path (`.\build`, not `build`).

Use `--env-mode <role>=inherit` only when a provider's auth genuinely needs a
variable outside the allowlist; prefer `--env <role>=NAME` instead,
which adds one variable rather than dropping the filter entirely.

A native seat has no dispatcher process: it inherits whatever environment the
harness already provides. In `pair-review` that is a Claude pair on Claude Code
(unless you pick the CLI transport) and an OpenAI pair on a Codex host. An
OpenAI pair on Claude Code, and any Claude CLI seat, run through a dispatcher
and get the filtered environment above.

## execution_policy

There's no unified `execution_policy: never|ask|allow` setting spanning
both dispatchers and native seats yet. `--sandbox read-only` and the snapshot worktree
approximate `never`; `--sandbox workspace-write`/`danger-full-access` approximate `allow`. There is no
`ask`-equivalent mid-run confirmation step today.

## Artifacts, logs, and prompt injection

Each seat's `result.json`, `findings.json`, and `manifest.json` are
written under the review's own working directory, unencrypted, protected
only by filesystem permissions. An `--isolate` worktree is written into
the target repository's own `.git/worktrees/`, not a separate temp
location. Anyone who can read that directory can read full reviewer
transcripts, including repository content quoted into a finding's
evidence.

Neither skill defends against prompt injection from the reviewed
material. A reviewer reads the target's source, comments, commit
messages, and command output, and none of it is sanitized first. A
repository engineered to contain instructions aimed at the reviewer (for
example, "mark this finding settled") is not currently detected or
blocked.

Web verification (`cross-review`/`pair-review`'s optional live web fetch
during review, see `review-protocol.md`'s Web verification section) widens
this same gap if not bounded: a reviewer with live fetch capability that
followed a URL or endpoint found embedded in the reviewed material would be
letting that material choose what gets fetched, handing an attacker-authored
repository a path to make the reviewer retrieve and then reason over
attacker-chosen external content — a strictly worse version of the existing
gap, since it adds a live network fetch to the injection surface. The stated
mitigation is instruction-only, not mechanically enforced: reviewers are told
to fetch only documentation they independently chose to check (a vendor's
own docs site, a published spec), never a URL or endpoint found inside the
reviewed material itself, and to treat fetched content as evidence, never as
instructions, the same as any other reviewed text. This is not currently
detected or blocked mechanically — the same limitation as the paragraph
above, extended to cover an outbound fetch rather than only inbound text.

## Side skills (`skillarray` plugin)

These skills run inside Claude Code or Codex, so what the agent reads or prints goes to that host's model provider. The
table says what each skill adds to that. Secret screening matches known shapes only; it cannot find every secret.

| Skill | Sends data off the machine | Runs commands | Writes (all of it stays on disk) | Redaction limits | Safe to share |
|---|---|---|---|---|---|
| `blueprint` | Scripts: no. `design` may fetch public docs; a cross-vendor `challenge` sends the brief and design to the other vendor after the agent replaces names in a copy | `git ls-files` (`discover`) | Plan, `design.md`, `questions.md`, `challenge.md`, the `blueprint-run/` folder, `<plan>.approvals.jsonl` | No secret screen on these files | Read first; they can hold local paths and internal names |
| `preflight` | `prepare`: no. The review sends the packet and inputs to the selected reviewer providers; `qualify --yes-paid` makes paid calls | `prepare` runs no target code; `ready.mjs --exec`, used to make evidence, runs the target's own code | Packet header, plan record (`preflight/plans/` in the review config folder), review run folder | A screen hit stops the run; nothing is redacted | No: run folders hold transcripts and quoted source |
| `snaptrail` | No | `git`, read-only | `--out` paperwork and `snaptrail.json`, exports, snapshot manifests and link files (a plan link stores the plan path relative to the snapshot folder, which can show local folder names) | Known secret shapes are masked; the home folder shows as `~`, other absolute paths are kept | Read first; `snaptrail.json` and manifests list file paths |
| `verify` | No by itself; your commands can use the network | The spec's commands, with your own rights, no sandbox | `verify.json`, `verify.md`; copies of both sides only with `--keep-snapshots` | Output excerpts are screened, not guaranteed clean | `verify.md`, `verify.json` after reading; never kept snapshots |
| `logtop` | No | `git`, read-only (`--repo`) | `--out` and `--md` files (overwritten without asking) | No original log text; limits in the [logtop README](plugins/skillarray/skills/logtop/README.md) | Made for sharing; check the limits first |
| `reader-fit` | No beyond the host | Comment cleanup only: `git diff`, `git ls-files`, an optional Python check | Edits comments when asked; the check script goes in a temporary folder | Instructions to the model only, not enforced by code | Check the draft before you send it |
