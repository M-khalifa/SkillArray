# SkillArray Logtop (prototype)

SkillArray Logtop reads log files and prints the errors that matter most, ranked, with
candidate commits for each one (not a verdict on the cause). It is deterministic: no model calls, no network,
no dependencies (Node 22+). It is a script inside SkillArray, not a standalone tool: there is
no `bin` entry, no npm or PyPI package and no separate repository. A later step hands the
digest to a SkillArray review.

## What it does

1. Streams each log line by line (a 1 GB file is never loaded whole), including `.gz` and `.zip` (log entries only).
2. Reads Python, Node and Java traces, plain level lines, JSON lines, key=value, syslog (3164, 5424),
   Apache/Nginx access and error logs (see Formats).
3. Groups repeats into signatures. A signature's message is a template of ordinary words; everything else
   becomes `<*>` (see Privacy). A stack trace stays with its error.
4. Ranks signatures: severity, hosts hit, rarity against the baseline, first seen (see Ranking).
5. Finds bursts and compares them with the quiet time before; lists hosts hit, quiet hosts,
   clock offsets between files and the number of ids affected; compares with an earlier run.
6. Writes no original log text: templates, counts, times, levels, random host pseudonyms and fixed codes only (see Privacy).
7. With `--repo`, lists up to 5 candidate commits per signature.

## What it does not do

- It does not decide the cause. Candidate commits are a short list for a reviewer.
- It does not call a model or send data anywhere. It does not show log lines: to read a line, open the log.
- It does not read Windows event logs, binary formats, or multi-line records other than the
  traces listed above. Lines with no timestamp cannot be placed in time.
- It does not learn formats per file, merge near-identical messages, or write CSV id lists.
- It is not a viewer or a live tail; it digests finished files.
- No claim is made that it matches AMD's log engine on every feature; it was built from the
  gaps listed in proposal 016 and tested on synthetic logs only.

## Usage

```
node scripts/digest.mjs --log <file or folder> [--log ...] [--log-list <file>] --out digest.json \
  [--md digest.md] [--repo <git repo> [--since <ISO time or commit>]] \
  [--max-signatures 200] [--year 2025] [--time-budget 540] [--baseline earlier-digest.json]
```

Example: `node scripts/digest.mjs --log web.log.gz --log app.log --repo . --out digest.json --md digest.md`.
Relative paths resolve against the folder you run the command from; from your own folder, call the script by its full path.
An existing `--out` or `--md` file is overwritten without asking; missing parent folders are created.
A folder given to `--log` is read with its subfolders, in name order; `--log-list` takes one path per line (blank and `#` lines skipped).
Exit 0 ok, 1 runtime error (unreadable log, an empty folder as `--log`, not a git repo, bad
`--since`, bad `--baseline`), 2 bad arguments (also the removed `--no-mask` and `--max-sample-lines`). `--since`: full ISO time (no zone = UTC), a date, or a git ref.
Tests: `node --test scripts/tests/*.test.mjs` (run the files one at a time if the machine is slow).

## Output (`logtop-digest/2`)

The schema is `logtop-digest/2`: samples, frames, file names, id lists and commit subjects were removed and
`message` became a template (see Privacy). A `/1` digest is refused as `--baseline`; make the baseline again.

- `privacy`: `output` (`no-original-text`), `run_random_fields` (`hosts`), `suppressed` (`secret_key_cut`,
  `variable_tokens`, `secret_value_lines`, `no_word_templates`, `invalid_fields`).
- `logs[]`: `id` (`L1`, `L2`, ... in `--log` order; the log entries of a zip in archive order), `archive` (`Z1`, `Z2`, ...; only for logs from a zip), lines, records, no-timestamp and truncated lines,
  `unknown_zone_records`, `parsed_lines`, `unparsed_lines`, `parsed_share`, `parsed_share_ok`, `error_token_lines`
  (unparsed lines with an error word), and `coverage`: every line is in exactly one of `blank_lines`,
  `record_start_lines`, `continuation_lines`, `structured_lines` (JSON, key=value, access, RFC 5424), `other_timed_lines`
  (a time but no error level, or an untimed `INFO - msg` style line), `secret_value_lines` and `unparsed_lines`; they add up to `lines`.
