# SkillArray Logtop (prototype, step 1)

Reads log files, digests what went wrong, and lists git commits that may have
caused each error. It is deterministic: no model calls, no network, no
dependencies (Node 22+). A later step hands the digest to a SkillArray review.

## What it does

1. Streams each log line by line (a 1 GB file is never loaded whole).
2. Finds error records: `ERROR/FATAL/CRITICAL/WARN` levels, Python `Traceback`,
   Node `Error:` + `    at ` frames, Java exceptions + `Caused by:` frames.
3. Groups repeats into signatures (numbers, ids, quoted text, IPs, emails, hosts
   and deep paths become placeholders). A stack trace stays with its error.
4. With `--repo`, ranks up to 5 candidate commits per signature.

## CLI

```
node logtop/digest.mjs --log app.log [--log other.log] --out digest.json \
  [--md digest.md] [--repo <git repo> [--since <ISO time or commit>]] \
  [--max-signatures 200] [--max-sample-lines 20] [--year 2025] [--no-mask]
```

Exit 0 ok, 1 runtime error (unreadable log, a directory as `--log`, not a git repo, bad
`--since`), 2 bad arguments. `--since`: full ISO time (no zone = UTC), a date, or a git ref.

## Output (`logtop-digest/1`)

- `logs[]`: file (masked basename), lines, records, no-timestamp and truncated lines.
- `warnings[]`: `line-truncated` (lines cut at 2000 chars), `unknown-zone` (e.g. CET).
- `totals`, `options`, `masking` (`enabled`, per-kind counts, `total`).
- `truncation`: `max_signatures`, `max_sample_lines`, `dropped_signatures`
  (lower bound when the tracker is full), `dropped_occurrences`, `sample_lines_omitted`.
- `signatures[]` (FATAL first, then by count): `id`, `level`, `message`
  (normalised), `count`, `first_seen`, `last_seen`, `no_timestamp_count`, `sample`,
  `sample_truncated_lines`, `frames[]` (file, line, function), `source_files`,
  `functions`, `logs`, and with `--repo` `candidates[]`.
- `candidate`: `sha`, `author_time`, `subject`, `matched_files`, `reason`.
- `correlation` (with `--repo`): window `since`/`until`, `commits_considered`, `note`.

## Correlation rules

Window: `--since` (an ISO time or a commit) or 7 days before the earliest
first_seen, up to the latest last_seen. Git filters on committer time. Order:

1. `file-in-stack`: the commit touched a file from the stack frames (path suffix match;
   a bare name that matches several files in one commit is `file-in-stack-weak`).
2. `file-in-message`: it touched a file whose name appears in the error text.
3. `time-only`: committed in the 24 h before first_seen.

Frames from `site-packages`, `node_modules`, `/lib/python`, `node:` internals and the
JDK (`java.*`, `javax.*`, `sun.*`, `jdk.*`) never match. Commits after first_seen come
last, reason suffixed `-after-first-seen`. Windows-style paths match ignoring case. A folder that is not a git repository is an error.

## Privacy

IPv4, IPv6, MAC, email and FQDN-looking hostnames are masked in every output
text by default (`<masked:ipv4>` and so on) with counts. `--no-mask` turns it off.
Masking is pattern based, so names, tokens and ids in free text can remain:
review the digest before sharing it. Fixtures are synthetic (`example.com`,
`192.0.2.x`, `2001:db8::`). No real logs in git.

## Limits

- Signatures keep the first 200 seen (configurable); later new ones are only counted.
- Samples come from the first occurrence: first lines, an "omitted" marker, last 5 lines.
  Output lines are cut at 500 characters (after masking).
- Timestamps must start the line. No zone means UTC; `CET` or a spaced `+0200` is
  read as UTC and reported as `unknown-zone`. Syslog lines have no year: `--year`
  or the file's modified year is used.
- A bare exception line with no blank line before it joins the previous record.

## Feeding a SkillArray review (later step)

The digest plus the diffs of the top candidates (`git show <sha>`) become the
review target. Two reviewers judge each signature independently: which candidate
is the cause (or none), and whether the proposed fix is right. This tool only
narrows the search; it does not decide cause.
Tests: `node --test logtop/tests/*.test.mjs`
