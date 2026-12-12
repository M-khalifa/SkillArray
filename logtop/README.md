# SkillArray Logtop (prototype)

SkillArray Logtop reads log files and prints the errors that matter most, ranked, with
candidate commits for each one (not a verdict on the cause). It is deterministic: no model calls, no network,
no dependencies (Node 22+). It is a script inside SkillArray, not a standalone tool: there is
no `bin` entry, no npm or PyPI package and no separate repository. A later step hands the
digest to a SkillArray review.

## What it does

1. Streams each log line by line (a 1 GB file is never loaded whole), including `.gz`.
2. Reads Python, Node and Java traces, plain level lines, JSON lines, key=value, syslog (3164, 5424),
   Apache/Nginx access and error logs (see Formats).
3. Groups repeats into signatures (numbers, ids, quoted text, IPs, emails, hosts and deep paths
   become placeholders). A stack trace stays with its error.
4. Ranks signatures: severity, hosts hit, rarity against the baseline, first seen (see Ranking).
5. Finds bursts and compares them with the quiet time before; lists hosts hit, quiet hosts,
   clock offsets between files and the ids affected; compares with an earlier run.
6. Masks IPs, MACs, emails, hostnames (as HOST-nn pseudonyms in host fields) and common secrets in the output by default.
7. With `--repo`, lists up to 5 candidate commits per signature.

## What it does not do

- It does not decide the cause. Candidate commits are a short list for a reviewer.
- It does not call a model or send data anywhere. Masking is pattern based (see Privacy); free-text names and unusual secrets can remain.
- It does not read Windows event logs, binary formats, or multi-line records other than the
  traces listed above. Lines with no timestamp cannot be placed in time.
- It does not learn formats per file, merge near-identical messages, or write CSV id lists.
- It is not a viewer or a live tail; it digests finished files.
- No claim is made that it matches AMD's log engine on every feature; it was built from the
  gaps listed in proposal 016 and tested on synthetic logs only.

## Usage

```
node logtop/digest.mjs --log app.log [--log other.log] --out digest.json \
  [--md digest.md] [--repo <git repo> [--since <ISO time or commit>]] \
  [--max-signatures 200] [--max-sample-lines 20] [--year 2025] [--no-mask] \
  [--time-budget 540] [--baseline earlier-digest.json]
```

Example: `node logtop/digest.mjs --log web.log.gz --log app.log --repo . --out digest.json --md digest.md`.
Exit 0 ok, 1 runtime error (unreadable log, a directory as `--log`, not a git repo, bad
`--since`, bad `--baseline`), 2 bad arguments. `--since`: full ISO time (no zone = UTC), a date, or a git ref.
Tests: `node --test logtop/tests/*.test.mjs` (run the files one at a time if the machine is slow).

## Output (`logtop-digest/1`)

The schema id stays `logtop-digest/1`: every change since the prototype adds fields or reorders
`signatures[]` (now by rank, ids follow the rank) and removes none. A reader of the old shape
still works. Removing or retyping a field would make it `/2`.

- `logs[]`: file (masked basename), lines, records, no-timestamp and truncated lines, `parsed_lines`,
  `unparsed_lines`, `parsed_share`, `parsed_share_ok`, `unparsed_samples`.
- `warnings[]`: `line-truncated` (lines cut at 2000 chars; JSON lines at 32k), `unknown-zone` (e.g. CET),
  `low-parsed-share`, `read-error`, `time-budget`, `file-skipped`, `signatures-capped`,
  `hosts-capped`, `ids-capped`, `bucket-coarsened`, `id-list-large`, `invalid-date` (file, `count`: lines whose date does not exist or cannot be read, kept without a timestamp), `syslog-year-inferred` (file, `year`, all `years` used, `source`: `file-dates`, `mtime` or `clock`), `insufficient-baseline` (candidates, `range_seconds`, `observed_seconds`, `baseline_seconds`, `min_baseline_seconds`), `periodic-activity` (`windows`, `period_seconds`), `range-sparse` (the log range is over 4x the time actually covered by lines; `range_seconds`, `covered_seconds`).