- `warnings[]` (each names its log as `log: "L1"` where it is about one log): `zip-entries-skipped` (`archive`, and counts `not_log`, `encrypted`, `unsupported_method`, `zip64`, `damaged`), `line-truncated` (lines cut at 2000 chars;
  JSON lines at 32k), `unknown-zone` (count), `low-parsed-share`, `read-error` (`code`, an error code such as
  `Z_DATA_ERROR`), `time-budget`, `file-skipped`, `signatures-capped`, `hosts-capped`, `ids-capped`, `bucket-coarsened`,
  `id-list-large`, `invalid-date` (`count`: lines whose date does not exist or cannot be read, kept without a timestamp),
  `syslog-year-inferred` (`year`, all `years` used, `source`: `file-dates`, `mtime` or `clock`), `insufficient-baseline`
  (candidates, `range_seconds`, `observed_seconds`, `bucket_seconds`, `baseline_seconds`, `min_baseline_seconds`), `periodic-activity`
  (`schedule` `P1`/`P2`, `windows`, `period_seconds`; one warning per schedule), `long-error-period` (`windows`, `window_seconds`,
  `observed_seconds`), `range-sparse` (`range_seconds`, `covered_seconds`), `baseline-incomplete`, `error-token-unclassified`
  (`count`), `templates-without-words` (`records`, `of_records`: over half of 10+ records have a template with no list word),
  `future-time` (`signatures`: last seen more than a day after the time of the run).
- `totals`, `options` (`max_signatures`, `time_budget_seconds`).
- `truncation`: `max_signatures`, `dropped_signatures` (lower bound when the tracker is full), `dropped_occurrences`.
- With `--baseline`: `baseline` (`new`, `rising`, `falling`, `resolved[]` with key, level, template and count,
  `resolved_total`, `new_reliable`, `resolved_reliable`) and per signature `vs_baseline` (`status`, `previous_count`).
  Every signature has a `key` (12 hex characters, a hash of its level and template).
- `bursts[]`: `id`, `start`, `end`, `records`, `bucket_seconds`, `top_signatures`, `rose`/`fell_silent`, `prior_window`,
  `reason` (`rate`, or for a run of a schedule `spike-in-schedule` / `new-in-schedule`), `schedule` (`P1`, `P2` or null).
- `hosts`: `known`, `capped`, `quiet[]` (host pseudonym, last_seen, lines). `clock_offsets[]`: `logs` (two log ids),
  shared_ids, offset_seconds, likely.
- Per signature `affected_ids`: `windows`, `total` (distinct ids), `capped`, `implausible`, or `{skipped}` for
  baseline/intermittent noise, or `null` when no ids were seen.
- `views`: `widest_impact` and, with `--baseline`, `new_since_baseline` (signature ids, top 20; Markdown shows 5).
- `signatures[]` (ranked): `id`, `key`, `rank`, `rank_reason`, `level`, `class`, `reasons[]`, `hosts_hit`, `hosts[]`
  (pseudonym, count; up to 10), `message` (template), `count`, `first_seen`, `last_seen`, `no_timestamp_count`,
  `after_non_error`, `with_stack` (records with a stack trace), `logs` (log ids), `affected_ids`, and with `--repo`
  `candidates[]` (`sha`, `author_time`, `reason`, `matched_files`: a count).
- `correlation` (with `--repo`): `since`, `until`, `commits_considered`, `note`.

## The Markdown report (`--md`)

The report is built from the validated digest only (no log text, no file names, no values). The JSON is not changed by it.

```
# Logtop: 4 error patterns, 97 records, 3 logs

**Worst:** CRITICAL `duplicated record in table <*> = <*>`: 94 times in 11 ms (2026-08-13 05:07:40 UTC), log L3.

| # | Level | Count | When (UTC) | Log | Pattern |
|---|---|---|---|---|---|
| S001 | CRITICAL | 94 | 2026-08-13 05:07:40, all within 11 ms | L3 | `duplicated record in table <*> = <*>` |
| S004 | WARN | 1 | no time on the line | L2 | `<*> map is empty while ...` |

## Logs read
| Log | From | Lines | Parsed | Error records |
|---|---|---|---|---|
| L1 | Z1 | 46 | 98% | 1 |

## S001 CRITICAL: duplicated record in table <*> = <*>
- 94 records from 05:07:40.568 to 05:07:40.579 UTC (11 ms), log L3.
- Ranked first: highest level; appeared late in the log; sudden spike; severe and short-lived.
- Where to look: search L3 for "duplicated record in table" near 05:07:40 UTC.

## Limits of this report
- L1: 1 line cut at 2,000 characters (`line-truncated`)
- Privacy: no log lines or values; patterns keep only common words. Host names are random per run.
```

- Table rows are in rank order. A single record shows its one time; a longer span shows its length (ms, s, min, h, d).
- "Parsed" is the share of lines parsed. "From" is the zip id (`Z1`) or `-` for a plain file.
- Ranking reasons are plain words (`new` reads "appeared late in the log", `spike` "sudden spike"). The search phrase in
  "Where to look" is the longest run of literal words of the template, never a `<*>` slot or redacted token.
