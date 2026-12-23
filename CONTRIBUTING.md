# Contributing to SkillArray

Keep changes focused and preserve each skill's standalone installation.

## Where does my idea go?

| The idea | Where it goes |
|---|---|
| A fix for a bug or a confusing message, a missing test | A pull request. The project does not collect bug, security or field reports ([SECURITY.md](SECURITY.md#reporting)) |
| A small option, off by default | A pull request |
| A change to the review protocol, the severity rules or the audit | A pull request that explains why: the maintainer decides |
| A new reviewer runtime, a web interface, a hosted service | Your own repository |

[`.github/maintainer/MAINTAINER.md`](.github/maintainer/MAINTAINER.md) has the merge rules every pull request is
reviewed against.

## Development requirements

- Node.js 22 or 24
- Claude Code for local plugin-manifest validation
- Codex CLI only for live `cross-review` verification

## Before submitting a change

1. Run `node scripts/validate-repository.mjs` from the repository root.
2. Run `node scripts/validate-package.mjs` and `node --test` from each changed
   review-skill directory.
3. Run `claude plugin validate .` and validate each plugin directory when the
   plugin or marketplace layout changes.
4. Update the documentation and, when behavior changes, add one line to the root `CHANGELOG.md` and copy that
   file over each skill's `CHANGELOG.md` copy (`cross-review`, `pair-review`, `logtop`). Leave the version alone: the
   maintainer bumps it at release.

`cross-review` is the source copy. Scripts, tests and shared references bundled in
`pair-review` must remain identical: edit `cross-review` only, then run
`node scripts/build-packages.mjs`, which writes them into `pair-review` and
rebuilds the engine under `plugins/skillarray`. The two `SKILL.md` files, the
host files and the phase 1 and 2 references differ by skill: edit each by hand.

Do not commit credentials, review transcripts, generated findings, result
files, or local model preferences.

Keep commit and pull request attribution with the human contributors. Do not add
Claude Code or other AI tools as co-authors. The project's `.claude/settings.json`
disables Claude Code's automatic commit and pull request attribution.