- `totals`, `options`, `masking` (`enabled`, per-kind counts, `total`).
- `truncation`: `max_signatures`, `max_sample_lines`, `dropped_signatures`
  (lower bound when the tracker is full), `dropped_occurrences`, `sample_lines_omitted`.
- With `--baseline`: `baseline` (`file`, `new`, `rising`, `falling`, `resolved[]`, `resolved_total`,
  `new_reliable`, `resolved_reliable`) and per signature `vs_baseline` (`status`, `previous_count`).
  Every signature has a `key` (12 hex characters, a hash of its level and normalised text).
- `bursts[]`: `id`, `start`, `end` (first and last record), `records`, `bucket_seconds`,
  `top_signatures`, `rose`/`fell_silent` (signature counts before vs during), `prior_window`.
- `hosts`: `known`, `capped`, `quiet[]` (host, last_seen, lines). `clock_offsets[]`: files, shared_ids,
  offset_seconds, likely.
- Per signature `affected_ids`: `windows`, `total`, `ids` (max 150), `capped`, `implausible`, or
  `{skipped}` for baseline/intermittent noise, or `null` when no ids were seen.
- `views`: extra orderings of the same signature ids (the rank order is unchanged): `widest_impact` (hosts hit, then count; top 20) and, with `--baseline`, `new_since_baseline` (new signatures, same order). The Markdown shows the top 5 of each. A lone ERROR still ranks above many WARNs; read these lists to see the widest problems.
- `signatures[]` (ranked, see Ranking): `id` (S001 = rank 1), `rank`, `rank_reason`, `class`, `reasons[]`, `hosts_hit`, `level`, `message`
  (normalised), `count`, `first_seen`, `last_seen`, `no_timestamp_count`, `after_non_error`, `sample`,
  `sample_truncated_lines`, `frames[]` (file, line, function), `source_files`,
  `functions`, `logs`, and with `--repo` `candidates[]`.
- `candidate`: `sha`, `author_time`, `subject`, `matched_files`, `reason`.
- `correlation` (with `--repo`): `repo` (relative to the working folder, or with `~` for the home folder, else `<path>/name`; host-shaped parts masked; as given with `--no-mask`), window `since`/`until`, `commits_considered`, `note`. `matched_files` are host-masked.

## Ranking

Signatures are ordered by these keys, in this order:

1. severity: FATAL, CRITICAL, ERROR, WARN;
2. hosts hit, more first (hosts come from syslog lines);
3. rarity against the baseline of the same log: new since the `--baseline` run,
   then `anomaly`, then `intermittent` / `unclassified`, then `baseline` noise;
4. count, fewer first (rarer first inside a class);
5. first seen, earlier first (no time last), then the signature text.

`rank_reason` prints the key values, for example
`severity ERROR; 3 hosts hit; anomaly (new, blast-radius); count 6; first seen ...`.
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
and .NET console `fail:`/`crit:` at the start of a line (no time); RFC 5424 syslog (level from the
PRI value or a level word, host from the header); JSON lines (time, level, message, host
and stack under the usual key names; numeric pino/bunyan levels; epoch seconds or ms;
lines up to 32k characters; a longer or broken JSON line still gives its level, time and message when they appear in its first 4k characters); `key=value` lines with a `level=` word and `msg=`;
Apache/Nginx access lines (5xx = ERROR, message `HTTP 500 GET /path`, query dropped, 4xx ignored).
Lines end with LF, CRLF (also CR CR LF, one line end) or a lone CR. `.gz` is unpacked by its magic bytes; UTF-8 BOM and UTF-16 with BOM are read.
A damaged `.gz` keeps what was read and adds a `read-error` warning.

Parsed share: per log, `parsed_share` = lines with a time, a structured format or a
record continuation, over all non-blank lines. Below 95% (`parsed_share_ok: false`) the
digest adds a `low-parsed-share` warning with up to 3 unparsed sample lines: treat the
result as incomplete, the log probably has a format not listed here.