- Only when given: `Changes since baseline` per pattern and a `## Baseline` summary with the gone list (`--baseline`);
  `Possible commits` per pattern and a `Git window` line (`--repo`; "time match only" is a guess from the commit time);
  `## Bursts`, `## Hosts and clocks`, `Widest impact` and `New since baseline` lines when the digest has them.
- `## Limits of this report` has one line per warning (its code in brackets), the patterns beyond `--max-signatures`
  ("N more patterns not shown") and the privacy note.
- The terminal prints one line: `Logtop: 4 patterns, 97 records; worst CRITICAL '<template>' x94 in L3. Report: the --md file.`
  It never prints a path or a file name.

## Ranking

Signatures are ordered by these keys, in this order:

1. severity: FATAL, CRITICAL, ERROR, WARN;
2. within one severity, patterns seen only in logs whose own test summary reports 0 failures (node:test or TAP
   `fail 0`) go last (warning `passing-tests-demoted`). This is per log file: in a combined CI and deploy log, the
   deploy errors are marked too, but never rank below a lower severity;
3. hosts hit, more first (hosts come from syslog lines);
4. rarity against the baseline of the same log: new since the `--baseline` run,
   then `anomaly`, then `intermittent` / `unclassified`, then `baseline` noise;
5. count, fewer first (rarer first inside a class);
6. first seen, earlier first (no time last), then the signature text.

`rank_reason` prints the key values, for example
`severity ERROR; 3 hosts hit; anomaly (first seen late in the log, blast-radius); count 6; first seen ...`
(the `reasons[]` code for "first seen late in the log" is `new`; an `unclassified` signature reads `no timestamp` or
`log time range too short to classify`).
Class rules use per-minute buckets over the whole log range (all timestamped lines):
`baseline` = seen across at least 60% of the range, in 3 of 4 quarters, 4+ times.
Otherwise reasons are `new` (first seen after the first quarter), `spike` (peak bucket
at least max(10, 6x the median bucket)), `escalating` (last third at least 4x the first
third), `blast-radius` (at least 3 hosts and 30% of known hosts, short span),
`severe-short` (ERROR or worse within 25% of the range). Any reason makes it an
`anomaly`. A log shorter than 4 minutes, or without timestamps, is `unclassified`.

## Formats

Detected per line (no per-file setup): Python, Node and Java traces; ISO, `YYYY/MM/DD`
(Nginx error), syslog 3164 and Apache error timestamps; also `01-Mar-2026 10:00:27.123` (Tomcat), `01-03-2026` and
`01.03.2026` (always day first), `3/1/2026 10:00:12 AM` (with a slash: always month first, US), `20260301 10:00:28`,
RFC 1123 (`Sun, 01 Mar 2026 10:00:23 GMT`), klog (`E0301 10:00:15.123456`, year as for syslog lines), Ruby Logger
(`E, [2026-03-01T10:00:19.123456 #1] ERROR -- app: msg`) and Windows Event Viewer CSV (`Error,3/1/2026 10:00:12 AM,Source,...`);
level words in any letter case right after the timestamp (zap `\terror\t`), Serilog `[ERR]`/`[WRN]`/`[FTL]`, `level=`/`severity=` after a timestamp,
and .NET console `fail:`/`crit:` at the start of a line (no time); Python logging lines with no time (`ERROR - msg`, `INFO - msg`); RFC 5424 syslog (level from the
PRI value or a level word, host from the header); JSON lines (time, level, message, host
and stack under the usual key names; numeric pino/bunyan levels; epoch seconds or ms (outside 1970 to 9999: no timestamp, counted in `invalid-date`);
lines up to 32k characters; a longer or broken JSON line still gives its level, time and message when they appear in its first 4k characters); `key=value` lines with a `level=` word and `msg=`;
Apache/Nginx access lines (5xx = ERROR, message `HTTP 500 GET /path`, query dropped, 4xx ignored).
Lines end with LF, CRLF (also CR CR LF, one line end) or a lone CR. `.gz` is unpacked by its magic bytes; UTF-8 BOM and UTF-16 with BOM are read.
A damaged `.gz` keeps what was read and adds a `read-error` warning.
A `--log` file that starts with the zip magic (`PK\x03\x04`) is read as an archive: each stored or deflate entry named `*.log`, `*.log.<digits>` or `*.log.gz` (any folder, any letter case) is its own log with the next `L<n>` id, and its `logs[]` item gets `archive` (`Z1`, `Z2`, ... in `--log` order); entry names are never output.
Other entries, encrypted, ZIP64, unsupported-method and damaged ones (over 4 GiB or a 1000:1 ratio) are skipped and counted in one `zip-entries-skipped` warning per archive (`not_log`, `encrypted`, `unsupported_method`, `zip64`, `damaged`); a CRC or size mismatch keeps what was read and adds a `read-error` (`ERR_ZIP_CRC`, `ERR_ZIP_SIZE`). A zip with no central directory exits 1.

