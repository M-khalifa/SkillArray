<p align="center">
  <img src="docs/assets/skillarray-hero.svg" alt="SkillArray: two AI reviewers check each other blind, and a fresh auditor decides" width="100%">
</p>

<p align="center">
  <img alt="version 1.3.0" src="https://img.shields.io/badge/version-1.3.0-0d7c86">
  <img alt="license MIT" src="https://img.shields.io/badge/license-MIT-0d7c86">
  <img alt="Node.js 22+" src="https://img.shields.io/badge/node-22%2B-0d7c86">
  <img alt="hosts: Claude Code and Codex" src="https://img.shields.io/badge/hosts-Claude%20Code%20%7C%20Codex-0d7c86">
</p>

**One AI reviewer misses things and sounds sure anyway. Two independent reviewers each raise findings the other does not.** In 160 reviews
of my own work (counted on 31 October 2026), the final check confirmed 2,135 findings. Of those, 28% were raised only by the
OpenAI reviewer and 43% only by the Claude reviewer. One Claude model ran every final check, so it may favour Claude's findings.
Whether the exchange and the final check add value beyond two independent reviews has not been measured yet.

SkillArray is three Claude Code and Codex plugins. Two of them (`cross-review` and `pair-review`) review your code, design
documents or other documents with two AI models instead of one; the third (`skillarray`) adds `/blueprint`, `/preflight`,
`/snaptrail`, `/skillarray:verify`, `/logtop` and `/reader-fit` around those reviews. Each model reviews on its own. Then, by default for code, each one sees the other's findings, with names removed, and has
to accept them or prove them wrong with evidence (for a design or document, ask for an adversarial review). A fresh session that never saw who wrote what makes the final call.

<p align="center">
  <img src="docs/assets/skillarray-demo.svg" alt="Animation of one review: one model alone agrees with itself; two models review alone, cross-check each other blind, a fresh auditor confirms or refutes each finding, and you get a ranked report" width="432">
</p>

## Why I built it

I use Claude Code for most of my work: code, design documents, websites. I started asking it to review that work too. The
reviews were useful, but one model reviewing a change tends to agree with itself, and it states a guess with the same
confidence as something it actually checked.

So I set up two reviewers and made them check each other. The figures at the top come from 160 of those cross-reviews,
each with a Claude reviewer and an OpenAI reviewer.

## Three plugins

| Plugin | What it is | Reviewers | Modes |
|---|---|---|---|
| `cross-review` | `/cross-review` | Two vendors (a Claude and a Codex reviewer, the default), or two distinct models of one vendor | Adversarial (default), or lite per run (no exchange) |
| `pair-review` | `/pair-review` (deprecated, still works) | Two models of one vendor: two Claude models, or two OpenAI models through Codex | Collaborate (default), adversarial, or none (no exchange) |
| `skillarray` | `/blueprint`, `/preflight`, `/snaptrail`, `/verify` (Claude Code: `/skillarray:verify`), `/logtop`, `/reader-fit` | None of its own; `/preflight` uses the reviewers of `cross-review` or `pair-review` | n/a |

Both review plugins end with the same fresh audit and the same report. For high-stakes work, prefer `cross-review`: two
models of one vendor can share a blind spot.

## Quick start (Claude Code)