## Hosts and clocks

Hosts come from the syslog host field, RFC 5424 headers and JSON/key=value `host`,
`hostname`, `node`, `pod`, `instance` or `server` keys (access and plain ISO lines have no host).
Each signature lists the hosts it hit (up to 10, with counts). `hosts.quiet` lists
hosts with 5+ lines that went silent at least max(5 minutes, 10% of the log range) before
the log ended. With 2+ log files, ids such as `request_id=...`, `trace_id`, `session_id`,
`job_id`, `user_id` found in both are compared by first-seen time: 3+ shared ids and a median
difference of 1 s or more is reported as `clock_offsets` (a difference within 2 s of a whole
number of hours is labelled a likely time zone shift). No shared ids, no check.

## Affected ids

Ids (`request_id`, `trace_id`, `session_id`, `job_id`, `user_id`, `order_id` and similar keys,
as `key=value`, `key: value` or JSON) are taken from a signature's records only inside the
window where it is unusual: the burst windows if it has the `burst` reason, else its own
first-to-last span if it is an `anomaly`. Baseline and intermittent noise get no list.
The list keeps the first 150 ids in time order; `total` is exact (up to 5000 id-bearing
records per signature, then `capped`). If the list holds more than a third of all ids seen in the
log, `implausible` is set and an `id-list-large` warning is added: the error probably
hit everything, so the list does not narrow anything. Id values are replaced by `<id>` in
signature text so records that differ only by id group together. Ids pass through
masking. Session ids (`session_id`, `sessionId`) are secrets: they are masked in all text, never listed and
not counted in the id share; they are used only to compare clocks between files. There is no CSV export.

## Comparing with an earlier run

`--baseline <earlier digest.json>` marks what changed since that run, so "new" means new
since last week and not only late in this log. Signatures match by `key` (independent of masking).
Status per signature: `new` (not in the baseline), `rising` (share of all lines at least 2x
and 5+ records), `falling` (half or less, 5+ records before), else `same`. A `new` signature
ranks above every older one of the same severity and hosts hit. Signatures in the baseline but
absent now are listed under `baseline.resolved` (up to 50). If the baseline run hit the
signature cap, `new` may be wrong (`new_reliable: false`, warning `baseline-incomplete`); if this
run hit the cap, the resolved list is empty and `resolved_reliable` is false. The baseline must
be a `logtop-digest/` file with signature keys; anything else exits 1.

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
Schedule check: error minutes with at most one empty minute between them form an episode. The episodes that hold a burst window give
the period (the typical spacing of their starts, refined over the whole span) and the phase (where most of them start in the period). An
episode that starts within 20% of a period of that phase is on schedule. It is a schedule when 3 or more episodes are on schedule and they
fill at least 60% of the period slots in the log's time range. How long each run lasts and how many records it has do not matter, so a
nightly batch that runs 10 to 60 minutes, an hourly job that skips one hour or runs long once, and a 4-hourly ETL whose minutes go
up and down are one schedule each. Windows on schedule are not bursts, and the digest adds `periodic-activity`; a window on schedule whose peak minute has 3x the schedule's
usual peak stays a burst, and a window that starts off the phase (an incident at 13:30 in an hourly :10 job) stays a burst. Three incidents
2 hours apart in a 12-hour log fill only 3 of 6 slots and stay bursts. Exactly 2 windows of similar size (within 1.5x records, 2x length)
20 hours or more apart are also reported as `periodic-activity` (a daily job seen twice) instead of bursts.
If the quiet time is too short the digest adds an `insufficient-baseline` warning instead of a burst.
Limits: an incident that starts on the schedule's phase with less than 3x its usual peak is hidden in the schedule; two genuine incidents of the same size about a day apart are reported as
`periodic-activity`, not bursts; a schedule with fewer than 3 runs in the log (other than the 2-run case) is not recognised. Each window is compared with the window of equal length just before it
(never before the log starts): `rose` = 3+ records and at least 3x the earlier count;
`fell_silent` = 3+ records before and none during. A signature with 3+ records in a burst,
and at least half of its records there, gets the `burst` reason. Up to 20 bursts, largest first
kept, listed in time order.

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