Parsed share: per log, `parsed_share` = lines with a time, a structured format or a
record continuation, over all non-blank lines. Below 95% (`parsed_share_ok: false`) the
digest adds a `low-parsed-share` warning (counts only, no lines): treat the result as incomplete, the log probably
has a format not listed here. Unparsed lines, and timed lines with no level, that contain `error`, `fatal`,
`exception`, `fail`, `panic` or similar words are counted in `error_token_lines` and the `error-token-unclassified`
warning: errors may be missing (`kernel: [1.2] EXT4-fs error ...`). A timed line with an explicit non-error level
(`INFO`, `notice:`, `<14>` PRI, `level=info`) is not counted.

Levels: when a timestamp is followed by a level column (after up to 12 context groups such as `[main]` or
`(tenant=x)`, within 512 characters), that column is the level. An INFO, DEBUG, TRACE, NOTICE or VERBOSE column is
never turned into an error by `level=error`, `severity=` or an error word later in the line, and an ERROR column is
not changed by them. `ERRO` and `EROR` (Go) read as ERROR. `CONFIG` and `FINE` (java.util.logging) are level columns only in
upper case. A short level code after a timestamp (`ERR`, `WRN`, `FTL`) is a level, not a time zone name. key=value lines need two fields (`level=error msg=...`).
MongoDB JSON logs give their level in `s` (`F`, `E`, `W`, `I`). A level word right after a time of day or a
dotted date the parser cannot read (`10:00:04.123 error ...`, `01.03.26 10:00 ERROR ...`) gives a record without a time.
A level word in any letter case right after a program tag also counts (`sshd[22]: error: ...` in syslog,
`app[web.1]: error: ...` after an ISO time). A syslog 3164 line with `<PRI>` and no level word gets the level of
the PRI severity (0-1 FATAL, 2 CRITICAL, 3 ERROR, 4 WARN; 5-7 are not errors, and only an upper-case level word
or a leading level word with a colon, `<13>... app: error: x`, overrides them). A timed line whose text starts
with an exception and has no PRI of 5-7 (`Exception in thread "main" x.Y: z`,
`ValueError: ...`) and has no level is an ERROR record.

## Hosts and clocks

Hosts come from the syslog host field, RFC 5424 headers and JSON/key=value `host`,
`hostname`, `node`, `pod`, `instance` or `server` keys (access and plain ISO lines have no host).
Each signature lists the hosts it hit (up to 10, with counts) as random per-run pseudonyms (see Privacy). `hosts.quiet` lists
hosts with 5+ lines that went silent at least max(5 minutes, 10% of the log range) before
the log ended. With 2+ log files, ids such as `request_id=...`, `trace_id`, `session_id`,
`job_id`, `user_id` found in both are compared by first-seen time: 3+ shared ids and a median
difference of 1 s or more is reported as `clock_offsets` (a difference within 2 s of a whole
number of hours is labelled a likely time zone shift). No shared ids, no check.

## Affected ids

Ids (`request_id`, `trace_id`, `session_id`, `job_id`, `user_id`, `order_id` and similar keys,
as `key=value`, `key: value` or JSON) are taken from a signature's records only inside the
window where it is unusual: the burst windows if it has the `burst` reason, else its own
first-to-last span if it is an `anomaly`. Baseline and intermittent noise get `{skipped}`.
Id values are never written: `total` is the number of distinct ids in those windows (up to 5000 id-bearing
records per signature, then `capped`). If `total` is more than a third of all ids seen in the
log, `implausible` is set and an `id-list-large` warning is added: the error probably
hit everything. Session ids are not counted; they are used only to compare clocks between files.
There is no id list and no CSV export.

## Comparing with an earlier run

`--baseline <earlier digest.json>` marks what changed since that run, so "new" means new
since last week and not only late in this log. Signatures match by `key` (a hash of level and template).
Status per signature: `new` (not in the baseline), `rising` (share of all lines at least 2x
and 5+ records), `falling` (half or less, 5+ records before), else `same`. A `new` signature
ranks above every older one of the same severity and hosts hit. Signatures in the baseline but
absent now are listed under `baseline.resolved` (up to 50). If the baseline run hit the
signature cap, `new` may be wrong (`new_reliable: false`, warning `baseline-incomplete`); if this
run hit the cap, the resolved list is empty and `resolved_reliable` is false. The baseline must
be a `logtop-digest/2` file with signature keys; anything else (a `/1` digest included) exits 1.

