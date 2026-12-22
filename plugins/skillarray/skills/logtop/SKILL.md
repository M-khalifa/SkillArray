---
name: logtop
description: >-
  Turns log files into a ranked digest of the errors that matter most, with
  candidate git commits for each. No model call, no network, no log text kept.
  Use for log digest, error ranking from logs, log triage, or /logtop.
argument-hint: "--log <file> [--log <file>...] [--repo <git repo>] -- <what to find out>"
license: MIT
compatibility: >-
  Requires Node.js 22+. Git is needed only for candidate commits (--repo).
metadata:
  version: 1.3.0
---

# Logtop

Logtop reads logs (Python, Node and Java traces, level lines, JSON, key=value, syslog, Apache/Nginx, `.gz`, `.zip`), groups
repeated errors into signatures, ranks them, finds bursts, quiet hosts and clock offsets, and with `--repo` lists up to
5 candidate commits per signature. Candidate commits are a short list for a reviewer, not a verdict on the cause.
Full design, output schema and limits: [README.md](README.md).

## Run

Stay in the user's working folder, so relative input and output paths mean what the user typed. Call the script by its
absolute path (`<skill dir>` is the folder holding this SKILL.md):

```text
node "<skill dir>/scripts/digest.mjs" --log app.log [--log other.log | --log <folder>] [--log-list list.txt] --out digest.json [--md digest.md] [--repo <git repo> [--since <ISO time or commit>]] [--baseline earlier-digest.json]
```

An existing `--out` or `--md` file is overwritten without asking; pick a new name to keep an earlier digest.
Patterns are ordered by severity first; within one severity, those seen only in logs with a 0-failure test summary go last.

Exit 0 ok, 1 runtime error, 2 bad arguments. Read `digest.md` (headline, worst pattern, one table, "where to look" per
pattern, and a Limits section; it needs `--md`) or `digest.json`, and report the top patterns, their bursts and candidate commits. Do not claim a cause the digest does not show.

## Privacy rules

- The digest holds no original log text: only templates of ordinary words (everything else becomes `<*>`), counts, times,
  levels, random per-run host pseudonyms and fixed codes. No log lines, file names, id lists, stack frames or commit subjects.
- To read a log line, open the log yourself; never paste raw lines into the digest or a review packet without the owner's say.
- It sends nothing anywhere. Do not add `--log` files you may not read.

## Tests

`node --test scripts/tests/<file>.test.mjs`, one file at a time.