Masked in every output text by default (`--no-mask` turns it all off), with per-kind counts in `masking.counts`:

- IPv4 (`<masked:ipv4>`), IPv6, MAC, email (including `user@localhost`), host names (`<masked:hostname>`):
  FQDN-looking names with any TLD, mixed-case TLDs (`api.Example.Com`), `Contoso.com`, `net.corp.example.com`,
  `shop.example.md`, `ip-10-1-2-3` (as IPv4), host names inside log file names and paths
  (`db01.corp.example.com.log`), and URL hosts everywhere, stack frames, `frames[].file` and `source_files[]` included.
- Host fields (`signatures[].hosts[]`, `hosts.quiet[]`) become stable pseudonyms `HOST-01`, `HOST-02`, ... in
  sorted host-name order (the order of `--log` does not matter), the same name for the same host across the whole digest, so host counts and spread are kept.
  In sample lines the host field is replaced, and so is a known host name in the text unless it is an ordinary word
  (`web`, `app`, `db`, `localhost`, ... stay as written) or part of a path or a stack frame line. In `message` such a name is `<host>`.
  With `--no-mask` the real names stay. Other host names in free text are masked by the hostname rule only when they look like an FQDN.
- Secrets (`<masked:secret>`), by key name and separator, not by value shape. Secret rules run before the host rules.
  A key is split into words at `_`, `-`, `.` and camelCase. It is a secret key when its last word is a secret noun (`password`,
  `passwd`, `passphrase`, `passcode`, `pass`, `pwd`, `pw`, `secret`, `token`, `creds`, `credential(s)`, `session`, `sess`, `sid`,
  `signature`, `cookie`, `apikey`, a word ending in `password`/`secret`/`token`/`sessionid`/`sessid` such as `PGPASSWORD`, `csrftoken`,
  `JSESSIONID`, or `key` after `api`/`access`/`private`/`secret`/`client`), or when up to two qualifier words follow such a noun (`hash`,
  `confirm(ation)`, `value`, `base`, `id`, `key`, `digest`, `salt`, ...). So `DB_PASS`, `password_hash`, `passwordConfirm`, `secret_key_base`,
  `api_key_id`, `secretValue`, `connect.sid`, `rack.session`, `laravel_session`, `ASP.NET_SessionId` and `X-Api-Key` are secret keys;
  `password_min_length`, `token_count`, `max_tokens` and `tokenizer` are not (their last word is not a secret noun).
  `pwd` is not masked when its value is a path, `sid` when its value is under 8 characters or follows `oracle` (`oracle sid: ORCLPROD1`).
  Separators `=`, `:`, `=>`, URL-encoded `%3D` (`password%3D...`, also after `%26`), and, for an upper-case key ending in `PASSWORD`,
  `PASSWD`, `PASSPHRASE`, `SECRET` or `TOKEN`, spaces (`ENV REDIS_PASSWORD value`). XML elements (`<password>...</password>`).
  The same keys in French, German, Spanish, Portuguese, Dutch, Swedish, Polish, Italian, Turkish, Russian, Japanese, Chinese and
  Korean (`mot de passe=`, `Passwort:`, `пароль=`, `パスワード=`) when followed by a separator.
  Values bare, in single or double quotes (a quote that is never closed, as in a cut line, runs to the end of the line), or JSON text
  escaped inside a JSON string; JSON and JSON-lines at any depth. After `=` or `=>` the value is masked unless it is `true`, `false`,
  `null`, `nil` or `undefined` (`require_password=false`). After `:` (or spaces) a bare value is masked unless it is a status or filler
  word from a fixed list (`password: must contain 8`, `token: expired`, `token: refreshed`, `password: OK`, `session: started`,
  `cookies: 3 rejected`), or CamelCase made only of such words (`secret: NotFound`, `token: QueueFull`); any other word is the value, even
  when more words follow (`password: opensesame for admin`).
  `Authorization:` with a scheme (`Bearer`, `Basic`, `Digest`, `AWS4-HMAC-SHA256`, ...) is always masked, including all `name=value`
  parameters (`Digest ... response="..."`, `AWS4 ... Signature=...`); without a scheme it follows the `:` rule (`Authorization: denied for role admin` stays).
  A standalone `Bearer` token in any letter case is masked unless it is a stop-list word (`Bearer tokens expired`) or an auth
  parameter name (`Bearer realm="api"`); a standalone `Basic` value only when it looks encoded (a digit, `+`, `/`, `=` or an inner
  capital), so `Basic settings loaded` and `Running basic sanity checks` stay. Also JWTs (`eyJ...`), AWS key ids (`AKIA`/`ASIA`), `ghp_`-style GitHub tokens,
  `scheme://user:pass@` credentials (also an empty user, or an `@` inside the password), and query strings in request lines
  (`GET /path?<masked:query>`). URL hosts are masked for every host of `scheme://u:p@h1,h2:port/`, and single-label hosts when the URL
  has credentials or a network scheme (not `localhost`). Signature messages redact the same secrets as `<secret>`.