You need Node.js 22 or newer. Start with `cross-review`: it pairs a Claude reviewer with an OpenAI reviewer, so it needs the
[Codex CLI](https://github.com/openai/codex), installed and signed in. Without it, pick two different Claude models in `/cross-review setup`;
the deprecated `pair-review` also still works and needs nothing but Claude Code.

1. Add the marketplace and install `cross-review` (and `pair-review` if you have no Codex CLI):

   ```text
   /plugin marketplace add M-khalifa/SkillArray
   /plugin install cross-review@skillarray
   /plugin install pair-review@skillarray
   ```

   Add `/plugin install skillarray@skillarray` for `/blueprint` (design to plan), `/preflight` (plan review),
   `/snaptrail` (change paperwork), `/skillarray:verify` (replay a review's reproducers before and after a fix; Claude Code has its own `/verify`, so this one is `/skillarray:verify`) and `/logtop`
   (log error digest). `/reader-fit` (write or clean up text for its reader) is in the same install and needs no engine. `/blueprint`, `/snaptrail`, `/skillarray:verify` and `/logtop` work from that one install: it carries its own copy of the
   engine scripts. `/preflight` prepares and checks the plan packet from that install too, but running the
   two-reviewer review (Phase 1 onward) needs `cross-review` or `pair-review` installed as well. Claude Code may show its skills as `/skillarray:preflight` and so on. See
   [what each plugin gives](#what-each-plugin-gives).

   Then turn on auto-update once, so new versions arrive by themselves: `/plugin`, Marketplaces, skillarray, Enable
   auto-update. Claude Code leaves it off for this marketplace; see [updates](#updates) below for the settings-file way.

2. Pick the models each reviewer uses:

   ```text
   /cross-review setup
   /pair-review setup
   ```

   `/cross-review config` and `/pair-review config` show the current choice. Run setup again anytime to change it.

3. Run a review:

   ```text
   /cross-review -- review the changes in this branch
   /pair-review adversarial -- check this design doc against the ticket
   ```

   Both skills start only when you name them (`/cross-review` here, `$cross-review` on Codex). A plain request such as "please review x.js" does not start them. This is not a spending boundary: a named start can still spend what the review costs. With this setting Claude Code does not preload the skills into subagents, and a session-scoped scheduled task whose prompt is the skill will not start it: automation must type the explicit command (`/cross-review ...`). On Codex, `allow_implicit_invocation: false` in each skill's `agents/openai.yaml` is not yet tested on a live Codex host; if `$cross-review` stops working, remove that file (it holds only this setting) and type the skill name in lower case.

#### First run of `/preflight`

`/preflight` prepares the plan packet alone, but its review (Phase 1 onward) runs on reviewer seats, so do this once:

1. Install `cross-review` (or `pair-review`) next to `skillarray`: `/plugin install cross-review@skillarray`. It must be
   the same major.minor version as `skillarray` or newer; an older one is refused and its version is named.
2. Run `/cross-review setup` (or `/pair-review setup`) and pick the models.
3. Qualify each seat: in `/preflight`, ask to qualify the seats. It finds the script
   (`<skillarray plugin folder>/engine/scripts/preflight.mjs`) and runs
   `node <that path> qualify --route cross --runtime claude --yes-paid --model <model>`. Use `--dry-run` first: it uses fake
   seats and costs nothing. This step is separate and paid: it makes real seat calls, 25 for a Claude seat and 7 for a
   Codex seat, and `--yes-paid` is required. `--ttl-days` sets how long the result is kept.
4. Choose how each seat runs: a native agent of the host (the default for the host's own vendor) or the vendor CLI
   (`review-config seats --transport native|cli`). A Claude seat on Codex always uses the Claude CLI.

### Updates

To get new versions automatically, turn on auto-update once: `/plugin`, Marketplaces, skillarray, Enable auto-update
(Claude Code leaves it off for marketplaces outside Anthropic's own). There is no command for it. To set it without the
menu, for example from a setup script, add `"autoUpdate": true` to the skillarray entry in `~/.claude/settings.json`:

```json
{
  "extraKnownMarketplaces": {
    "skillarray": {
      "source": { "source": "github", "repo": "M-khalifa/SkillArray" },
      "autoUpdate": true
    }
  }
}
```

Keep any other keys and marketplaces already in that file. Claude Code then checks for a new version up to ten minutes
after your first message in a session, and the new version loads after `/reload-plugins` or at the next start.
`DISABLE_UPDATES=1`, `DISABLE_AUTOUPDATER=1` or `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` turn auto-update off unless
`FORCE_AUTOUPDATE_PLUGINS=1` is also set. A review report also ends with a one-line notice when the local marketplace copy
holds a newer version than the one that ran; nothing is fetched from the network for it.

To update by hand in a session: `/plugin`, Marketplaces, skillarray, Update marketplace (it also updates every installed
plugin), then `/reload-plugins`. When the marketplace is already up to date, update each plugin: `/plugin manage`,
pair-review (then cross-review, then skillarray), Update now. From a shell: `claude plugin marketplace update skillarray`, then
`claude plugin update pair-review@skillarray`, `claude plugin update cross-review@skillarray` and
`claude plugin update skillarray@skillarray`. While two builds carry
the same version number, the updater may not see a change; then uninstall and install again.

If it catches something for you, a star on this repository helps others find it.

### What each plugin gives

| Plugin | Gives you | Needs another plugin? | Claude Code | Codex |
|---|---|---|---|---|
| `skillarray` | `/blueprint`, `/preflight`, `/snaptrail`, `/verify` (Claude Code: `/skillarray:verify`; Codex: `$verify`), `/logtop`, `/reader-fit` | Only for the `/preflight` review itself (Phase 1 onward needs `cross-review` or `pair-review`). The engine scripts are bundled in the plugin and checked against a manifest before use. | `/plugin install skillarray@skillarray` | `codex plugin add skillarray@skillarray` |
| `cross-review` | `/cross-review`: a Claude reviewer and an OpenAI reviewer (needs the Codex CLI) | No | `/plugin install cross-review@skillarray` | `codex plugin add cross-review@skillarray` |
| `pair-review` | `/pair-review`: two models from one vendor | No | `/plugin install pair-review@skillarray` | `codex plugin add pair-review@skillarray` |

- `skillarray` works from its own install. `/preflight` also needs reviewer seats set up and qualified (`/cross-review setup`
  or `/pair-review setup`) before it can run the two-reviewer review; the other skills need no reviewer.
- Plugin install versus copying skill folders: a plugin install brings the whole plugin folder, including the bundled engine
  and the locator script that the skillarray skills call. Copying a skill folder by hand (the Codex section below) works for
  `cross-review` and `pair-review`, which are self-contained skills. Do not copy a skillarray skill folder alone: it would
  lack the plugin's `scripts/` and `engine/`. Use the plugin.
- `SKILLARRAY_ENGINE_DIR` points at another engine folder. It is for development: it is not checked against the bundled
  `MANIFEST.json` and warns on every run. If the bundled engine is missing, a `cross-review` or `pair-review` engine is
  used instead only when it is the same major.minor version or newer, with a warning.
- The bundled engine is generated from the shared review files in this repository (`node scripts/build-packages.mjs`;
  `--check` fails when it is out of date).

## Which skill at each step

Commands are the Claude Code forms; on Codex use `$name`. `review-run` means `node <review skill folder>/scripts/review-run.mjs`;
the review skill runs it for you when you ask. Skip the steps a small change does not need.

| Step | Run | Needs plugin | Writes | Next | Stop when |
|---|---|---|---|---|---|
| Design | `/blueprint design -- <brief>` | `skillarray` | `design.md`, `questions.md` | The owner approves the design | The design is not approved |
| Plan | `/blueprint plan -- <design file>` | `skillarray` | Plan, `blueprint-run/` | Plan review | A `BLOCKING` question is open, or check errors remain after 3 fix rounds |
| Plan review | `/preflight change -- <plan>` (or `implementation`, `migration`, `recovery`) | `skillarray` and `cross-review` or `pair-review` | Packet, review run folder | A person approves; or `/blueprint revise`, then `/preflight recheck` | The plan is not approved |
| Change | You or a coding agent | none | The change (keep the state before it) | Code review | A change step fails |
| Review | `/cross-review -- <what>` (or `/pair-review`) | that plugin | Run folder: report, `findings.json` | Pick the findings to fix | There is nothing to fix |
| Fix tasks | `review-run fix-tasks --run-dir <run> --out <dir>` | review plugin | `F<n>.md`; `verify-spec.json` when findings name a reproducer | Fix, then replay | No Fix now finding is open |
| Replay | `/skillarray:verify run --spec <spec> --before <dir or ref> --after <dir or ref> --out <new dir>` | `skillarray` | `verify.json`, `verify.md` | Record outcomes, or the next row | A command in the spec is one you would not run yourself |
| Failed replay (still failing, regressed or inconclusive) | Fix again, then the replay command with a new `--out` | `skillarray` | A new `verify.json`, `verify.md` | Record outcomes once it passes (exit 0) | A case stays `inconclusive` and you cannot remove the cause: it is not fixed |
| Outcome | `review-run outcome --run-dir <run> F1=fixed ...` | review plugin | `phase3/report-notes.md` | Paperwork | A finding still needs the author's decision |
| Paperwork | `/snaptrail report --run-dir <run> --out <dir>` | `skillarray` | Commit message, PR text, work-item comment, before/after table, `snaptrail.json` | You fill the `FILL:` lines and commit | A `FILL:` line is left: do not commit it |

A replay reruns only the listed reproducers and regression checks. It does not look for new defects. For an independent
check of the fix, run a review again.

## How a review works

<p align="center">
  <img src="docs/assets/skillarray-pipeline.svg" alt="Reviewer A and reviewer B review alone, cross-examine each other blind, then a fresh auditor re-checks every finding" width="100%">
</p>

1. **Alone.** Both reviewers read the same frozen snapshot and write their own findings. Neither sees the other.
2. **Blind cross-examination.** Each reviewer gets the other's findings with the model names removed. It accepts each one,
   or refutes it with a command and its output, or the exact lines.
3. **Final call.** A fresh auditor re-checks every finding, also the ones both reviewers agreed on, because agreement is
   not proof.

A run takes 20 to 30 minutes for a medium change. You get a report and a `findings.json`. Each finding has a severity, the
evidence behind it, what the other reviewer said about it, and whether the auditor confirmed it.

<p align="center">
  <img src="docs/assets/skillarray-report.svg" alt="Example report: 15 confirmed findings, critical 1, high 3, medium 6, low 5; 2 claims withdrawn" width="100%">
</p>

This is one real finding from a review of this repository's own code:

```text
F1  HIGH  confirmed by both reviewers, verified by the auditor
A packet path like "<run-dir> 2\..\run\..." passed the run-directory guard,
so the auditor could have been pointed at files it must not read.
Fix: refuse any run-directory name followed by a space.
```

## Compared with similar tools

Other open-source tools also put a second model on Claude's work, for example
[agent-peer-review](https://github.com/jcputney/agent-peer-review) (a Claude Code plugin in which Codex checks Claude's
work) and [multi_mcp](https://github.com/religa/multi_mcp) (an MCP server for multi-model chat, code review and analysis).
What SkillArray does, whichever you pick:

- Both reviewers work alone first, on the same frozen snapshot, so neither copies the other.
- The cross-examination is blind: each reviewer sees the other's findings without model names. It runs by default when the
  review includes code; for a design or document, ask for an adversarial review (`review-config seats --exchange on`).
- A reviewer can only reject a finding with evidence: a command and its output, or the exact lines.
- A fresh auditor re-checks every finding, including the ones both reviewers agreed on.
- Two vendors, or two models of one vendor (`cross-review`; the deprecated `pair-review` does one vendor only), with the same report and `findings.json`.

## How it has been used so far

- Real work: code changes across several repositories, design documents and website content. The largest single run
  covered 14 targets.
- More than 60 complete reviews with a final audit by 31 October 2026, most of them run by separate sessions that reported back what broke, what was
  slow and what it cost in tokens. I fixed what they found.
- The skills reviewed their own code before this release, on Windows, Linux and macOS: earlier rounds on Windows, seven
  rounds on Linux and two on macOS, and the test suites passed on all three. Every finding was fixed, or recorded in the
  CHANGELOG.

[CHANGELOG.md](CHANGELOG.md) lists what changed in each version.

## Things to know before you run it

- What you review is sent to the model providers you picked, under their terms. Reviewers can also run commands from the
  repository they are checking. Read [SECURITY.md](SECURITY.md) first if that matters for your code.
- The two reviewers never see each other's model names, but writing style can still give a hint. The scripts catch
  explicit leaks; they cannot catch style.
- There is no protection against prompt injection hidden in the reviewed material.
- A review uses millions of tokens, mostly cached reads, and a large codebase uses more. The manifest of each run records
  every seat's usage, so you can see what a review cost.
- A first benchmark (15 small programs, 33 planted bugs) found all 33 with a Claude reviewer alone, an OpenAI reviewer alone and the full review, after matching by hand. So it shows no advantage over a single reviewer yet; the cases were too easy. In that run the final check saw the reviewers' exchange and used the same model as one reviewer. The `bench/` folder holds the tools; harder cases come next.

<details>
<summary><b>Install on Codex (Windows, macOS, Linux)</b></summary>

Install or update the Codex CLI and sign in:

```bash
npm install -g @openai/codex@latest
codex --version
codex login
```

An OpenAI pair uses Codex's native agents. A Claude seat, auditor, or verifier also needs an installed, authenticated
Claude Code CLI. Installing a CLI does not enable a route that this skill marks unsupported.

The quickest way is the plugin marketplace (tested with Codex CLI 0.165.0 on Windows):

```bash
codex plugin marketplace add M-khalifa/SkillArray
codex plugin add cross-review@skillarray
codex plugin add pair-review@skillarray
codex plugin add skillarray@skillarray
```

`skillarray` holds `$blueprint`, `$preflight`, `$snaptrail`, `$verify`, `$logtop` and `$reader-fit`. Its engine scripts are bundled inside
the plugin, so `$blueprint`, `$snaptrail`, `$verify` and `$logtop` need no other plugin. `$preflight` prepares and checks the
plan packet from that install too, but its two-reviewer review (Phase 1 onward) needs `cross-review` or `pair-review`
installed as well, with seats set up and qualified (see the first run of `/preflight`, above). Install `cross-review` and
`pair-review` also when you want `/cross-review` and `/pair-review` themselves. See
[what each plugin gives](#what-each-plugin-gives).

`codex plugin list` then shows each installed plugin as installed and enabled. Codex has no auto-update setting for this
marketplace. To update, run `codex plugin marketplace upgrade skillarray` (every plugin loads from that marketplace copy),
then start a new Codex session. Or copy the review skill folders yourself (only `cross-review` and `pair-review` can be
copied this way; use the plugin for `skillarray`):

Codex reads skills from `.agents/skills` in the repository, or from `~/.agents/skills` for every project. Copy each complete
skill folder, including its `scripts` and `references` directories. See
[OpenAI's skill documentation](https://learn.chatgpt.com/docs/build-skills).

macOS and Linux:

```bash
git clone https://github.com/M-khalifa/SkillArray.git
mkdir -p ~/.agents/skills
cp -r SkillArray/plugins/cross-review/skills/cross-review ~/.agents/skills/
cp -r SkillArray/plugins/pair-review/skills/pair-review ~/.agents/skills/
```

Windows (PowerShell):

```powershell
git clone https://github.com/M-khalifa/SkillArray.git
New-Item -ItemType Directory -Force "$HOME\.agents\skills" | Out-Null
Copy-Item -Recurse -Force SkillArray\plugins\cross-review\skills\cross-review "$HOME\.agents\skills\"
Copy-Item -Recurse -Force SkillArray\plugins\pair-review\skills\pair-review "$HOME\.agents\skills\"
```

To update, pull the repository and replace each installed skill folder with a fresh copy. Back up any local customization
first. Merging over an older copy leaves deleted files behind, including old test fixtures named `SKILL.md` that Codex can
mistake for skills. Codex detects skill changes automatically; restart it if a skill does not show up.

Start `codex` one level above the folder you want reviewed (the review's run folder must be inside the folder Codex starts in;
keep the target there too), then call a skill with `$` (or pick it from `/skills`):

```text
$cross-review setup
$cross-review -- review the changes on this branch against main
$pair-review -- review docs/design.md for gaps and wrong claims
```

On a Codex host the routes are still a trial (see Hosts below). A pair of two native OpenAI models has completed two short
runs, and a cross-review with a Claude CLI seat has completed two: one on a small target, one on this repository's own changes.
Tested on Windows only. For cross-review, start Codex with
Claude's session folder writable, or the Claude seat cannot be resumed (tested on Windows):

```powershell
codex --sandbox workspace-write --add-dir "$HOME\.claude\projects"
```

On Windows, git inside the Codex sandbox refuses a repository the sandbox account does not own, such as one you cloned
yourself; each skill's `references/hosts/codex.md` shows how to trust it for the review only. Claude Code is the host I
test on most.

</details>

<details>
<summary><b>Hosts and supported routes</b></summary>

Support is decided per actor (host, runtime, transport), not per host (`scripts/host-support.mjs`): supported, trial (needs
`ready.mjs --allow-trial`, recorded in `run.json` and the manifest) or unsupported (refused, no override). Claude Code:
everything is supported. Codex host: native OpenAI agents (pair-review, and cross-review's seat B) and a single-call Claude CLI auditor
are trial routes; a Claude CLI seat is a trial only after `ready.mjs --probe-claude-session --yes-paid` proves its session survives
(Claude saves its session in `~/.claude/projects`, which the Codex sandbox can write only when you add that folder as a
writable root; see each skill's `references/hosts/codex.md`); a nested Codex CLI seat is unsupported. The skill picks
the host from the tools it has, in this order, and `ready.mjs --host` records the choice.

| Order | Condition | Host |
|---|---|---|
| 1 | A valid `--host` value that does not contradict a tool family that is present | that value |
| 2 | Both a Claude Code and a Codex agent tool family are present | ambiguous: asks you |
| 3 | An agent-spawn tool and `SendMessage` | `claude-code` |
| 4 | The Codex agent tool family (its tool names are not observed: pass `--host codex`) | `codex` |
| 5 | None of the above | ambiguous: asks you |

Environment markers such as `CODEX_THREAD_ID` and `CLAUDECODE` are hints only. On Claude Code, seat A runs as a native agent
by default and a Codex seat uses `codex-dispatch.mjs`. On a Codex host, an OpenAI pair uses native agents, while Claude
actors use `claude-dispatch.mjs`. A nested Codex CLI seat is unsupported on that host, so a passing Claude session probe
alone does not make a cross-review configuration usable: every actor must pass the support checks. Each skill's
`references/hosts/` folder has one file per host.

**Codex sandbox.** Codex command and network access depend on the active sandbox and permission configuration. In the
Windows setup tested here, two things stopped a Claude CLI seat. The sandbox could not write `~/.claude/projects`, so
Claude lost its session and the Phase 2 resume failed. And inside the sandbox Claude Code refused every file write of
the seat as "a sensitive file". With `~/.claude/projects` added as a writable root (`--add-dir`), and the Claude seat
answering in its final message while the dispatcher writes the file, a full cross-review completed on 2026-11-01.
the ready check confirms that folder before the paid session probe. Earlier attempts through `codex exec` were also killed with
the Codex turn or failed on `--detach` (WMI access denied); the dispatchers now fall back to a plain detached process.
These routes stay a trial until more runs on real targets pass. The skill never requests escalation, never sets a wider
sandbox itself, and never bypasses a permission check. Details: each skill's `references/hosts/codex.md`.

Before assigning a Codex CLI seat from Claude Code, check that it can actually read the target. From the target repository,
run:

```text
codex exec --sandbox read-only --json "Run git status --short and read the first line of README.md. Report the command results."
```

Use an existing target file if the repository has no `README.md`. Check the JSON events for successful command execution and
file contents. A green `codex doctor` row, a passing ready check, or a final "No findings" response does not prove the
reviewer read any files.

On a Codex host, cross-review's seat B runs as a native Codex agent, a trial route; its Codex CLI route is unsupported, and a
passing Claude session probe does not override that. A Claude pair on a Codex host is a trial only when the session probe
passes. The native OpenAI pair-review has completed two short runs, and cross-review two (2026-11-01, one of them on a real target;
Windows). See
each skill's `references/hosts/codex.md`.

</details>

<details>
<summary><b>Repository layout and checks</b></summary>

```text
SkillArray/
|-- plugins/skillarray/skills/                  the /blueprint, /preflight, /snaptrail, /verify, /logtop and /reader-fit skills
|-- plugins/skillarray/engine/                  generated copy of the shared engine (node scripts/build-packages.mjs)
|-- plugins/cross-review/skills/cross-review/   the cross-review skill
|-- plugins/pair-review/skills/pair-review/    the pair-review skill
|-- bench/                                 benchmark tooling (not installed)
|-- docs/                                  design notes and the images on this page
`-- scripts/                               repository checks
```

Each review skill installs on its own. The two share some scripts and reference files, and the repository check makes sure
those copies stay identical.

The checks need Node.js 22 or 24:

```text
node scripts/release-check.mjs
```

That runs everything in order and stops at the first failure: file checks, the shared-file comparison, the install check
and its tests, both skills' test suites and the benchmark tests. The install check (`node scripts/install-check.mjs`) copies
each skill into a scratch Claude Code layout (`.claude/skills`) and a scratch Codex layout (`.agents/skills`) and checks the
copies. `--release` also refuses uncommitted changes and tests each skill from a clean copy. Before a documentation change,
`node scripts/compare-baseline.mjs --base <rev>` checks that the briefs of an earlier revision still build byte for byte and
that every documented rule is still present. CI runs the review skills on Windows, Linux and macOS.

</details>

## License

MIT. See [LICENSE](LICENSE).
