# SnapTrail

SnapTrail records a change that was reviewed with SkillArray and writes its paperwork. Two subcommands, no network, no paid calls:

- `node snaptrail.mjs capture --run-dir <dir> --out <dir>`: writes only `snaptrail.json`.
- `node snaptrail.mjs report --run-dir <dir> --out <dir>`: writes the four paperwork files and `snaptrail.json`.

No subcommand or an unknown one exits 2 with the usage text. `--help` works with or without a subcommand.

## What it writes

Into the `--out` folder, never over an existing file (`capture` checks only `snaptrail.json`). `report` writes all five files below, `capture` only the last:

- `commit-message.txt`: the owner's commit format. Files come from `git diff --numstat -z` (base to working tree, renames and non-ASCII names intact) plus untracked files, changes from the findings the report groups as fixed (a withdrawn or refuted finding never counts), the test line from the PreFlight evidence file.
- `pr.md`: title, Root cause, Fix summary, Testing evidence, Files changed (with the diff range, `base..working tree`, and the HEAD commit), Review, Caveats, Work item.
  Caveats are read from the report model: NOT FINAL or stale manifest, open blockers, ticket verdicts, fixes not re-reviewed.
- `ado-comment.md`: a short work-item comment with link placeholders and the same caveats.
- `before-after.md`: one row per fixed finding (file:line, the reviewer's failure text, the fix and test evidence).
- `snaptrail.json`: schema `skillarray-snaptrail/1`, run folder, repo, base, `head` (`working tree`), `headCommit`, the range, and the existing source file of every field. Paths under the home folder are written with `~`.

## Inputs

`--run-dir` (required), `--evidence` (PreFlight `--out` JSON), `--repo` with `--base`, `--ticket`, `--component`, `--type`.

## Rules

- Every fact comes from a source file. Anything not found becomes a `FILL:` line plus a warning on stderr, exit 0.
- A missing run folder or an unreadable required file exits 2.
- The review attribution line is copied exactly as the report prints it.
- Every input string is flattened to one line, so no text can start a commit-message line (for example a `Co-Authored-By` line).
- Titles longer than 100 characters are cut at a word boundary with `...`.
- Secrets are masked as `<redacted>`: `NAME=value` words in front of a command, and token shapes (`sk-`, `ghp_`, `xox`, `AKIA`, `Bearer`, long values after `key|token|secret|password=`).
- File paths show relative to `--repo` or the run's target folder, else the home folder as `~`.
- Markdown outputs escape `<` as `&lt;`, use a longer backtick fence for code that holds backticks, and escape `\` before `|` in table cells.
- A file:line whose path has spaces is rebuilt from the evidence text only when the file exists under the repo or target (or the path is quoted); otherwise the text before the first space is lost, a limit of the shared location parser in `build-report.mjs`.

## What it never does

- Never commits, pushes, or runs the tests itself.
- Never adds a `Co-Authored-By` line.
- Never copies environment values or the run's private folders (`phase3-private`, `replaced/`).
- Never overwrites a file, and never invents a number, name or link.
- Never leaves a partial result: files are written to a folder beside `--out` and moved in; on a failure what was moved is removed.
- Prints a warning on stderr when the review run is NOT FINAL.

## Reading records back

Four read-only commands work on a folder of `snaptrail.json` records (found in `--dir` and up to 3 levels below it, links not followed, at most 5000 records, 5 MB each). A file that is not valid JSON or not schema `skillarray-snaptrail/1` is skipped with a warning; folders deeper than 3 levels and records past the cap give one warning each. Read errors print the error code, not the path. Exit 2 for a missing or unreadable `--dir`, a bad option, or an `export` target that exists.

- `history --dir <folder> [--oldest-first] [--limit N] [--ticket <id>] [--component <name>]`: one line per record: time the record file was written (UTC), ticket, component, type, review status, fixed count, file count, path relative to `--dir`. Newest first; `--oldest-first` is the timeline view.
- `compare --a <record or folder> --b <record or folder>`: review status, base, head commit, ticket, component, fixed ids added or dropped, finding outcome, severity and title changes (findings match by id, so use it for reruns of one change; a finding whose title changed under the same id is shown as "probably a different finding", and a missing or repeated id gives a warning and a finding count only), files added or dropped and line-count changes (`?` when a count is unknown), test lines. Names that differ only in case count as different files. Prints `no differences` when nothing moved.
- `changes --dir <folder> [--top N]`: files ranked by how many records changed them, with lines added and deleted (unknown counts, such as binary or untracked files, show as `+?` or `+5(+?)`); also the count of records with no file list.
- `export --dir <folder> --format csv|json|md --out <file>`: one row per record with fixed columns (path, recorded, ticket, component, type, review_status, base, head_commit, fixed, fixed_ids, files, tests). Never overwrites `--out`: it writes a staging file next to it and links it into place, or copies it with an exclusive create on drives without hard links. The CSV has no byte-order mark (in Excel use Data > From Text/CSV and pick UTF-8) and joins the `tests` list with `; `.

The `recorded` time is the record file's modified time, not a field in the record; copying, cloning or unzipping the records changes it and can change the order in `history`.

Privacy: every printed or exported string is flattened to one line, secrets are masked as `<redacted>`, and the home folder shows as `~`, exactly as in `report`. The run folder, `sources` and other free-form record fields are never printed or exported. CSV cells that start with `=`, `+`, `-` or `@` get a leading apostrophe. Only the record's own location is shown relative to `--dir`; file names and `base` inside a record are shown as recorded (home folder as `~`), so an absolute path outside the home folder stays visible, as in `report`.

## Ideas for v2

- Before/after state snapshots from PreFlight pre and post checks, so the "before" column shows measured state instead of the reviewer's text.
- `--postmortem` mode: paperwork for a change that shipped with a defect the review missed.
- `--status` mode: a one-screen view of which fields are still `FILL:`.