- A line that ends with a secret key and its separator (`password=`, `token:`) or with `Authorization: Bearer` has its value on the next
  line: when that next line is an unparsed line, its first token is masked. Unparsed sample lines are masked first and cut to 200 characters after.
- Known secret limits: a password that is itself a stop-list word (`password: required`, `token: refreshed`) stays, and a single
  capitalised word after a secret key is masked even when it is prose (`secret: Kubernetes secret mounted`), and `pass` is a secret key, so a
  test counter written `pass=3` is masked; an `&` ends an unquoted value
  (`passwd=a&b` masks `a`); a key in lower case followed only by a space (`passwd value`, `auth password value`), command-line flags
  (`mysql -pvalue`), a user and password with no secret key (`auth=bob:value`, `login failed for bob/value`) and secrets inside URL paths
  (webhook URLs) are not masked; a continuation value is masked only on an unparsed line (not inside a stack trace); a secret with no key
  (a bare token on its own, an id such as `request_id=...`, `user_id=...`) is not masked: ids are listed on purpose. Basic-auth user names in
  `user@host` form without a password are not masked.
- A four-part dotted number is an IPv4 address unless an octet is above 255, a version word or operator sits right before
  it (`version`, `ver`, `v`, `release`, `build`, `rev`, `==`, `>=`; `ip_v=` is not a version cue), or a release tag
  (`-rc1`, `-beta`, `-alpha`, `-SNAPSHOT`, `-final`, `-pre`, `-ga`, `-dev`) or `+build` suffix follows it. `rel 10.5.5.5`,
  `10.3.3.3-Prod` and `10.0.0.5-eth0` are masked. When in doubt it is masked: `myhost/10.0.0.5` and `node/1.2.3.4` are masked;
  `Chrome/120.0.6099.109` is not an address (octet above 255).
- Known limits: addresses written as `ping -v 10.0.0.1`, `ip == 10.0.0.1` or `version 10.0.0.1` stay unmasked. Hex and
  integer addresses (`0x7f000001`, `167772161`) are not masked. IPv6 forms without `::` and fewer than 8 groups
  (`1:2:3:4:5:6:7`) are not masked. Secrets of other shapes, names, ids and free text can remain:
  review the digest before sharing it. Fixtures are synthetic (`example.com`, `192.0.2.x`, `2001:db8::`). No real logs in git.

## Limits