## Bursts

Error records are counted per minute (buckets double in size if more than 2000 are
occupied; `bucket_seconds` says what was used). A bucket is a burst bucket when it holds
at least max(5, 3x the median bucket of the observed time, empty buckets counting as zero); buckets up to one empty bucket apart merge
into one window. Observed time = minutes with any timed line plus the gaps between lines that are no longer than the log's own typical gap
times 3 (at least 61 minutes). When most runs of activity (lines with at most one empty minute between them) are single minutes
(a heartbeat or lone line), at least 4 of them at most 6 hours apart, their typical spacing is used when it is longer, so a log that
writes every few hours is observed between its lines even when one run is a dense incident. Dense runs with nothing between them
(short jobs at irregular times) do not extend observed time.
A longer hole is not observed: one stray line a day after the rest does not make that day quiet.
The nominal span (first to last line) can be far longer than the observed time (`range-sparse` warns).
A window is reported as a burst only when: at least 30 minutes of observed quiet time remain outside the windows; the windows together are
at most 20% of observed time (a long error period is an outage, not a burst); and they are not part of a schedule.
Schedule check: error minutes with at most one empty minute between them form an episode. Candidate periods are the
mean start spacings of nearby episodes that hold a burst window; for each period and phase, an episode that starts within 20% of a
period of the phase is on schedule. The best period has the most runs on schedule times the share of its own slots they fill, so an
extra job at a half-period offset or one extra incident does not shrink the period, and start jitter does not change it. It is a
schedule when it fills at least 60% of its slots, either over the whole log range (3+ runs) or over its own first-to-last run (4+
runs, for a job that runs only part of the log), and beats the fill that episodes this dense would reach by chance by 30 points
(random incidents are not a schedule). After the first schedule a second one is fitted on the remaining episodes (two jobs with
different periods). Each schedule adds one `periodic-activity` warning (`schedule` `P1` or `P2`).
Schedules only annotate: a run of a schedule is left out of `bursts` only when it looks like the other runs. It stays a burst, with
`schedule` set, when its peak minute has 3x the schedule's usual peak (`reason: spike-in-schedule`) or when it holds 3+ records of a
signature absent from every earlier run (`reason: new-in-schedule`, a new error in the same minute
as the job; when it repeats in later runs only its first run is a burst). A window
that starts off the phase stays a burst (`reason: rate`). Exactly 2 windows of similar size (within 1.5x records, 2x length)
20 hours or more apart are reported as `periodic-activity` (a daily job seen twice) instead of bursts.
If the quiet time is too short the digest adds an `insufficient-baseline` warning instead of a burst; when the windows cover more
than 20% of observed time it adds `long-error-period`.
Limits: an incident on the schedule's phase, under 3x its usual peak and made only of signatures that earlier runs of the schedule
also had (or in the first run), is not a burst; two genuine incidents of the same size about a day apart are reported as `periodic-activity`; a schedule with
fewer than 3 runs (other than the 2-run case) is not recognised; at most 2 schedules and the first 200 episodes are fitted.
A job that runs hourly only in office hours over several days fills under 60% of its own slots (the nights are empty) and its
runs are reported as bursts. Three or more incidents of the same size at equal spacing (3 over the whole log, or 4+ inside a part
of it) look like a schedule and are reported as `periodic-activity`, not bursts.
Each window is compared with the window of equal length just before it
(never before the log starts): `rose` = 3+ records and at least 3x the earlier count;
`fell_silent` = 3+ records before and none during. A signature with 3+ records in a burst,
and at least half of its records there, gets the `burst` reason. Up to 20 bursts, largest first
kept, listed in time order.

## Correlation rules

Window: `--since` (an ISO time or a commit) or 7 days before the earliest
first_seen, up to the latest last_seen. A last_seen more than a day after now (a wrong clock) ends the window a day
after now (the start moves to 7 days before that if it was later) and adds a `future-time` warning. Git filters on
committer time. Order:

1. `file-in-stack`: the commit touched a file from the stack frames (path suffix match;
   a bare name that matches several files in one commit is `file-in-stack-weak`).
2. `file-in-message`: it touched a file whose name appears in the error text.
3. `time-only`: committed in the 24 h before first_seen.

Frames from `site-packages`, `node_modules`, `/lib/python`, `node:` internals and the
JDK (`java.*`, `javax.*`, `sun.*`, `jdk.*`) never match. Commits after first_seen come
last, reason suffixed `-after-first-seen`. Windows-style paths match ignoring case. A folder that is not a git repository is an error.

## Privacy

The digest is safe by default: it holds no original log text. This is a rule of the output, not a list of
patterns to find. Raw lines stay inside the parser; everything written (JSON, Markdown, the line printed on
stdout, error messages) is built only from:

