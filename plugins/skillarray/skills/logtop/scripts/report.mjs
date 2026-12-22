// Renders a validated digest as a Markdown report and a one-line summary. Reads digest fields only; never changes them.

const num = (n) => Number(n).toLocaleString('en-US');
const count = (n, one, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
const pct = (x) => `${Math.round(x * 1000) / 10}%`;

function duration(ms) {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const tidy = (x) => String(Math.round(x * 10) / 10);
  if (ms < 60000) return `${tidy(ms / 1000)} s`;
  const part = (big, small, bigMs, smallMs) => {
    const b = Math.floor(ms / bigMs);
    const s = Math.floor((ms - b * bigMs) / smallMs);
    return s ? `${b} ${big} ${s} ${small}` : `${b} ${big}`;
  };
  if (ms < 3600000) return part('min', 's', 60000, 1000);
  if (ms < 86400000) return part('h', 'min', 3600000, 60000);
  return part('d', 'h', 86400000, 3600000);
}

const day = (iso) => iso.slice(0, 10);
const clock = (iso, ms) => iso.slice(11, ms ? 23 : 19);
const stamp = (iso, ms) => `${day(iso)} ${clock(iso, ms)}`;

// The time of a signature: one moment, or "start, all within N" / "start to end (N)".
function whenText(s, ms) {
  const timed = s.count - (s.no_timestamp_count ?? 0);
  if (!s.first_seen || timed <= 0) return 'no time on the line';
  const plus = s.no_timestamp_count ? `, plus ${s.no_timestamp_count} with no time` : '';
  const span = Date.parse(s.last_seen) - Date.parse(s.first_seen);
  if (timed === 1 || span === 0) return `${stamp(s.first_seen, ms)}${timed > 1 ? ', all at the same moment' : ''}${plus}`;
  if (span < 60000) return `${stamp(s.first_seen, ms)}, all within ${duration(span)}${plus}`;
  const end = day(s.last_seen) === day(s.first_seen) ? clock(s.last_seen, ms) : stamp(s.last_seen, ms);
  return `${stamp(s.first_seen, ms)} to ${end} (${duration(span)})${plus}`;
}

// Fence a code span so a backtick inside the text cannot end it.
function code(text) {
  const t = String(text).replace(/\s+/g, ' ');
  const fence = '`'.repeat(Math.max(0, ...(t.match(/`+/g) ?? []).map((r) => r.length)) + 1);
  const pad = /^`|`$/.test(t) ? ' ' : '';
  return `${fence}${pad}${t}${pad}${fence}`;
}
const cell = (text) => String(text).replace(/\|/g, '\\|');
const logsText = (s) => `${s.logs.length === 1 ? 'log' : 'logs'} ${s.logs.join(', ')}`;

// The longest run of literal template words; a slot or redacted token ends a run.
function searchPhrase(template) {
  let best = [];
  let run = [];
  for (const tok of template.split(/\s+/)) {
    if (/^[\p{L}\p{N}_./:-]*[\p{L}\p{N}][\p{L}\p{N}_./:-]*$/u.test(tok)) {
      run.push(tok);
      if (run.length > best.length) best = [...run];
    } else run = [];
  }
  return best.join(' ').replace(/[:.,-]+$/, '');
}

const REASON_WORDS = {
  new: 'appeared late in the log',
  spike: 'sudden spike',
  escalating: 'getting worse over time',
  'blast-radius': 'hit many hosts at once',
  'severe-short': 'severe and short-lived',
  burst: 'happened inside a burst',
};

function whyRanked(s, top) {
  const parts = [];
  if (s.level === top) parts.push('highest level');
  if (s.vs_baseline && s.vs_baseline.status === 'new') parts.push('new since the baseline');
  if (s.class === 'anomaly') for (const r of s.reasons) parts.push(REASON_WORDS[r] ?? r);
  else if (s.class === 'baseline') parts.push('steady background noise');
  else if (s.class === 'unclassified') parts.push(s.first_seen ? 'log time range too short to judge timing' : 'no usable time, so timing was not judged');
  const head = s.rank === 1 ? 'Ranked first' : `Ranked #${s.rank}`;
  return `${head}: ${parts.length ? parts.join('; ') : 'a lower level or less unusual than the patterns above'}.`;
}

function baselineChange(v, now) {
  if (v.status === 'new') return 'new, not in the baseline run';
  if (v.status === 'same') return `unchanged (was ${num(v.previous_count)}, now ${num(now)})`;
  return `${v.status} (was ${num(v.previous_count)}, now ${num(now)})`;
}

const COMMIT_REASONS = {
  'file-in-stack': 'file named in the stack trace',
  'file-in-stack-weak': 'file name in the stack trace, weak match',
  'file-in-message': 'file named in the message',
  'time-only': 'time match only',
};
function commitReason(r) {
  const after = r.endsWith('-after-first-seen');
  const base = after ? r.slice(0, -'-after-first-seen'.length) : r;
  return `${COMMIT_REASONS[base] ?? base}${after ? ', committed after first seen' : ''}`;
}

const CAPPED = (w) => `${num(w.dropped_signatures)}${w.dropped_signatures_is_lower_bound ? '+' : ''} more patterns not shown (cap ${num(w.max_signatures)}, ${count(w.dropped_occurrences, 'record')} dropped; raise --max-signatures)`;

// One plain sentence per warning kind; an unknown kind prints its fields as key=value.
function describeWarning(w) {
  switch (w.type) {
    case 'id-list-large': return `${w.signature} has ${num(w.total)} distinct ids of ${num(w.known_ids)} seen; it probably hit everything`;
    case 'line-truncated': return `${w.log}: ${count(w.count, 'line')} cut at ${num(w.max_chars)} characters`;
    case 'unknown-zone': return `${w.log}: ${count(w.count, 'record')} with an unknown time zone, read as UTC`;
    case 'low-parsed-share': return `${w.log}: only ${pct(w.parsed_share)} of lines parsed (min ${pct(w.min)}), ${num(w.unparsed_lines)} unparsed; the format is probably not supported`;
    case 'file-skipped': return `${w.log}: skipped (${w.reason})`;
    case 'zip-entries-skipped': {
      const labels = { not_log: 'not a log', encrypted: 'encrypted', unsupported_method: 'unsupported method', zip64: 'ZIP64', damaged: 'damaged' };
      const parts = Object.entries(labels).filter(([k]) => w[k] > 0).map(([k, label]) => `${w[k]} ${label}`);
      const total = Object.keys(labels).reduce((n, k) => n + w[k], 0);
      return `${w.archive}: skipped ${count(total, 'entry', 'entries')} (${parts.join(', ')})`;
    }
    case 'time-budget': return w.unread_bytes === null ? `${w.log}: stopped after ${num(w.lines_read)} lines because the time budget ran out; unread size unknown (gzip, ${num(w.bytes_total)} compressed bytes)` : `${w.log}: stopped after ${num(w.lines_read)} lines because the time budget ran out; ${num(w.unread_bytes)} of ${num(w.bytes_total)} bytes unread`;
    case 'invalid-date': return `${w.log}: ${count(w.count, 'line')} with a date that does not exist (Feb 30, month 13, Feb 29 in a non-leap year) or cannot be read; kept without a timestamp`;
    case 'error-token-unclassified': return `${w.log}: ${count(w.count, 'line')} with an error word not read as records (no error level found); check the log format`;
    case 'read-error': return `${w.log}: read error (${w.code})`;
    case 'syslog-year-inferred': return `${w.log}: syslog lines have no year; used ${(w.years ?? [w.year]).join(', ')} from ${w.source}`;
    case 'insufficient-baseline': return `${count(w.candidate_windows, 'burst candidate')} not reported: ${w.baseline_seconds} s of observed quiet time, ${w.min_baseline_seconds} s needed (${w.observed_seconds} s observed, counted in whole ${w.bucket_seconds} s buckets, over a ${w.range_seconds} s log range)`;
    case 'periodic-activity': return `${w.schedule ? `schedule ${w.schedule}: ` : ''}${w.windows} equally spaced error windows (about every ${w.period_seconds} s) look like a schedule; its usual runs are not listed as bursts`;
    case 'long-error-period': return `${count(w.windows, 'burst candidate')} not reported: they cover ${w.window_seconds} s of ${w.observed_seconds} s observed, too long to stand out from the rest of the log`;
    case 'range-sparse': return `time range is ${num(w.range_seconds)} s but lines cover only ${num(w.covered_seconds)} s`;
    case 'signatures-capped': return CAPPED(w);
    case 'hosts-capped': return `host tracking stopped at ${num(w.max_hosts)}`;
    case 'ids-capped': return `id tracking stopped at ${num(w.max_ids)}`;
    case 'bucket-coarsened': return `time buckets widened to ${w.bucket_seconds} s`;
    case 'templates-without-words': return `${num(w.records)} of ${num(w.of_records)} records have a template with no readable word; different errors may share one pattern`;
    case 'baseline-incomplete': return 'the baseline hit the signature cap; "new" may be wrong';
    case 'passing-tests-demoted': return `${count(w.signatures, 'pattern')} seen only in test logs whose own summary reports 0 failures (node:test or TAP "fail 0"); ranked below other patterns of the same severity, since such lines are usually printed by tests that expect the error`;
    case 'future-time': return `${count(w.signatures, 'pattern')} last seen more than a day after now (a wrong clock?)${w.git_window ? '; the git window ends a day after now' : ''}`;
    default: return Object.entries(w).filter(([k]) => k !== 'type').map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' ');
  }
}

function logRow(l) {
  const parsed = l.parsed_share === null || l.parsed_share === undefined ? '-' : l.parsed_share < 1 && Math.round(l.parsed_share * 100) === 100 ? '99.9%' : `${Math.round(l.parsed_share * 100)}%`;
  return `| ${l.id} | ${l.archive ?? '-'} | ${num(l.lines)} | ${parsed} | ${num(l.records)} |`;
}

// Lines with an error word that were not read as records: with no patterns found, "no error patterns" would be false comfort.
function unreadableErrorLines(d) {
  return d.logs.reduce((n, l) => n + (l.error_token_lines ?? 0), 0);
}

const unreliableText = (lines) => `${count(lines, 'line')} with an error word could not be read as records, so this result is unreliable`;

function renderMarkdown(d) {
  const out = [];
  const sigs = d.signatures;
  const n = sigs.length;
  const unreadable = n === 0 ? unreadableErrorLines(d) : 0;
  const headPatterns = n === 0 ? (unreadable ? 'no error patterns read, result unreliable' : 'no error patterns') : count(n, 'error pattern');
  out.push(`# Logtop: ${headPatterns}, ${count(d.totals.records, 'record')}, ${count(d.logs.length, 'log')}`, '');
  if (unreadable) out.push(`**Warning:** ${unreliableText(unreadable)}. Check the log format.`, '');
  const worst = sigs[0];
  if (worst) {
    const timed = worst.count - (worst.no_timestamp_count ?? 0);
    const span = timed > 1 && worst.first_seen ? Date.parse(worst.last_seen) - Date.parse(worst.first_seen) : 0;
    const where = worst.first_seen && timed > 0 ? `${span > 0 ? ` in ${duration(span)}` : ''} (${stamp(worst.first_seen, false)} UTC)` : ', no time on the line';
    out.push(`**Worst:** ${worst.level} ${code(worst.message)}: ${count(worst.count, 'time')}${where}, ${logsText(worst)}${worst.passing_tests_only ? '; seen only in logs with a passing test summary, so it may be expected' : ''}.`, '');
    if (d.views && d.views.widest_impact && d.views.widest_impact.length && d.hosts && d.hosts.known > 0 && d.views.widest_impact[0] !== worst.id) {
      out.push(`**Widest impact:** ${d.views.widest_impact.slice(0, 5).join(', ')} (most hosts hit).`, '');
    }
    if (d.views && d.views.new_since_baseline && d.views.new_since_baseline.length) {
      out.push(`**New since baseline:** ${d.views.new_since_baseline.slice(0, 5).join(', ')}.`, '');
    }
  }
  if (d.correlation) {
    const c = d.correlation;
    out.push(`**Git window:** ${c.since ?? 'open'} to ${c.until ?? 'open'}, ${count(c.commits_considered, 'commit')} considered${c.note ? ` (${c.note})` : ''}.`, '');
  }
  if (n) {
    out.push('| # | Level | Count | When (UTC) | Log | Pattern |', '|---|---|---|---|---|---|');
    for (const s of sigs) out.push(`| ${s.id} | ${s.level} | ${num(s.count)} | ${cell(whenText(s, false))} | ${s.logs.join(', ')} | ${cell(code(s.message))} |`);
    out.push('');
  }
  out.push('## Logs read', '', '| Log | From | Lines | Parsed | Error records |', '|---|---|---|---|---|', ...d.logs.map(logRow), '');
  if (d.baseline) {
    const b = d.baseline;
    out.push(`## Baseline: ${b.new} new, ${b.rising} rising, ${b.falling} falling, ${b.resolved_reliable ? `${b.resolved_total} gone` : 'gone list not reliable (patterns were capped)'}`, '');
    if (b.resolved.length) out.push(...b.resolved.map((r) => `- Gone: ${r.level} ${code(r.message)} (was ${num(r.count)})`), '');
  }
  if (d.bursts.length) {
    out.push('## Bursts', '');
    for (const b of d.bursts) {
      const list = (items) => items.map((x) => `${x.id} ${x.before} -> ${x.during}`).join(', ') || 'none';
      const reason = b.schedule ? ` (${b.reason === 'new-in-schedule' ? 'new' : 'spike'} during schedule ${b.schedule})` : '';
      const span = Date.parse(b.end) - Date.parse(b.start);
      const when = `${stamp(b.start, false)} to ${day(b.end) === day(b.start) ? clock(b.end, false) : stamp(b.end, false)} UTC${span > 0 ? ` (${duration(span)})` : ''}`;
      out.push(`- ${b.id} ${when}: ${count(b.records, 'record')}${reason}; top ${b.top_signatures.map((x) => `${x.id} (${num(x.count)})`).join(', ')}; rose ${list(b.rose)}; went silent ${list(b.fell_silent)}`);
    }
    out.push('');
  }
  const hostLines = [];
  if (d.hosts.quiet.length) hostLines.push(`- Quiet hosts (stopped logging early): ${d.hosts.quiet.map((h) => `${h.host} (last ${h.last_seen})`).join(', ')}`);
  for (const c of d.clock_offsets) hostLines.push(`- Clock offset between ${c.logs.join(' and ')}: ${c.offset_seconds} s over ${count(c.shared_ids, 'shared id')} (${c.likely})`);
  if (hostLines.length) out.push('## Hosts and clocks', '', ...hostLines, '');
  const top = sigs[0] ? sigs[0].level : null;
  for (const s of sigs) {
    out.push(`## ${s.id} ${s.level}: ${s.message}`, '');
    const timed = s.count - (s.no_timestamp_count ?? 0);
    let timeBit = ', no time on the line';
    if (s.first_seen && timed > 0) {
      const span = Date.parse(s.last_seen) - Date.parse(s.first_seen);
      const sameDay = day(s.first_seen) === day(s.last_seen);
      if (timed === 1 || span === 0) timeBit = ` at ${stamp(s.first_seen, true)} UTC`;
      else timeBit = ` from ${sameDay ? clock(s.first_seen, true) : stamp(s.first_seen, true)} to ${sameDay ? clock(s.last_seen, true) : stamp(s.last_seen, true)} UTC (${duration(span)})`;
      if (s.no_timestamp_count) timeBit += `, plus ${s.no_timestamp_count} with no time`;
    }
    out.push(`- ${count(s.count, 'record')}${timeBit}, ${logsText(s)}${s.with_stack ? `; ${s.with_stack} with a stack trace` : ''}.`);
    out.push(`- ${whyRanked(s, top)}`);
    const phrase = searchPhrase(s.message);
    if (phrase) {
      const near = s.first_seen && timed > 0 ? ` near ${day(s.first_seen) === day(s.last_seen) ? clock(s.first_seen, false) : stamp(s.first_seen, false)} UTC` : '';
      out.push(`- Where to look: search ${s.logs.join(', ')} for "${phrase}"${near}.`);
    }
    if (s.hosts.length) out.push(`- Hosts hit: ${s.hosts_hit} (${s.hosts.map((h) => `${h.host} x${num(h.count)}`).join(', ')}).`);
    if (s.affected_ids && typeof s.affected_ids.total === 'number') out.push(`- Distinct ids in its unusual window: ${num(s.affected_ids.total)}${s.affected_ids.capped ? '+' : ''}.`);
    if (s.vs_baseline) out.push(`- Changes since baseline: ${baselineChange(s.vs_baseline, s.count)}`);
    if (s.candidates) {
      if (s.candidates.length === 0) out.push('- Possible commits: none found in the window.');
      else {
        const items = s.candidates.map((c) => `${c.sha.slice(0, 10)} (${c.author_time.slice(0, 16).replace('T', ' ')} UTC, ${commitReason(c.reason)}${c.matched_files ? `, ${count(c.matched_files, 'matching file')}` : ''})`);
        out.push(`- Possible commits (a short list for a reviewer, not a verdict): ${items.join('; ')}`);
      }
    }
    out.push('');
  }
  out.push('## Limits of this report', '');
  let cappedShown = false;
  for (const w of d.warnings) {
    if (w.type === 'signatures-capped') cappedShown = true;
    out.push(`- ${describeWarning(w)} (\`${w.type}\`)`);
  }
  if (!cappedShown && d.truncation.dropped_signatures > 0) {
    out.push(`- ${CAPPED({ ...d.truncation })}`);
  }
  out.push('- Privacy: no log lines or values; patterns keep only common words. Host names are random per run.');
  return `${out.join('\n')}\n`;
}

// One line for the terminal; names no input file and no path.
function summaryLine(d, wroteReport) {
  const worst = d.signatures[0];
  const tail = wroteReport ? ' Report: the --md file.' : ' Add --md <file> for a Markdown report.';
  if (!worst) {
    const unreadable = unreadableErrorLines(d);
    if (unreadable) return `Logtop: no error patterns read in ${count(d.totals.records, 'record')}, but ${unreliableText(unreadable)}.${tail}`;
    return `Logtop: no error patterns in ${count(d.totals.records, 'record')}.${tail}`;
  }
  return `Logtop: ${count(d.signatures.length, 'pattern')}, ${count(d.totals.records, 'record')}; worst ${worst.level} '${worst.message}' x${num(worst.count)} in ${worst.logs.join(', ')}.${tail}`;
}

export { renderMarkdown, summaryLine, describeWarning, duration, searchPhrase };