- Platforms: tested on Windows only. macOS and Linux are untested.
- Signature keys (and so `--baseline` matches) change for lines whose secrets were not masked before; compare digests made by the same version.
- Time budget: `--time-budget` (default 540 s). When it runs out the current file stops at the
  next 64 KB read, later files are skipped, and `time-budget` / `file-skipped` warnings give
  lines read, `bytes_read`, `bytes_total` and `unread_bytes` (`null` = unknown for `.gz`, with `compressed: true`; `bytes_read` and `bytes_total` are then compressed bytes). The year pre-scan of a file stops at the deadline too. A `.gz` stops at the deadline whatever its compressed size (a small file can unpack to a huge one).
  The first file always gets its first read.
- Caps, each reported as a warning when hit: 200 signatures, 20,000 hosts tracked, 200,000
  ids tracked, 2,000 occupied time buckets (the bucket width doubles).
- Signatures: the first 200 seen are kept (configurable). When the cap is full, a new signature of higher severity replaces the least severe, least frequent kept one; otherwise it is only counted. `totals.occurrences_by_level` counts every record, dropped ones included; `totals.dropped_by_level` lists the records of dropped or replaced signatures.
- Samples come from the first occurrence: first lines, an "omitted" marker, last 5 lines.
  Output lines are cut at 500 characters (after masking).
- Timestamps must start the line. No zone means UTC; `CET` or a spaced `+0200` is
  read as UTC and reported as `unknown-zone`. Syslog lines have no year: `--year` is the year of the file's first syslog
  line; else a time with an explicit year in the first 5000 lines of the same file anchors it (the first such line of the most common year, so one stray date does not win; syslog lines before it take the closest year, lines after it the anchor year or the next); else the file's modified time gives the year of the last line (read from the file's last 64 KB; the last line is not placed after the modified time). Explicit dates after line 5000 are not looked at: a file whose first dated line is later has its syslog lines placed by the modified time. A drop of more than 6 months in the month number (Nov to Mar, Dec to Jan)
  rolls the year forward; Feb 29 in a non-leap year moves the file to the nearest earlier leap year only when it is the first syslog line (or the line before it is already in that year); otherwise the line has no timestamp and the digest warns `invalid-date`;
  a date of a known shape that does not exist (`2026-02-30`, month 13), and a level word within 48 characters of the line start after a date or time that cannot be read (only digits, separators and month or day names before it), are kept the same way: no timestamp, counted in `invalid-date`; a December line after that stays in the old year. Logs longer than a year are not handled.
- A bare exception line with no blank line before it joins the previous record.
- A stack trace or exception line directly under a timed line that is not an error (INFO, DEBUG, no level) is still an
  error record (ERROR, no timestamp) and its signature has `after_non_error: true`: it may be a trace the app logged at
  INFO, so check the line above it. Frame, "Caused by" and "..." lines right under such a line, with no exception line
  before them, belong to that line and are not counted as unparsed.
- A container prefix (`web_1    | `, `app[123]: `) is removed for parsing when the rest is a timestamp, a level, a trace line or JSON, unless its first column is itself a date, a time or a level word (`<ts> | ERROR | msg`, `ERROR | <ts> | msg`). Samples keep the line as written, prefix included. `ERROR | <ts> | msg` is read with its time; `10:00:04.123 [main] ERROR ...` (time of day only) is kept without a timestamp.
- A line without a timestamp starts an error record only when a level word opens the line (`ERROR ...`, `[WARN] ...`,
  `FATAL: ...`, `fail: ...`, `panic: ...`, optionally in brackets), or after an unreadable date as above. Such lines count as parsed, not as unparsed. A level word later in the line (markdown such as `## S9 [FATAL]`) does not, except after a time of day.
- A valid error or warning record is never dropped for a time it cannot read: it is kept with no timestamp and counted in `no_timestamp_records`.

## Feeding a SkillArray review (later step)

The digest plus the diffs of the top candidates (`git show <sha>`) become the
review target. Two reviewers judge each signature independently: which candidate
is the cause (or none), and whether the proposed fix is right. This tool only
narrows the search; it does not decide cause.
