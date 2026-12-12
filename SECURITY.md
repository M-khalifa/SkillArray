# Security policy

## Reporting a vulnerability

Report security issues privately through GitHub Security Advisories for this
repository. Do not open a public issue containing credentials, private source,
review transcripts, or exploit details.

Include the affected skill and version, impact, reproduction steps, and any
suggested mitigation. Security reports will be acknowledged and assessed before
public disclosure.

## Data boundaries

`cross-review` sends reviewed material to every selected reviewer provider
(Anthropic and OpenAI). Confirm the resolved provider pair before dispatch and use it only for material authorized for all of them.
`pair-review` sends reviewed material to Anthropic only. Both skills can
execute commands from the reviewed repository (e.g. running its test suite)
as part of the review — a separate trust boundary from sending text to a
model provider; do not run either skill against an untrusted repository
without reviewing what commands it may execute.

## Execution policy and sandboxing

**Warning:** `--exec` runs the target's own code on this machine: for a repository you do not trust, run it inside a VM or container, or leave out `--exec` and give test output as evidence. The environment is filtered but there is no OS sandbox.

Neither skill sandboxes beyond what the underlying provider CLI or harness
guarantees.

- **`cross-review` on codex**: defaults to `--sandbox read-only`, a real
  CLI-enforced sandbox (`workspace-write`/`danger-full-access` are opt-in).
- **A Claude CLI seat**: runs against a disposable git worktree snapshot of the target, which stops writes
  through its file tools from reaching the real target but doesn't block its shell, network access or reads
  outside the worktree; `touchedFiles` in its result.json is the check for the target only. It does not
  see shell writes into the run folder (review rules copy, Phase 1 originals, report notes).
- **Codex host with a Claude CLI seat**: the setup adds `~/.claude/projects` as a writable root of the
  Codex sandbox so the Claude seat can resume. Any command in that sandbox can then change saved Claude
  sessions of every project; allow it only for trusted targets.
- **`pair-review`**: both seats are Claude Code subagents, not spawned
  processes — whatever the harness enforces on a subagent applies; this
  skill adds nothing on top.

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

`pair-review` has no dispatcher process — its seats inherit whatever
environment the harness subagent mechanism already provides.

## execution_policy

There's no unified `execution_policy: never|ask|allow` setting spanning
both dispatchers and `pair-review` yet. `--sandbox read-only` and the snapshot worktree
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