- **Templates.** A signature `message` is made of the line's space-separated tokens. A token is kept only when,
  without the punctuation at its two ends, it is one word of a fixed list of ordinary operational English words
  (`scripts/words.mjs`) of 2 or more letters, written in lower case, Capitalised or ALL CAPS (`error`, `Error`,
  `ERROR`). Every other token becomes `<*>`: single letters, numbers, hex, ids, names, host names, addresses, paths,
  URLs, quoted text, camelCase or PascalCase joins (`OrderService`, `ServiceNow`, `NullPointerException`) and any
  token with `.`, `-`, `_`, `:`, `/` or other punctuation inside it (`connection_pool`, `api.service.local`,
  `ledger-storm-glitch-brand`, `java.lang.Error`, `fe80::1`). Runs of `<*>` collapse to one. The value after a key
  (`key=value`, `key = value`, `key: value`) becomes one `<*>` up to the end of its field: the next `name=` pair, a
  `;` or `|`, a closing bracket the value did not open, or the end of the line (`customer: open table` gives
  `customer: <*>`; `Error: disk full` gives `Error: <*>`). A logger or source name before the message is not a key:
  a dotted name, process number or dunder name (`c.e.OrderService : order failed`, `123#0: connect() failed`,
  `app.db: disk full`, `java.io.IOException: disk full`, `[main] __main__: disk full`), with at most 6 bracketed or
  letter-free tokens before it; the message after it is templated word by word. After a bracketed tag (and at most
  one level word such as `ERROR`), one more kind of name is a logger name:
  - one of `error`, `exception`, `warning`, `warn`, `fatal`, `failure` in any case (`[main] error: disk full` stays
    as it is);
  - a class-like name: PascalCase (ASCII letters and digits, `$` between nested classes) of 2 or more capitalised
    parts whose last part is a class suffix: `Service`, `Controller`, `Handler`, `Manager`, `Scheduler`, `Worker`,
    `Client`, `Server`, `Job`, `Task`, `Listener`, `Repository`, `Exception`, `Error`, `Gateway`, `Provider`, `Factory`,
    `Processor`, `Adapter`, `Filter`, `Dao`, `Impl`, `Helper`, `Module`, `Component`, `Endpoint`, `Consumer`,
    `Producer`, `Publisher`, `Subscriber`, `Executor`, `Engine`, `Application`, `Context` (`[main] OrderService:
    payment declined` gives `[main] <*>: payment declined`; `Main$OrderHandler` counts, `Main$Inner` does not); one
    word alone only when it is `Scheduler`, `Controller`, `Handler`, `Listener` or `Worker` (`[main] Service: admin`,
    `[main] Job: x` stay keys);
  - a Java file and line, `Main.java:42`.

  It is never a logger name when, after the look-alike and escape folding below, the whole name or any capitalised
  part of it (of the class name for `X.java:N`) is an identity or secret word (`user`, `username`, `customer`,
  `clientid`, `account`, `acct`, `login`, `email`, `mail`, `name`, `owner`, `tenant`, `host`, `hostname`, `ip`,
  `addr`, `address`, `password`, `pass`, `pwd`, `secret`, `token`, `key`, `apikey`, `auth`, `session`, `cookie`,
  `card`, `ssn`, `phone`, their plurals, any secret-like word below), `client` alone, an abbreviation (`cust`, `usr`,
  `uid`), an id tail (`id`, `ids`, `number`, `num`) or a key tail (`by`, `to`, `as`, `no`, `nr`, `ref`, `code`,
  `handle`, `holder`, `principal`, `contact`, `admin`): `[main] Customer: Acme`, `[main] UserService: admin`,
  `[main] CreatedBy: admin`, `[main] AccountNo: x`, `[main] User.java:42: admin`, `[main] User$Inner: admin` and
  `[main] Usеr: admin` (Cyrillic `е`) keep no value. Any other plain word after a bracketed tag is still a key
  (`[main] user: admin login failed` gives `[main] user: <*>`; `[main] Main: disk full` gives `[main] Main: <*>`). The first secret-like word (`password`, `passwd`,
  `secret`, `token`, `cookie`, `session`, `auth`, `key`, `bearer`, `credential`, `signature` and the same words in
  13 other languages, also inside identifiers such as `dbPassword1` or `X-Api-Key`, and also when a token hides it
  with look-alike Cyrillic, Greek or Latin small-capital letters, fullwidth or accented forms, zero-width characters,
  `\uXXXX`, `\xXX`, octal `\NNN`, `&#NN;` or `%XX` escapes (also URL-encoded twice), or digit and symbol swaps of a
  long secret word (`p@ssword`, `pa55word`, `s3cret`, `t0ken`): the whole token becomes `<*>`) ends the template: the word is
  kept when it is a list word (else `<*>`; inside a joined token the part before it becomes `<*>`:
  `table-token` gives `<*> token`) and the rest of the line becomes `<redacted>`. Example:
  `login failed for bob password=hunter2 retry` gives `login failed for <*> password <redacted>`.
- Counts, times (ISO), levels and fixed codes (warning types, classes, reasons).
- Generated ids: signatures `S001`, logs `L1`, `L2` (in `--log` order; no file names), bursts `B1`.
- Hosts as `HOST-xxxxxx`: random for each run (not a hash, not an order of names). The same host has the same
  pseudonym inside one digest; two runs give different pseudonyms (`privacy.run_random_fields`).
- Id values are never written: `affected_ids` gives the number of distinct ids, not the ids.
- With `--repo`: commit sha, author time, reason and the number of matched files. File names, commit subjects and
  the repo path are not written.
- Messages on stdout and stderr name the option (`--log`, `--out`, `--baseline`, `--repo`, `--since`), the `--log`
  number or the argument position and a fixed error code, never the value given; git's own messages are not passed on.

A last check walks the whole digest before it is written: a string that is not one of these shapes becomes
`<invalid>` and is counted in `privacy.suppressed.invalid_fields` (0 in every test). `privacy.suppressed` also
counts records whose template was cut at a secret word (`secret_key_cut`), records with at least one `<*>`
(`variable_tokens`), and lines dropped whole because they hold the value of a secret key from the line above
(`secret_value_lines`, for example `password:` at the end of one line and the value on the next), and records whose
template has no list word at all (`no_word_templates`; when that is over half of 10+ records the `templates-without-words`
warning says that different errors may share one signature).

A baseline file is read for keys, levels and counts only; its messages are kept only when they are valid
templates, the key of a `resolved` entry is computed again from the level and template written next to it (the
file's key is only used for matching), and a count or line total that is not a whole number from 0 to 10^12 reads as 0. The last check also
replaces numbers that are not finite or are larger than 2^53, and accepts error codes only from a fixed list
(`ENOENT`, `EACCES`, `Z_DATA_ERROR`, ...). A failure that is not a logtop error prints its error type and, per stack frame, only the function name and the
file name with line and column (no folders), never its message.

`--no-mask` and `--max-sample-lines` were removed (exit 2): there are no samples and nothing to unmask.

Tests: `tests/privacy-gate.test.mjs` runs the CLI on a matrix of synthetic secrets (55 key spellings, 8
separators, 9 end characters and the formats text, JSON (also nested and arrays), XML, URL-encoded, headers and
cookies, continuation lines, command-line flags, syslog hosts and stack traces). It checks that no marker, nor its
upper-case, URL-encoded, JSON-escaped or base64 form, is in the JSON, the Markdown, stdout or stderr; that every
string has an allowed shape; and that changing only a secret value leaves the whole output the same (apart from
host pseudonyms).

Limits:

- A secret made of list words, standing alone with spaces around it and not after a key or a secret word
  (`login failed for user table zone`), stays readable. Words that are commonly a name, product, company, month or
  weekday are not in the list. A list word written as a `name=` pair inside a dropped value starts the next field
  and stays (`reason=open table status=x` gives `reason=<*> status=<*>`).
- Over-redaction is accepted: different messages that differ only in non-list words, in values after a key, or
  only after a secret word, become one signature (`token: refreshed` and `token: revoked` are both
  `token <redacted>`; `KeyError: x` and `ValueError: y` are both `<*>: <*>`; a logger named by one plain word
  without a class suffix, `[main] Main: disk full`, is read as a key and gives `[main] Main: <*>`, and so is a
  class name with an identity or key-tail part, `[main] UserService: disk full` gives `[main] <*>: <*>`; two
  class-like names merge, `[main] OrderService: disk full` and `[main] Main.java:42: disk full` are both
  `[main] <*>: disk full`).
  Exception class names, program names and dotted identifiers are always `<*>`. Non-English text keeps almost
  nothing. HTTP status codes and other numbers are `<*>`.
- After a bracketed tag, a class-like or error-word name keeps the list words of its message, also when they are a
  value (`[main] OrderService: admin root` gives `[main] <*>: admin root`); identity and secret names (above) do not.
- Disguises not caught: digit swaps of short secret words (`p4ss`, `k3y`, `p1n`), a secret word spelled with spaces
  or other punctuation inside (`p a s s w o r d`, `pas+word`), and secret words in languages not in the list
  (`clave`, `salasana`, `heslo`). A fullwidth `：` or `＝` (and `﹕`, `∶`, `꞉`, `﹦`) is read as `:` or `=`; an arrow
  (`user -> admin`) is not a key separator, so a list word after it stays.
- There is no opt-in mode with samples. To see the lines, open the log itself.

## Limits

- Platforms: tested on Windows only. macOS and Linux are untested.
- Zip: a syslog log without a year inside a zip takes its year from the zip file's modified time, not the entry's.
- Zip and `.gz`: when a read fails (damaged data, CRC or size mismatch), the last partial line is lost.
- Signature keys (and so `--baseline` matches) depend on the word list; compare digests made by the same version.
- Time budget: `--time-budget` (default 540 s). When it runs out the current file stops at the
  next 64 KB read, later files are skipped, and `time-budget` / `file-skipped` warnings give
  lines read, `bytes_read`, `bytes_total` and `unread_bytes` (`null` = unknown for `.gz`, with `compressed: true`; `bytes_read` and `bytes_total` are then compressed bytes). The year pre-scan of a file stops at the deadline too. A `.gz` stops at the deadline whatever its compressed size (a small file can unpack to a huge one).
  The first file always gets its first read.
- Caps, each reported as a warning when hit: 200 signatures, 20,000 hosts tracked, 200,000
  ids tracked, 2,000 occupied time buckets (the bucket width doubles).
- Signatures: the first 200 seen are kept (configurable). When the cap is full, a new signature of higher severity replaces the least severe, least frequent kept one; otherwise it is only counted. `totals.occurrences_by_level` counts every record, dropped ones included; `totals.dropped_by_level` lists the records of dropped or replaced signatures.
- Timestamps must start the line. No zone means UTC; `CET`, a spaced `+0200`, or an offset beyond ±14:00 or with
  minutes over 59 (`+99:99`) is read as UTC and reported as `unknown-zone`. Syslog lines have no year: `--year` is the year of the file's first syslog
  line; else a time with an explicit year in the first 5000 lines of the same file anchors it (the first such line of the most common year, so one stray date does not win; syslog lines before it take the closest year, lines after it the anchor year or the next); else the file's modified time gives the year of the last line (read from the file's last 64 KB; the last line is not placed after the modified time). Explicit dates after line 5000 are not looked at: a file whose first dated line is later has its syslog lines placed by the modified time. A drop of more than 6 months in the month number (Nov to Mar, Dec to Jan)
  rolls the year forward; Feb 29 in a non-leap year moves the file to the nearest earlier leap year only when it is the first syslog line (or the line before it is already in that year); otherwise the line has no timestamp and the digest warns `invalid-date`;
  a date of a known shape that does not exist (`2026-02-30`, month 13), and a level word within 48 characters of the line start after a date or time that cannot be read (only digits, separators and month or day names before it), are kept the same way: no timestamp, counted in `invalid-date`; a December line after that stays in the old year. A time past
  9999-12-31T23:59:59Z (from `--year` above 9999 or a zone offset such as `9999-12-31T23:59:59-14:00`) is kept the
  same way. Logs longer than a year are not handled.
- A bare exception line with no blank line before it joins the previous record.
- A stack trace or exception line directly under a timed line that is not an error (INFO, DEBUG, no level), or under an
  untimed `INFO - msg` style line, is still an
  error record (ERROR, no timestamp) and its signature has `after_non_error: true`: it may be a trace the app logged at
  INFO, so check the line above it. Frame, "Caused by" and "..." lines right under such a line, with no exception line
  before them, belong to that line and are not counted as unparsed.
- A container prefix (`web_1    | `, `app[123]: `) is removed for parsing when the rest is a timestamp, a level, a trace line or JSON, unless its first column is itself a date, a time or a level word (`<ts> | ERROR | msg`, `ERROR | <ts> | msg`). `ERROR | <ts> | msg` is read with its time; `10:00:04.123 [main] ERROR ...` (time of day only) is kept without a timestamp.
- A line without a timestamp starts an error record only when a level word opens the line (`ERROR ...`, `[WARN] ...`,
  `FATAL: ...`, `fail: ...`, `panic: ...`, optionally in brackets), or after an unreadable date as above. Such lines count as parsed, not as unparsed. A level word later in the line (markdown such as `## S9 [FATAL]`) does not, except after a time of day.
- A valid error or warning record is never dropped for a time it cannot read: it is kept with no timestamp and counted in `no_timestamp_records`.

## Feeding a SkillArray review (later step)

The digest plus the diffs of the top candidates (`git show <sha>`) become the
review target. Two reviewers judge each signature independently: which candidate
is the cause (or none), and whether the proposed fix is right. This tool only
narrows the search; it does not decide cause.
