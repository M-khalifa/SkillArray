#!/usr/bin/env node
// Deterministic log digest: streams logs, groups errors into signatures and (with --repo) lists candidate git
// commits. Raw log text stays inside the parser: the output holds templates of allowlisted words, counts, times and
// generated ids only. No model calls, no network. Design: ../README.md.

import { createReadStream } from 'node:fs';
import { stat, writeFile, mkdir, readFile, open } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { createGunzip } from 'node:zlib';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { correlate, CorrelateError } from './correlate.mjs';
import { parseStructured, MAX_JSON_CHARS, PRI_LEVELS, isoOf, zoneOk } from './formats.mjs';
import { newBuckets, addToBuckets, removeFromBuckets, noteLineBucket, analyzeSignatures, quietHosts, clockOffsets, SEVERITY } from './analyze.mjs';
import { extractIds } from './ids.mjs';
import { templateOf, validTemplate, isHint, hidesHint, disguisedForm, PH } from './template.mjs';
import { hasZipMagic, readZipDirectory, openZipEntry, ZipFormatError } from './zip.mjs';

const SCHEMA = 'logtop-digest/2';
const MAX_SEVERITY = Math.max(...Object.values(SEVERITY));
const DEFAULT_MAX_SIGNATURES = 200;
const MAX_RAW_LINE_CHARS = 2000;
const MAX_FRAMES_PER_RECORD = 100;
const MAX_LIST = 20;
const MAX_DROPPED_TRACKED = 10000;
const DEFAULT_TIME_BUDGET_MS = 540000;
const RISE_FACTOR = 2;
const TREND_MIN_COUNT = 5;
const MAX_RESOLVED_LISTED = 50;
const MAX_IDS_PER_FILE = 50000;
const MAX_IDS_TRACKED = 200000;
const MAX_ID_RECS_PER_SIG = 5000;
const MAX_SIG_HOSTS_LISTED = 10;
const MAX_ID_LINES = 14;
const PARSED_SHARE_MIN = 0.95;
const MAX_HOSTS_TRACKED = 20000;
const MAX_HOSTS_PER_SIG = 1000;

class DigestError extends Error {}

// Node error codes that may be printed or written; any other code is reported as 'read-failed'.
const KNOWN_ERROR_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'EMFILE', 'ENFILE', 'EIO', 'EBUSY', 'ELOOP',
  'ENAMETOOLONG', 'EAGAIN', 'EINVAL', 'ENOSPC', 'EBADF', 'ETIMEDOUT', 'EROFS', 'ENODEV', 'ENXIO', 'EFBIG', 'EOVERFLOW', 'ECONNRESET',
  'EPIPE', 'Z_DATA_ERROR', 'Z_BUF_ERROR', 'Z_MEM_ERROR', 'Z_STREAM_ERROR', 'Z_NEED_DICT', 'Z_VERSION_ERROR', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_ZIP_CRC', 'ERR_ZIP_SIZE']);

// A count read from a --baseline file: a JSON integer from 0 to MAX_BASELINE_COUNT, else 0.
const MAX_BASELINE_COUNT = 1e12;
function boundedCount(v) {
  return Number.isSafeInteger(v) && v >= 0 && v <= MAX_BASELINE_COUNT ? v : 0;
}

function errorCode(err) {
  const c = err && typeof err.code === 'string' ? err.code : '';
  return KNOWN_ERROR_CODES.has(c) ? c : 'read-failed';
}

function printUsageAndExit(code) {
  process.stderr.write(
    `Usage: node scripts/digest.mjs --log <file> [--log <file>...] --out <digest.json>\n` +
      `  [--md <digest.md>] [--repo <git repo> [--since <ISO time or commit>]]\n` +
      `  [--max-signatures N] [--year YYYY] [--time-budget SECONDS] [--baseline <earlier digest.json>]\n\n` +
      `The digest holds no original log text: messages become templates of common words, values and names are removed.\n` +
      `--log: a log file, .gz or .zip archive; repeat for several. Read line by line, never loaded whole.\n` +
      `--out: digest JSON path (parent folders are created).\n` +
      `--md: also write a Markdown version.\n` +
      `--repo/--since: list candidate commits per signature; --since needs --repo.\n` +
      `--max-signatures: default ${DEFAULT_MAX_SIGNATURES}.\n` +
      `--year: year for syslog timestamps (no year in the line). Default: the log file's modified year.\n` +
      `--baseline: an earlier digest (same logtop version) of the same system; marks errors that are new since then.\n` +
      `--time-budget: stop reading after this many seconds (default ${DEFAULT_TIME_BUDGET_MS / 1000}); the unread rest is reported in warnings.\n` +
      `Timestamps without a zone are read as UTC.\n`
  );
  process.exit(code);
}

function parseArgs(argv) {
  const args = {
    logs: [], out: null, md: null, repo: null, since: null,
    maxSignatures: DEFAULT_MAX_SIGNATURES, year: null,
    timeBudgetMs: DEFAULT_TIME_BUDGET_MS, baseline: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    const takeValue = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new DigestError(`${tok} requires a value`);
      return v;
    };
    const takeInt = (min) => {
      const v = takeValue();
      if (!/^[0-9]+$/.test(v) || Number(v) < min) throw new DigestError(`${tok} must be an integer >= ${min}`);
      return Number(v);
    };
    if (tok === '--log') args.logs.push(takeValue());
    else if (tok === '--out') args.out = takeValue();
    else if (tok === '--md') args.md = takeValue();
    else if (tok === '--repo') args.repo = takeValue();
    else if (tok === '--since') args.since = takeValue();
    else if (tok === '--no-mask' || tok === '--max-sample-lines') throw new DigestError(`${tok} was removed: the digest holds no log text, so there is nothing to unmask or sample`);
    else if (tok === '--max-signatures') args.maxSignatures = takeInt(1);
    else if (tok === '--year') args.year = takeInt(1970);
    else if (tok === '--baseline') args.baseline = takeValue();
    else if (tok === '--time-budget') args.timeBudgetMs = takeInt(1) * 1000;
    else if (tok === '-h' || tok === '--help') printUsageAndExit(0);
    else throw new DigestError(`unrecognized argument (argument ${i + 1})`);
  }
  if (args.logs.length === 0) throw new DigestError('at least one --log <file> is required');
  if (!args.out) throw new DigestError('--out <digest.json> is required');
  if (args.since && !args.repo) throw new DigestError('--since needs --repo');
  return args;
}

// ---------- timestamps ----------

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const LEVEL_WORDS = new Set(['FATAL', 'CRITICAL', 'CRIT', 'SEVERE', 'ERROR', 'WARN', 'WARNING', 'INFO', 'DEBUG', 'TRACE', 'NOTICE']);
// short level codes are never read as a time zone name after a timestamp (`10:00:10 ERR db failed`)
const NOT_ZONE = new Set([...LEVEL_WORDS, 'ERR', 'ERRO', 'EROR', 'WRN', 'FTL', 'CRT', 'INF', 'DBG', 'DEBU', 'TRC', 'TRAC', 'VRB', 'FAIL',
  'PANIC', 'EMERG', 'ALERT', 'FINE', 'FINER']);
const ISO_RE = /^\s*[[(<]?\s*(\d{4})[-/](\d{2})[-/](\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,9}))?(Z|[+-]\d{2}(?::?\d{2})?)?(?!\d)/;
const SYSLOG_RE = /^\s*(?:<\d+>)?([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})(?!\d)/;
const APACHE_TS_RE = /^\[[A-Z][a-z]{2} ([A-Z][a-z]{2}) (\d{1,2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))? (\d{4})\]/;
const YEAR_WRAP_MONTHS = 6;
const ANCHOR_SCAN_LINES = 5000;
const SYSLOG_START_RE = /^\s*(?:<\d+>)?[A-Z][a-z]{2}\s/;

function zoneOffsetMs(z) {
  if (!z || z === 'Z') return 0;
  const sign = z[0] === '-' ? -1 : 1;
  const digits = z.slice(1).replace(':', '');
  return sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4) || '0')) * 60000;
}

function validParts(y, mo, d, h, mi, s) {
  if (y < 1970 || mo < 1 || mo > 12 || h > 23 || mi > 59 || s > 59) return false;
  const day = new Date(Date.UTC(y, mo - 1, d));
  return day.getUTCMonth() === mo - 1 && day.getUTCDate() === d;
}

// A date of a known shape that does not exist (2026-02-30, month 13): no time, and counted as an invalid date.
function invalidTs(text, kind) {
  return { ms: null, text, kind, unknownZone: null, invalid: true };
}

function parseIso(head) {
  const t = readIso(head);
  return t && t.invalid ? null : t;
}

function readIso(head) {
  const m = ISO_RE.exec(head);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number);
  if (!validParts(y, mo, d, h, mi, s)) return invalidTs(m[0], 'iso');
  const frac = m[7] ? Math.round(Number(`0.${m[7]}`) * 1000) : 0;
  let end = m[0].length;
  let zone = m[8] ?? null;
  let unknownZone = null;
  if (zone === null) {
    const rest = head.slice(end);
    let z;
    if ((z = /^ (Z|UTC|GMT)(?![A-Za-z])/.exec(rest))) {
      zone = 'Z';
      end += z[0].length;
    } else if ((z = /^ ([+-]\d{2}:\d{2})(?!\d)/.exec(rest))) {
      zone = z[1];
      end += z[0].length;
    } else if ((z = /^ ([+-]\d{4})(?!\d)/.exec(rest))) {
      unknownZone = z[1];
      end += z[0].length;
    } else if ((z = /^ ([A-Z]{3,5})(?![A-Za-z])/.exec(rest)) && !NOT_ZONE.has(z[1])) {
      unknownZone = z[1];
      end += z[0].length;
    }
  }
  if (zone !== null && !zoneOk(zone)) {
    unknownZone = zone;
    zone = null;
  }
  const close = /^[\])>]/.exec(head.slice(end));
  if (close) end += 1;
  const ms = Date.UTC(y, mo - 1, d, h, mi, s, frac) - zoneOffsetMs(zone);
  return { ms, text: head.slice(0, end), kind: 'iso', unknownZone };
}

// `yearArg` is a number, or a per-file context { year, prevMonth, rolled, mtimeMs } that follows
// December to January rollovers (syslog lines carry no year).
function syslogYear(yearArg, mon, day) {
  if (typeof yearArg === 'number') return { year: yearArg };
  const c = yearArg;
  if (c.prevMonth === null) {
    if (c.anchorMs !== null) {
      let best = c.year;
      const candidates = c.lineNo > c.anchorLine ? [c.year + 1] : [c.year - 1, c.year + 1];
      for (const y of candidates) {
        if (Math.abs(Date.UTC(y, mon, day, 12) - c.anchorMs) < Math.abs(Date.UTC(best, mon, day, 12) - c.anchorMs)) best = y;
      }
      return { year: best, first: true };
    }
    if (c.tail) {
      const later = mon > c.tail.mon || (mon === c.tail.mon && day > c.tail.day);
      return { year: later ? c.tail.year - 1 : c.tail.year, first: true };
    }
    if (c.mtimeMs !== null && Date.UTC(c.year, mon, day) > c.mtimeMs + 86400000) return { year: c.year - 1, first: true };
    return { year: c.year };
  }
  if (c.prevMonth - mon > YEAR_WRAP_MONTHS) return { year: c.year + 1, rolled: true };
  if (c.rolled && mon - c.prevMonth > YEAR_WRAP_MONTHS) return { year: c.year - 1, late: true };
  return { year: c.year };
}

function isLeap(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function acceptSyslog(c, ts) {
  if (typeof c === 'number' || ts.kind !== 'syslog' || ts.invalid) return;
  c.years.add(ts.year);
  c.lastYear = ts.year;
  if (ts.first || ts.rolled) c.year = ts.year;
  if (ts.rolled) c.rolled = true;
  if (!ts.late) c.prevMonth = ts.mon;
}

function parseSyslog(head, yearArg) {
  const m = SYSLOG_RE.exec(head);
  if (!m) return null;
  const mon = MONTHS[m[1].toLowerCase()];
  if (mon === undefined) return null;
  let y = syslogYear(yearArg, mon, +m[2]);
  if (mon === 1 && +m[2] === 29 && !isLeap(y.year)) {
    let ly = y.year - 1;
    while (!isLeap(ly)) ly -= 1;
    const c = yearArg;
    // Re-anchor to the leap year only when nothing earlier in the file contradicts it.
    if (typeof c !== 'number' && c.prevMonth !== null && c.lastYear !== ly) {
      return { ms: null, text: m[0].trimStart(), kind: 'syslog', unknownZone: null, invalid: true };
    }
    y = { year: ly, first: true };
  }
  // --year past 9999 (or a year rolled past it): the line is a record whose time cannot be written
  if (y.year > 9999) return { ms: null, text: m[0].trimStart(), kind: 'syslog', unknownZone: null, invalid: true };
  if (!validParts(y.year, mon + 1, +m[2], +m[3], +m[4], +m[5])) return null;
  // `<PRI>` before the date: its severity (PRI & 7) gives the level when the message has no level word.
  const lt = head.indexOf('<');
  const pri = lt >= 0 && lt < 4 ? /^\s*<(\d{1,3})>/.exec(head) : null;
  const sev = pri ? Number(pri[1]) & 7 : null;
  return { ms: Date.UTC(y.year, mon, +m[2], +m[3], +m[4], +m[5]), text: m[0].trimStart(), kind: 'syslog', unknownZone: null, mon, sev, ...y };
}

function parseApacheTs(head) {
  const m = APACHE_TS_RE.exec(head);
  if (!m) return null;
  const mon = MONTHS[m[1].toLowerCase()];
  const [d, h, mi, s, y] = [m[2], m[3], m[4], m[5], m[7]].map(Number);
  if (mon === undefined || !validParts(y, mon + 1, d, h, mi, s)) return null;
  const frac = m[6] ? Math.round(Number(`0.${m[6]}`) * 1000) : 0;
  return { ms: Date.UTC(y, mon, d, h, mi, s, frac), text: m[0], kind: 'apache', unknownZone: null };
}

// 01-Mar-2026 (Tomcat), 01-03-2026 and 01.03.2026 (day first), 3/1/2026 10:00:12 AM (US, month first).
const DMY_RE = /^\s*[[(]?(\d{1,2})([-./])(\d{1,2}|[A-Za-z]{3})\2(\d{4})[ T](\d{1,2}):(\d{2}):(\d{2})(?:[.,](\d{1,9}))?(?: ?([AaPp][Mm])(?![A-Za-z]))?[\])]?(?![\d:])/;
const COMPACT_RE = /^\s*(\d{4})(\d{2})(\d{2})[ T](\d{2}):?(\d{2}):?(\d{2})(?:[.,](\d{1,9}))?Z?(?![\d:])/;
const RFC1123_RE = /^\s*(?:[A-Z][a-z]{2},?\s+)?(\d{1,2})\s+([A-Z][a-z]{2})\s+(\d{4})\s+(\d{2}):(\d{2}):(\d{2})(?:\s+(GMT|UTC|Z|[+-]\d{4}))?(?![\w:])/;
// klog: E0301 10:00:15.123456 (level letter, month, day; no year: the file's syslog year is used)
const KLOG_RE = /^([IWEF])(\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{6})(?=\s)/;
const KLOG_LEVELS = { W: 'WARN', E: 'ERROR', F: 'FATAL' };

function fracMs(f) {
  return f ? Math.round(Number(`0.${f}`) * 1000) : 0;
}

function partsTs(text, kind, y, mo, d, h, mi, s, frac, offsetMs = 0) {
  if (!validParts(y, mo, d, h, mi, s)) return invalidTs(text, kind);
  return { ms: Date.UTC(y, mo - 1, d, h, mi, s, fracMs(frac)) - offsetMs, text, kind, unknownZone: null };
}

// Less common date shapes, tried only when no ISO, syslog or Apache time starts the line.
function parseOtherDate(head, year) {
  let m = KLOG_RE.exec(head);
  if (m) {
    const y = typeof year === 'number' ? year : year.year;
    const t = partsTs(m[0], 'klog', y, +m[2], +m[3], +m[4], +m[5], +m[6], m[7]);
    return { ...t, level: KLOG_LEVELS[m[1]] ?? null };
  }
  if ((m = DMY_RE.exec(head))) {
    const named = /[A-Za-z]/.test(m[3]);
    const mon = named ? (MONTHS[m[3].toLowerCase()] ?? -1) + 1 : null;
    const [mo, d] = named ? [mon, +m[1]] : m[2] === '/' ? [+m[1], +m[3]] : [+m[3], +m[1]];
    let h = +m[5];
    if (m[9]) {
      const pm = /p/i.test(m[9]);
      if (h > 12 || h === 0) return invalidTs(m[0], 'dmy');
      h = (h % 12) + (pm ? 12 : 0);
    }
    return partsTs(m[0], 'dmy', +m[4], mo, d, h, +m[6], +m[7], m[8]);
  }
  if ((m = COMPACT_RE.exec(head))) return partsTs(m[0], 'compact', +m[1], +m[2], +m[3], +m[4], +m[5], +m[6], m[7]);
  if ((m = RFC1123_RE.exec(head))) {
    const mon = MONTHS[m[2].toLowerCase()];
    if (mon === undefined) return null;
    const bad = m[7] && !zoneOk(m[7]);
    const off = m[7] && /^[+-]/.test(m[7]) && !bad ? zoneOffsetMs(m[7]) : 0;
    const t = partsTs(m[0], 'rfc1123', +m[3], mon + 1, +m[1], +m[4], +m[5], +m[6], null, off);
    return bad && !t.invalid ? { ...t, unknownZone: m[7] } : t;
  }
  return null;
}

// Returns { ms, text, kind, unknownZone } or null. Anchored at the line start; `year` is only for syslog and klog lines.
// A syslog date that does not exist in the year gives invalid: true; any other date that does not exist gives null.
function parseTimestamp(line, year = new Date().getUTCFullYear()) {
  const t = readTimestamp(line, year);
  return t && t.invalid && t.kind !== 'syslog' ? null : t;
}

// Like parseTimestamp, but a date of a known shape that does not exist, or a time past 9999-12-31T23:59:59Z (an
// offset or --year moved it there), gives { ms: null, invalid: true }.
function readTimestamp(line, year) {
  const t = readAnyTimestamp(line, year);
  if (t && !t.invalid && !(t.ms < ISO_END_MS)) return { ...t, ms: null, unknownZone: null, invalid: true };
  return t;
}
const ISO_END_MS = Date.UTC(10000, 0, 1);

function readAnyTimestamp(line, year) {
  const head = line.slice(0, 120);
  if (SYSLOG_START_RE.test(head)) {
    const s = parseSyslog(head, year);
    if (s) return s;
  }
  if (head.charCodeAt(0) === 91) {
    const a = parseApacheTs(head);
    if (a) return a;
  }
  return readIso(head) ?? parseOtherDate(head, year);
}

// ---------- levels and record shapes ----------

const WORD_LEVEL_RE = /(?<![A-Za-z0-9_])(FATAL|CRITICAL|SEVERE|ERROR|WARN(?:ING)?|INFO|DEBUG|TRACE|NOTICE)(?![A-Za-z0-9_])/;
const BRACKET_LEVEL_RE = /\[(?:\w+:)?(fatal|crit|critical|error|warn|warning|info|debug|notice|emerg|alert|err|eror|erro|wrn|ftl|crt)\]/i;
// A level word in any letter case right where the level column starts: after the timestamp (`<ts>\terror\t`, `<ts> warn`), or at
// the start of an untimed line when a colon follows (.NET `fail:`, `error:`, `warn:`).
const LEAD_LEVEL_RE = /^[\s|,\]-]*[[(<]?(fatal|panic|critical|crit|severe|error|erro|eror|err|warn|warning|emerg|alert|fail)[\])>]?(?=([\s:|,[]|$))/i;
const KV_LEVEL_RE = /(?:^|[\s,;])(?:level|severity|lvl|loglevel)[ \t]*[=:][ \t]*"?(fatal|panic|critical|crit|severe|error|erro|eror|err|warn|warning|emerg|alert)(?![A-Za-z])/i;
const LEVEL_OF_WORD = { FATAL: 'FATAL', PANIC: 'FATAL', EMERG: 'FATAL', ALERT: 'FATAL', FTL: 'FATAL', CRITICAL: 'CRITICAL', CRIT: 'CRITICAL', CRT: 'CRITICAL',
  ERROR: 'ERROR', SEVERE: 'ERROR', ERR: 'ERROR', ERRO: 'ERROR', EROR: 'ERROR', FAIL: 'ERROR', WARN: 'WARN', WARNING: 'WARN', WRN: 'WARN' };
const NON_ERROR_LEVELS = new Set(['INFO', 'INFORMATION', 'INF', 'DEBUG', 'DEBU', 'DBG', 'TRACE', 'TRAC', 'TRC', 'NOTICE', 'VERBOSE', 'VRB',
  'FINE', 'FINER', 'FINEST', 'CONFIG']);
// java.util.logging levels that are also ordinary words: a level only in upper case
const UPPER_ONLY_LEVELS = new Set(['FINE', 'FINER', 'FINEST', 'CONFIG']);
const LEVEL_COLUMN_SCAN = 512;
const MAX_CONTEXT_GROUPS = 12;

// The level column after a timestamp: skips context groups such as [main] or (tenant=x) and returns
// { level, index, length } for an error level word, { level: null } for an explicit non-error level word, or null.
function levelColumn(rest, offset) {
  const s = rest.length > LEVEL_COLUMN_SCAN ? rest.slice(0, LEVEL_COLUMN_SCAN) : rest;
  let i = 0;
  for (let groups = 0; groups <= MAX_CONTEXT_GROUPS; groups++) {
    while (i < s.length && ' \t|,-'.includes(s[i])) i++;
    const open = s[i];
    const close = open === '[' ? ']' : open === '(' ? ')' : null;
    const start = close ? i + 1 : i;
    let end = start;
    while (end < s.length && /[A-Za-z]/.test(s[end])) end++;
    const raw = s.slice(start, end);
    const word = raw.toUpperCase();
    const after = s[end];
    const wordEnds = close ? after === close || after === ':' : after === undefined || ' \t:|,['.includes(after);
    if (word && wordEnds) {
      if (NON_ERROR_LEVELS.has(word) && (raw === word || !UPPER_ONLY_LEVELS.has(word))) return { level: null };
      const level = LEVEL_OF_WORD[word];
      if (level && word !== 'FAIL') return { level, index: offset + (close ? start - 1 : start), length: end - start + (close ? 2 : 0), lead: true };
    }
    if (!close) return null;
    const shut = s.indexOf(close, i + 1);
    if (shut < 0) return null;
    i = shut + 1;
  }
  return null;
}

// `text` is the part of the line after its timestamp (`timed`) or the whole untimed line. Returns { level, index, length } or null.
function leadLevel(text, timed) {
  const m = LEAD_LEVEL_RE.exec(text);
  if (m) {
    const w = m[1].toUpperCase();
    if ((timed || m[2] === ':') && (w !== 'FAIL' || m[2] === ':')) return { level: LEVEL_OF_WORD[w], index: m.index + m[0].length - m[1].length, length: m[1].length, lead: true };
  }
  if (!timed) return null;
  const kv = KV_LEVEL_RE.exec(text.slice(0, 100));
  return kv ? { level: LEVEL_OF_WORD[kv[1].toUpperCase()], index: -1, length: 0, lead: true } : null;
}
const LEVEL_START_RE = /^\s*\[?(?:FATAL|CRITICAL|SEVERE|ERROR|WARN(?:ING)?|INFO|DEBUG|TRACE|NOTICE)\]?[:\s]/;
// Python logging without a time (`%(levelname)s - %(message)s`).
const DASH_LEVEL_RE = /^(?:CRITICAL|FATAL|ERROR|WARNING|WARN|INFO|DEBUG|NOTICE|TRACE) - /;
// An untimed line is a record start only when a level word opens it (after optional brackets).
const UNTIMED_LEVEL_RE = /^\s*[[(<]?\s*(?:FATAL|CRITICAL|CRIT|SEVERE|ERROR|WARN(?:ING)?|EMERG|ALERT)\s*[\])>]?(?::|\s|$)|^\s*\[(?:fatal|crit|critical|error|warn|warning|emerg|alert|err|eror|wrn|ftl|crt)\]/i;
const EXC_START_RE = /^(?:Exception in thread "[^"]*" )?(?:[\w$]+\.)*(?:[A-Z][\w$]*)?(?:Error|Exception|ExceptionGroup)(?:: |:$|$)/;
const TRACE_HEADER_RE = /^Traceback \(most recent call last\):/;
const GROUP_HEADER_RE = /^\s*\+\s+Exception Group Traceback \(most recent call last\):/;
const GROUP_LINE_RE = /^\s*[+|]/;
const CHAIN_NOTE_RE = /^(?:During handling of the above exception|The above exception was the direct cause)/;
const CAUSED_BY_RE = /^Caused by:/;
const PKG_SUFFIX = String.raw`\s*(?:~?\[[^\]]*\])?\s*$`;
const JAVA_FRAME_RE = new RegExp(String.raw`^\s+at\s+([\w$.<>/]+)\(([^()]*)\)${PKG_SUFFIX}`);
const SHAPED_FRAME_RE = new RegExp(String.raw`^\s+at\s+.*\((?:<anonymous>|native|Native Method|Unknown Source|node:[^()]+|[^()]*\.[A-Za-z0-9_]{1,10}(?::\d+)*)\)${PKG_SUFFIX}`);
const JDK_FUNCTION_RE = /^(?:[\w.$-]+\/)?(?:java|javax|sun|jdk)\./;

// Returns { level, index, length } for an error-class level, else null.
function detectLevel(line) {
  const prefix = line.slice(0, 120);
  const a = WORD_LEVEL_RE.exec(prefix);
  const b = BRACKET_LEVEL_RE.exec(prefix);
  let hit = null;
  if (a && (!b || a.index <= b.index)) hit = { word: a[1], index: a.index, length: a[1].length };
  else if (b) hit = { word: b[1], index: b.index, length: b[0].length };
  if (!hit) return null;
  const level = LEVEL_OF_WORD[hit.word.toUpperCase()] ?? null;
  return level ? { level, index: hit.index, length: hit.length } : null;
}

function parseFrame(line) {
  let m = /^\s*File "([^"]+)", line (\d+)(?:, in (.+))?$/.exec(line);
  if (m) return { file: m[1], line: Number(m[2]), function: m[3] ?? null };
  m = JAVA_FRAME_RE.exec(line);
  if (m) {
    const inner = /^([^:]+?)(?::(\d+))?$/.exec(m[2]);
    if (inner && /\.\w+$/.test(inner[1])) {
      return { file: inner[1], line: inner[2] ? Number(inner[2]) : null, function: m[1] };
    }
    return null;
  }
  m = /^\s+at\s+(?:async\s+)?(?:(.+?)\s+\()?([^\s()][^()]*?):(\d+)(?::(\d+))?\)?\s*$/.exec(line);
  if (m && /\.[A-Za-z0-9_]{1,10}$/.test(m[2])) return { file: m[2], line: Number(m[3]), function: m[1] ?? null };
  return null;
}

// A real stack-frame shape; "  at least 3 retries:5" is not one.
function isFrameLine(line) {
  if (/^\s*\.\.\. \d+ (?:more|common frames omitted)/.test(line)) return true;
  if (/^\s+File "/.test(line)) return true;
  if (!/^\s+at\s/.test(line)) return false;
  return parseFrame(line) !== null || SHAPED_FRAME_RE.test(line);
}

function isJdkFrame(f) {
  return f.function !== null && f.function !== undefined && JDK_FUNCTION_RE.test(f.function);
}

function usableFrame(f) {
  return f && f.file && !f.file.startsWith('<') && !f.file.startsWith('node:');
}

// ---------- scanning ----------

// Raw record text stays in these parser-side records; commitRecord turns each one into template, counts and times.
function newRecord(level, ts, headline, bare, line, logFile, host = null) {
  return {
    level, ts, host, headline, bare, exc: null, rootCause: null, inGroup: false, pyTrace: false, hadTrace: false, chainPending: false, blank: false,
    head: [line], frames: [], logFile,
  };
}

// Python 3.11 ExceptionGroup output: "+ ..." separators and "| ..." text. The first unindented
// exception line is the group itself; frames of the sub-tracebacks are collected too.
function absorbGroupLine(rec, line) {
  if (/^\s*\+/.test(line)) return;
  const inner = line.replace(/^\s*\|\s?/, '');
  const fr = parseFrame(inner);
  if (fr) {
    if (rec.frames.length < MAX_FRAMES_PER_RECORD) rec.frames.push(fr);
  } else if (rec.exc === null && !/^\s/.test(inner) && EXC_START_RE.test(inner)) rec.exc = inner.trim();
}

// The first lines of a record are kept (inside the parser) only to count the ids they carry.
function addLine(rec, line) {
  if (rec.head.length < MAX_ID_LINES) rec.head.push(line);
}

// The program tag after a syslog host (`sshd[22]:`, `kernel:`), or `app[web.1]:` after any timestamp.
const SYSLOG_TAG_RE = /^[\w./-]+(?:\[[^\]\s]*\])?:\s+/;
const PID_TAG_RE = /^[\w./-]+\[[^\]\s]*\]:\s+/;

// A syslog "tag" that is really a level word (`host1 error: disk full`) is kept.
const LEVEL_TAG_RE = /^(?:fatal|panic|critical|crit|severe|error|erro|eror|err|warn|warning|emerg|alert|fail|info|information|notice|debug|trace|verbose)(?:\[[^\]\s]*\])?:/i;

// The text after a line's timestamp, without the syslog host and program tag (`sshd[22]:`) or an `app[pid]:` tag.
function timedRest(line, ts) {
  const s = line.replace(ts.text, ' ');
  if (ts.kind !== 'syslog') return s.replace(/^\s+/, '').replace(PID_TAG_RE, '');
  const t = s.replace(/^\s*(?:<\d+>)?\s*\S+\s+/, '');
  return LEVEL_TAG_RE.test(t) ? t : t.replace(SYSLOG_TAG_RE, '');
}

function headlineOf(line, ts, lv) {
  let s = ts ? timedRest(line, ts) : line.replace(TIME_ONLY_RE, ' ');
  if (lv) {
    const idx = detectLevel(s) ?? (lv.lead ? leadLevel(s, Boolean(ts)) : null);
    if (idx && idx.index >= 0) s = `${s.slice(0, idx.index)} ${s.slice(idx.index + idx.length)}`;
  }
  return s.replace(/^[\s\-:|,]+/, '').trim();
}

// Public signature text: allowlisted templates of the headline, the exception line and the root cause.
// Suppression is counted once per record and reason, so the length or shape of a hidden value never changes a count.
const WORD_IN_TEMPLATE_RE = /[A-Za-z]{2}/;

function signatureTemplate(state, rec) {
  const parts = rec.bare ? [[rec.exc ?? rec.headline, '']] : [[rec.headline, ''], [rec.exc, ' :: '], [rec.rootCause, ' | caused by: ']];
  let text = '';
  let cut = false;
  let variable = false;
  for (const [raw, join] of parts) {
    if (join && !raw) continue;
    const t = templateOf(raw ?? '');
    text += join + t.text;
    cut ||= t.cut;
    variable ||= t.variable;
  }
  if (cut) state.suppressed.secret_key_cut += 1;
  if (variable) state.suppressed.variable_tokens += 1;
  if (!WORD_IN_TEMPLATE_RE.test(text.split(PH).join(' ').split('<redacted>').join(' '))) state.suppressed.no_word_templates += 1;
  return text;
}

function pushUnique(list, value) {
  if (value && !list.includes(value) && list.length < MAX_LIST) list.push(value);
}

function newState(opts) {
  return {
    opts,
    sigs: new Map(),
    dropped: new Set(),
    droppedCapped: false,
    droppedOccurrences: 0,
    levelCounts: {},
    droppedByLevel: {},
    logs: [],
    archives: [],
    buckets: newBuckets(),
    lineRange: { start: null, end: null },
    hostStats: new Map(),
    hostAlias: new Map(),
    hostsCapped: false,
    multiFile: false,
    idIndex: new Map(),
    idsCapped: false,
    suppressed: { secret_key_cut: 0, variable_tokens: 0, secret_value_lines: 0, no_word_templates: 0 },
    repoHints: opts.repo ? new Map() : null,
  };
}

// Host names never leave the parser: each one gets a random per-run pseudonym (never derived from the name).
function hostAlias(state, raw) {
  if (!raw) return null;
  const known = state.hostAlias.get(raw);
  if (known) return known;
  if (state.hostAlias.size >= state.opts.maxHosts) {
    state.hostsCapped = true;
    return null;
  }
  const used = new Set(state.hostAlias.values());
  let alias;
  do alias = `HOST-${randomBytes(3).toString('hex')}`;
  while (used.has(alias));
  state.hostAlias.set(raw, alias);
  return alias;
}

const DANGLING_SCHEMES = new Set(['bearer', 'basic', 'digest', 'negotiate', 'ntlm']);
const KEY_CHAR_RE = /[\p{L}\p{N}_.-]/u;
// = : > and their fullwidth, small and ratio forms
const KEY_SEPS = '=:>＝：﹕∶꞉﹦';

// True when the line ends with a secret-like key and its separator (password=, Cookie:, token =>) or an auth scheme
// (Authorization: Bearer): its value is on the next line.
function endsWithSecretKey(line) {
  let i = line.length - 1;
  while (i >= 0 && (line[i] === ' ' || line[i] === '\t')) i--;
  if (i < 0) return false;
  if (!KEY_SEPS.includes(line[i])) {
    const word = /[A-Za-z]{4,9}$/.exec(line.slice(Math.max(0, i - 8), i + 1));
    if (word !== null && DANGLING_SCHEMES.has(word[0].toLowerCase())) return true;
    const last = /\S{4,40}$/.exec(line.slice(Math.max(0, i - 39), i + 1));
    return last !== null && DANGLING_SCHEMES.has(disguisedForm(last[0]));
  }
  while (i >= 0 && (KEY_SEPS.includes(line[i]) || ' \t"\''.includes(line[i]))) i--;
  const end = i + 1;
  while (i >= 0 && end - i <= 80 && KEY_CHAR_RE.test(line[i])) i--;
  if (end - i > 1 && isHint(line.slice(i + 1, end))) return true;
  // a disguised key (Cyrillic letters, pas%73word, &#115;) is read as its whole token
  let k = end;
  while (k > 0 && end - k < 80 && !/\s/.test(line[k - 1]) && !KEY_SEPS.includes(line[k - 1]) && !'"\''.includes(line[k - 1])) k--;
  return k < end && hidesHint(line.slice(k, end));
}

// Id values never leave the parser: each distinct value becomes a run-local number.
function internId(state, raw) {
  const known = state.idIndex.get(raw);
  if (known !== undefined) return known;
  if (state.idIndex.size >= state.opts.maxIds) {
    state.idsCapped = true;
    return null;
  }
  state.idIndex.set(raw, state.idIndex.size);
  return state.idIndex.size - 1;
}

// The signature `key` in the output: 12 hex characters of the SHA-1 of `level|template`.
function sigHash(key) {
  return createHash('sha1').update(key).digest('hex').slice(0, 12);
}

function noteDropped(state, key, level, n) {
  state.droppedOccurrences += n;
  state.droppedByLevel[level] = (state.droppedByLevel[level] ?? 0) + n;
  if (!state.dropped.has(key)) {
    if (state.dropped.size < MAX_DROPPED_TRACKED) state.dropped.add(key);
    else state.droppedCapped = true;
  }
}

// At the cap, a new signature may replace the least severe, least frequent kept one, but only if it is more severe.
function evictionVictim(state, level) {
  if (SEVERITY[level] >= MAX_SEVERITY) return null;
  let victim = null;
  for (const s of state.sigs.values()) {
    if (SEVERITY[s.level] <= SEVERITY[level]) continue;
    if (!victim || SEVERITY[s.level] > SEVERITY[victim.level] || (s.level === victim.level && (s.count < victim.count || (s.count === victim.count && s.key > victim.key)))) victim = s;
  }
  return victim;
}

function dropSignature(state, sig) {
  state.sigs.delete(sig.key);
  if (state.repoHints) state.repoHints.delete(sig.key);
  state.buckets.sigMaps.delete(sig.buckets);
  removeFromBuckets(state.buckets, sig.buckets);
  noteDropped(state, sig.key, sig.level, sig.count);
}

function commitRecord(state, rec, fileStat) {
  fileStat.records += 1;
  if (rec.ts === null) fileStat.no_timestamp_records += 1;
  const sigText = signatureTemplate(state, rec);
  const key = `${rec.level}|${sigText}`;
  let sig = state.sigs.get(key);
  state.levelCounts[rec.level] = (state.levelCounts[rec.level] ?? 0) + 1;
  if (!sig) {
    if (state.sigs.size >= state.opts.maxSignatures) {
      const victim = evictionVictim(state, rec.level);
      if (victim) dropSignature(state, victim);
      else {
        noteDropped(state, key, rec.level, 1);
        return;
      }
    }
    state.dropped.delete(key);
    sig = {
      key, hash: sigHash(key), level: rec.level, message: sigText, count: 0, first_seen_ms: null, last_seen_ms: null,
      no_timestamp_count: 0, after_non_error_count: 0, with_stack_count: 0, logs: [],
      buckets: new Map(), hosts: new Map(), idRecs: [], idRecsDropped: 0,
    };
    state.sigs.set(key, sig);
    state.buckets.sigMaps.add(sig.buckets);
    if (state.repoHints) state.repoHints.set(key, { source_files: [], match_text: [rec.headline, rec.exc, rec.rootCause].filter(Boolean).join('\n') });
  }
  sig.count += 1;
  if (rec.afterNonError) sig.after_non_error_count += 1;
  if (rec.frames.length) sig.with_stack_count += 1;
  if (rec.ts !== null) {
    const ids = extractIds(rec.head.join('\n')).map((v) => internId(state, v)).filter((n) => n !== null);
    if (ids.length) {
      if (sig.idRecs.length < MAX_ID_RECS_PER_SIG) sig.idRecs.push([rec.ts, ids]);
      else sig.idRecsDropped += 1;
    }
  }
  if (rec.host && (sig.hosts.has(rec.host) || sig.hosts.size < MAX_HOSTS_PER_SIG)) sig.hosts.set(rec.host, (sig.hosts.get(rec.host) ?? 0) + 1);
  if (rec.ts === null) sig.no_timestamp_count += 1;
  else {
    if (sig.first_seen_ms === null || rec.ts < sig.first_seen_ms) sig.first_seen_ms = rec.ts;
    if (sig.last_seen_ms === null || rec.ts > sig.last_seen_ms) sig.last_seen_ms = rec.ts;
    addToBuckets(state.buckets, sig.buckets, rec.ts);
  }
  const hint = state.repoHints ? state.repoHints.get(key) : null;
  if (hint) {
    for (const f of rec.frames) if (usableFrame(f) && !isJdkFrame(f)) pushUnique(hint.source_files, f.file);
  }
  pushUnique(sig.logs, fileStat.label);
}

// Counts every id seen (for the share check) and, with several logs, keeps its first-seen time per file for the clock check.
function trackIds(state, fileStat, line, ms) {
  for (const id of extractIds(line)) internId(state, id);
  if (!state.multiFile || ms === null) return;
  for (const id of extractIds(line, { sessions: true })) {
    if (!fileStat.ids.has(id) && fileStat.ids.size < MAX_IDS_PER_FILE) fileStat.ids.set(id, ms);
  }
}

function commitStructured(state, st, line, file, fileStat, host) {
  const frames = [];
  let exc = null;
  for (const l of st.stack ?? []) {
    const fr = parseFrame(l);
    if (fr && frames.length < MAX_FRAMES_PER_RECORD) frames.push(fr);
    else if (exc === null && !fr && EXC_START_RE.test(l.trim())) exc = l.trim();
  }
  const rec = newRecord(st.level, st.ts, st.message, false, line.slice(0, MAX_RAW_LINE_CHARS), file, host);
  rec.exc = exc;
  rec.frames = frames;
  commitRecord(state, rec, fileStat);
}

// Host name from a syslog line (the token after the timestamp), else null.
function hostOf(line, ts) {
  if (ts.kind !== 'syslog') return null;
  const at = line.indexOf(ts.text);
  const m = /^\s+([A-Za-z0-9][\w.-]*)(?=\s)/.exec(line.slice(at + ts.text.length, at + ts.text.length + 80));
  return m && !LEVEL_WORDS.has(m[1]) ? m[1] : null;
}

function noteLine(state, ms, host) {
  const r = state.lineRange;
  if (r.start === null || ms < r.start) r.start = ms;
  if (r.end === null || ms > r.end) r.end = ms;
  noteLineBucket(state.buckets, ms);
  if (!host) return;
  const h = state.hostStats.get(host);
  if (h) {
    h.lines += 1;
    if (ms > h.last) h.last = ms;
    if (ms < h.first) h.first = ms;
  } else if (state.hostStats.size < state.opts.maxHosts) state.hostStats.set(host, { first: ms, last: ms, lines: 1 });
  else state.hostsCapped = true;
}

function detectEncoding(head) {
  if (head[0] === 0xff && head[1] === 0xfe) return 'utf-16le';
  if (head[0] === 0xfe && head[1] === 0xff) return 'utf-16be';
  return 'utf-8';
}

// A log source is a file path or { zip, entry } for one entry of a zip archive.
const pathOf = (src) => (typeof src === 'string' ? src : src.zip);

// Raw byte chunks of the file; gzip is detected by its magic bytes and unpacked on the fly.
async function* openContent(file, ctx) {
  if (typeof file !== 'string') {
    yield* openZipEntry(file.zip, file.entry, ctx);
    return;
  }
  const fh = await open(file, 'r');
  let gz = false;
  try {
    const magic = Buffer.alloc(2);
    const { bytesRead } = await fh.read(magic, 0, 2, 0);
    gz = bytesRead === 2 && magic[0] === 0x1f && magic[1] === 0x8b;
    ctx.gz = gz;
  } finally {
    await fh.close();
  }
  const raw = createReadStream(file, { highWaterMark: 1 << 16 });
  let src = raw;
  if (gz) {
    src = createGunzip();
    raw.on('error', (e) => src.destroy(e));
    raw.pipe(src);
  }
  try {
    for await (const chunk of src) {
      ctx.bytesRead = raw.bytesRead;
      yield chunk;
    }
    ctx.bytesRead = raw.bytesRead;
  } finally {
    raw.destroy();
  }
}

// Yields arrays of lines. A line longer than MAX_RAW_LINE_CHARS is cut while streaming
// (only the first MAX_RAW_LINE_CHARS characters are kept) and counted in ctx.truncatedLines.
async function* readLineBatches(file, ctx) {
  let decoder = null;
  let head = Buffer.alloc(0);
  let partial = '';
  let cut = false;
  const append = (piece) => {
    const limit = (partial.length ? partial.charCodeAt(0) : piece.charCodeAt(0)) === 123 ? MAX_JSON_CHARS : MAX_RAW_LINE_CHARS;
    if (partial.length < limit) {
      const room = limit - partial.length;
      partial += piece.length > room ? piece.slice(0, room) : piece;
      if (piece.length > room) cut = true;
    } else if (piece.length > 0) {
      cut = true;
    }
  };
  const finishLine = () => {
    let line = partial;
    if (!cut && line.endsWith('\r')) line = line.slice(0, -1);
    if (cut) ctx.truncatedLines += 1;
    partial = '';
    cut = false;
    return line;
  };
  // CR LF and CR CR LF are one line end; a lone CR is one. A run of CRs at the end of a chunk
  // waits for the next chunk: `crPending` is the number of its CRs that are not yet line ends.
  let crPending = -1;
  const settleCr = (text) => {
    const out = [];
    if (crPending < 0) return { out, start: 0, waiting: false };
    let i = 0;
    while (text.charCodeAt(i) === 13) i += 1;
    if (i === text.length) {
      crPending += i;
      return { out, start: i, waiting: true };
    }
    const joined = text.charCodeAt(i) === 10;
    if (!joined) for (let k = 0; k < crPending; k++) out.push('');
    crPending = -1;
    return { out, start: joined ? i + 1 : 0, waiting: false };
  };
  const split = (text) => {
    const settled = settleCr(text);
    const out = settled.out;
    if (settled.waiting) return out;
    let start = settled.start;
    const re = /\r+\n|\r|\n/g;
    re.lastIndex = start;
    for (;;) {
      const m = re.exec(text);
      if (!m) {
        append(text.slice(start));
        return out;
      }
      append(text.slice(start, m.index));
      out.push(finishLine());
      if (m[0] === '\r') {
        let end = m.index;
        while (text.charCodeAt(end) === 13) end += 1;
        if (end === text.length) {
          crPending = end - m.index - 1;
          return out;
        }
      }
      start = m.index + m[0].length;
      re.lastIndex = start;
    }
  };
  const flushCr = () => (crPending > 0 ? Array.from({ length: crPending }, () => '') : []);
  for await (const chunk of openContent(file, ctx)) {
    let buf = chunk;
    if (!decoder) {
      head = Buffer.concat([head, chunk]);
      if (head.length < 3) continue;
      decoder = new TextDecoder(detectEncoding(head));
      buf = head;
      head = null;
    }
    const lines = split(decoder.decode(buf, { stream: true }));
    if (lines.length) yield lines;
  }
  if (!decoder) decoder = new TextDecoder(detectEncoding(head));
  const rest = split(decoder.decode(head && head.length ? head : undefined));
  rest.push(...flushCr());
  if (rest.length) yield rest;
  if (partial !== '' || cut) yield [finishLine()];
}

// `web_1    | ...` (docker compose) or `app[123]: ...` is removed when what follows is a recognisable log line.
// A first column that is a timestamp, a time or a level word is a column of the line, not a service name.
const CONTAINER_PREFIX_RE = /^(?:(\S+)\s+\|(?:\s|$)|\S+\[\d+\]:\s)/;
const COLUMN_NOT_SERVICE_RE = /^[[(<]?(?:\d{4}[-/]\d{2}[-/]\d{2}|\d{1,2}:\d{2})/;

function isLevelColumn(token) {
  return LEVEL_WORDS.has(token.replace(/^[[(<]+|[\])>:]+$/g, '').toUpperCase());
}

function stripContainerPrefix(line) {
  if (line.indexOf('|') < 0 && line.indexOf('[') < 0) return line;
  const m = CONTAINER_PREFIX_RE.exec(line.length > 200 ? line.slice(0, 200) : line);
  if (!m) return line;
  if (m[1] !== undefined && (COLUMN_NOT_SERVICE_RE.test(m[1]) || isLevelColumn(m[1]))) return line;
  const body = line.slice(m[0].length);
  const known = parseTimestamp(body, 2000) !== null || UNTIMED_LEVEL_RE.test(body) || TRACE_HEADER_RE.test(body) || EXC_START_RE.test(body) ||
    isFrameLine(body) || CAUSED_BY_RE.test(body) || CHAIN_NOTE_RE.test(body) || GROUP_HEADER_RE.test(body) || body.startsWith('{');
  return known ? body : line;
}

// `ERROR | 2026-03-01T10:00:03Z | msg` is read as `2026-03-01T10:00:03Z ERROR | msg`.
const LEVEL_FIRST_RE = /^\s*\[?(FATAL|CRITICAL|CRIT|SEVERE|ERROR|WARN(?:ING)?|EMERG|ALERT)\]?\s*\|\s*(?=[[(<]?\d{4}[-/]\d{2}[-/]\d{2}[T ])/i;
// `10:00:04.123 [main] ERROR ...`: a time of day without a date; the record is kept without a timestamp.
const TIME_ONLY_RE = /^\s*\d{1,2}:\d{2}:\d{2}(?:[.,]\d{1,9})?\s+/;
const TIME_ONLY_LEVEL_WINDOW = 60;

// Ruby Logger `E, [2026-03-01T10:00:19.123456 #123] ERROR -- prog: msg` is read as `<time> ERROR msg`.
const RUBY_RE = /^[DIWEFAU], \[(\d{4}-\d{2}-\d{2}T[\d:.]+) #\d+\]\s+([A-Z]+) -- [^:\n]{0,80}: ?/;
// Windows Event Viewer CSV `Error,3/1/2026 10:00:12 AM,Source,...` is read as `<time> ERROR Source,...`.
const WINCSV_RE = /^(Error|Warning|Critical|Information|Verbose),(\d{1,2}\/\d{1,2}\/\d{4} \d{1,2}:\d{2}:\d{2}(?: [AP]M)?),/;
const WINCSV_LEVELS = { Error: 'ERROR', Warning: 'WARN', Critical: 'CRITICAL', Information: 'INFO', Verbose: 'DEBUG' };

function canonicalLevelFirst(line) {
  const c = line.charCodeAt(1);
  if (c === 44) {
    const r = RUBY_RE.exec(line);
    if (r) return `${r[1]} ${r[2]} ${line.slice(r[0].length)}`;
  }
  if (c > 96 && c < 123) {
    const w = WINCSV_RE.exec(line);
    if (w) return `${w[2]} ${WINCSV_LEVELS[w[1]]} ${line.slice(w[0].length)}`;
  }
  const m = LEVEL_FIRST_RE.exec(line);
  if (!m) return line;
  const body = line.slice(m[0].length);
  const t = parseIso(body);
  return t ? `${t.text.trim()} ${m[1]} ${body.slice(t.text.length)}` : line;
}

const DATEISH_RE = /\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}|\d{1,2}[:.]\d{2}[:.]\d{2}|\d{8}/;
const DATE_NAMES = new Set(('january february march april june july august september october november december sept ' +
  'monday tuesday wednesday thursday friday saturday sunday').split(' '));
const UNREADABLE_PREFIX_MAX = 48;

// The text before the level word holds a date or time and no word of 4+ letters other than a month or day name.
function unreadableDatePrefix(line, index) {
  if (index <= 0 || index > UNREADABLE_PREFIX_MAX) return false;
  const p = line.slice(0, index);
  return DATEISH_RE.test(p) && (p.match(/[A-Za-z]{4,}/g) ?? []).every((w) => DATE_NAMES.has(w.toLowerCase()));
}

const ERROR_TOKEN_RE = /(?<![A-Za-z])(?:error|errors|fatal|critical|panic|exception|fail|failed|failure)(?![A-Za-z])/i;
const LOOSE_PREFIX_RE = /^\s*\d[\d./,:T-]*(?: \d[\d.,:]*)?(?=[ \t])/;

// A level word in any letter case after a time of day or a date-time prefix that readTimestamp does not know.
function looseLead(line) {
  const m = LOOSE_PREFIX_RE.exec(line);
  if (!m || !/\d:\d\d/.test(m[0])) return null;
  const r = leadLevel(line.slice(m[0].length), true);
  return r && r.index >= 0 ? { ...r, index: r.index + m[0].length } : null;
}

function timeOnlyLevel(line, found) {
  const m = TIME_ONLY_RE.exec(line);
  return m !== null && found.index >= m[0].length && found.index - m[0].length <= TIME_ONLY_LEVEL_WINDOW;
}

async function scanFile(state, file, year, size, archive = null, logNumber = state.logs.length + 1) {
  const fileStat = {
    file, label: `L${state.logs.length + 1}`, archive, lines: 0, records: 0, no_timestamp_records: 0, truncated_lines: 0, unknown_zone_records: 0,
    parsed_lines: 0, unparsed_lines: 0, read_error: null, ids: new Map(),
    budget_stop: null, skipped: null, year_inferred: null, invalid_dates: 0, error_token_lines: 0,
    cov: { blank: 0, secret_value: 0, continuation: 0, structured: 0, record_start: 0, timed_other: 0 },
  };
  state.logs.push(fileStat);
  if (state.logs.length > 1 && Date.now() >= state.deadline) {
    fileStat.skipped = 'time-budget';
    return;
  }
  const ctx = { truncatedLines: 0 };
  let cur = null;
  let afterNonError = false;
  let pendingSecret = false;
  const flush = () => {
    if (cur && !cur.ignore) commitRecord(state, cur, fileStat);
    cur = null;
  };
  const deps = { parseIso, detectLevel };
  try {
  for await (const batch of readLineBatches(file, ctx)) {
    for (const rawLine of batch) {
      fileStat.lines += 1;
      const line = canonicalLevelFirst(stripContainerPrefix(rawLine));
      if (typeof year !== 'number') year.lineNo = fileStat.lines;
      if (line.trim() === '') {
        fileStat.cov.blank += 1;
        if (cur) cur.blank = true;
        continue;
      }
      // the value of a dangling secret key: never parsed, unless the line starts a timed or structured record
      if (pendingSecret) {
        pendingSecret = false;
        if (!line.startsWith('{') && parseTimestamp(line, 2000) === null) {
          state.suppressed.secret_value_lines += 1;
          fileStat.cov.secret_value += 1;
          fileStat.parsed_lines += 1;
          continue;
        }
      }
      pendingSecret = endsWithSecretKey(line);
      if (cur) {
        const isHeader = TRACE_HEADER_RE.test(line);
        const isChain = CHAIN_NOTE_RE.test(line);
        const isFrame = isFrameLine(line);
        const isCausedBy = CAUSED_BY_RE.test(line);
        const isGroupHeader = GROUP_HEADER_RE.test(line);
        let consumed = false;
        const startsTrace = cur.ignore && (isHeader || isGroupHeader || (EXC_START_RE.test(line) && !detectLevel(line)));
        if (cur.ignore && (cur.blank || startsTrace)) {
          consumed = false;
        } else if (cur.blank && !(isHeader || isChain || isFrame || isCausedBy || (isGroupHeader && cur.chainPending))) {
          consumed = false;
        } else if (isGroupHeader || (cur.inGroup && GROUP_LINE_RE.test(line))) {
          consumed = true;
          cur.inGroup = true;
          absorbGroupLine(cur, line);
        } else if (cur.pyTrace) {
          if (/^\s/.test(line)) {
            consumed = true;
            const fr = parseFrame(line);
            if (fr && cur.frames.length < MAX_FRAMES_PER_RECORD) cur.frames.push(fr);
          } else if (!isHeader && !LEVEL_START_RE.test(line) && readTimestamp(line, year) === null) {
            cur.exc = line.trim();
            cur.pyTrace = false;
            consumed = true;
          }
        } else if (isHeader) {
          if (!cur.hadTrace || cur.chainPending) {
            cur.pyTrace = true;
            cur.hadTrace = true;
            cur.chainPending = false;
            consumed = true;
          }
        } else if (isFrame || isCausedBy || isChain) {
          consumed = true;
          if (isChain) cur.chainPending = true;
          if (isCausedBy) cur.rootCause = line.replace(CAUSED_BY_RE, '').trim();
          const fr = isFrame ? parseFrame(line) : null;
          if (fr && cur.frames.length < MAX_FRAMES_PER_RECORD) cur.frames.push(fr);
        } else if (cur.frames.length === 0 && cur.exc === null && EXC_START_RE.test(line) && !detectLevel(line) && !line.startsWith('Exception in thread')) {
          cur.exc = line.trim();
          consumed = true;
        }
        if (consumed) {
          cur.blank = false;
          fileStat.cov.continuation += 1;
          fileStat.parsed_lines += 1;
          addLine(cur, rawLine);
          continue;
        }
        afterNonError = Boolean(cur.ignore);
        flush();
      }
      // A timestamp followed by a level column decides the level; key=value text later in the line cannot override it.
      const ts0 = line.charCodeAt(0) === 123 ? null : readTimestamp(line, year);
      const col = ts0 && !ts0.invalid && ts0.kind !== 'syslog' && !ts0.level ? levelColumn(line.slice(ts0.text.length), ts0.text.length) : null;
      const st = col ? null : parseStructured(line, deps);
      if (st) {
        afterNonError = false;
        fileStat.cov.structured += 1;
        fileStat.parsed_lines += 1;
        const stHost = hostAlias(state, st.host);
        if (st.badTime) fileStat.invalid_dates += 1;
        if (st.ts !== null) noteLine(state, st.ts, stHost);
        trackIds(state, fileStat, line, st.ts);
        if (st.level) {
          if (st.unknownZone) fileStat.unknown_zone_records += 1;
          commitStructured(state, st, rawLine, file, fileStat, stHost);
        }
        continue;
      }
      const ts = ts0;
      if (ts) acceptSyslog(year, ts);
      if (ts && ts.invalid) fileStat.invalid_dates += 1;
      const tsMs = ts && !ts.invalid ? ts.ms : null;
      trackIds(state, fileStat, line, tsMs);
      let found;
      let rest = null;
      const restOf = () => (rest ??= timedRest(line, ts));
      if (col) found = col.level ? col : null;
      else {
        found = detectLevel(line);
        if (!found && ts) {
          // Under a <PRI> severity of notice, info or debug (5-7, `logger` sends 13) a leading level word needs a colon (`error:`).
          found = ts.level ? { level: ts.level, index: -1, length: 0, lead: true } : leadLevel(restOf(), !(ts.sev >= 5));
          if (!found && PRI_LEVELS[ts.sev]) found = { level: PRI_LEVELS[ts.sev], index: -1, length: 0, lead: true };
        }
        else if (!found && !EXC_START_RE.test(line)) found = leadLevel(line, false) ?? looseLead(line);
      }
      let lv = found && (ts || found.lead || UNTIMED_LEVEL_RE.test(line) || timeOnlyLevel(line, found)) ? found : null;
      // A level word right after a date-like prefix that could not be read: kept without a time and counted as an invalid date.
      const unreadable = !lv && found !== null && !ts && unreadableDatePrefix(line, found.index);
      if (unreadable) {
        lv = found;
        fileStat.invalid_dates += 1;
      }
      const header = TRACE_HEADER_RE.test(line);
      // An exception line after a timestamp, with no level (`<time> Exception in thread "main" x.Y: z`), is an ERROR record.
      const bareExc = !lv && (EXC_START_RE.test(line) || (ts !== null && !(col && !col.level) && !(ts.sev >= 5) &&
        (line.includes('Error') || line.includes('Exception')) && EXC_START_RE.test(restOf())));
      const groupHead = !lv && GROUP_HEADER_RE.test(line);
      const afterNon = afterNonError && !ts && !lv && (header || bareExc || groupHead);
      afterNonError = false;
      const dashLevel = !ts && !lv && !header && !bareExc && !groupHead && DASH_LEVEL_RE.test(line);
      if (lv || header || bareExc || groupHead) fileStat.cov.record_start += 1;
      else if (ts || dashLevel) fileStat.cov.timed_other += 1;
      if (ts || lv || header || bareExc || groupHead || dashLevel) fileStat.parsed_lines += 1;
      else {
        fileStat.unparsed_lines += 1;
        if (ERROR_TOKEN_RE.test(line.length > MAX_RAW_LINE_CHARS ? line.slice(0, MAX_RAW_LINE_CHARS) : line)) fileStat.error_token_lines += 1;
      }
      const host = ts ? hostAlias(state, hostOf(line, ts)) : null;
      if (tsMs !== null) noteLine(state, tsMs, host);
      if (lv || header || bareExc || groupHead) {
        if (ts && ts.unknownZone) fileStat.unknown_zone_records += 1;
        const headline = unreadable ? headlineOf(line.slice(lv.index), null, lv) : headlineOf(line, ts, lv);
        cur = newRecord(lv ? lv.level : 'ERROR', tsMs, headline, !lv, rawLine, file, host);
        cur.afterNonError = afterNon;
        if (header) {
          cur.pyTrace = true;
          cur.hadTrace = true;
        } else if (groupHead) cur.inGroup = true;
        else if (bareExc) cur.exc = (EXC_START_RE.test(line) ? line : rest).trim();
      } else if (ts) {
        // A timed line with an error word but no level and no explicit non-error level (kernel: ... error) may be a missed error.
        if (!(col && !col.level) && !(ts.sev >= 5) && ERROR_TOKEN_RE.test(line.length > MAX_RAW_LINE_CHARS ? line.slice(0, MAX_RAW_LINE_CHARS) : line)) {
          const r = restOf();
          if (levelColumn(r, 0)?.level !== null && ERROR_TOKEN_RE.test(r.length > MAX_RAW_LINE_CHARS ? r.slice(0, MAX_RAW_LINE_CHARS) : r)) fileStat.error_token_lines += 1;
        }
        cur = newRecord(null, tsMs, '', true, rawLine, file, host);
        cur.ignore = true;
      } else if (dashLevel) {
        cur = newRecord(null, null, '', true, rawLine, file, null);
        cur.ignore = true;
      }
    }
    if (Date.now() >= state.deadline && (ctx.gz || ctx.bytesRead < size)) {
      fileStat.budget_stop = { lines_read: fileStat.lines, bytes_read: ctx.bytesRead, bytes_total: size, compressed: Boolean(ctx.gz) };
      break;
    }
  }
  } catch (err) {
    if (/^(?:E[A-Z]+)$/.test(String(err.code ?? '')) && !/^ERR_/.test(err.code)) throw new DigestError(`cannot read the --log file (--log number ${logNumber}, ${errorCode(err)})`);
    if (!/^Z_|ERR_/.test(String(err.code ?? '')) && !/zlib|gzip|unexpected end/i.test(String(err.message))) throw err;
    fileStat.read_error = errorCode(err);
  }
  flush();
  fileStat.truncated_lines = ctx.truncatedLines;
  if (typeof year !== 'number' && year.source !== 'option' && year.years.size) {
    fileStat.year_inferred = { years: [...year.years].sort(), source: year.source };
  }
}

// Per-file syslog year context: --year is the year of the file's first syslog line; without it an
// explicit date in the first ANCHOR_SCAN_LINES lines anchors it; else the modified time gives the year
// of the last line, and the first line is placed before it.
// Anchor: the first line with the most common explicit year, so one stray date (a build stamp) does not
// win over the rest. Explicit dates after line ANCHOR_SCAN_LINES are not looked at.
async function findAnchor(file, deadline) {
  const deps = { parseIso, detectLevel };
  const ctx = { truncatedLines: 0 };
  const found = [];
  let seen = 0;
  try {
    scan: for await (const batch of readLineBatches(file, ctx)) {
      for (const raw of batch) {
        seen += 1;
        const line = stripContainerPrefix(raw);
        const t = parseTimestamp(line, 2000);
        if (t && t.ms !== null && t.kind !== 'syslog' && t.kind !== 'klog') found.push({ ms: t.ms, line: seen });
        else if (!t) {
          const st = parseStructured(line, deps);
          if (st && st.ts !== null) found.push({ ms: st.ts, line: seen });
        }
        if (seen >= ANCHOR_SCAN_LINES) break scan;
      }
      if (Date.now() >= deadline) break;
    }
  } catch {
    return null;
  }
  if (found.length === 0) return null;
  const counts = new Map();
  for (const f of found) counts.set(new Date(f.ms).getUTCFullYear(), (counts.get(new Date(f.ms).getUTCFullYear()) ?? 0) + 1);
  const top = Math.max(...counts.values());
  const pick = found.find((f) => counts.get(new Date(f.ms).getUTCFullYear()) === top);
  return pick;
}

const TAIL_BYTES = 65536;

// Month, day and time of the last syslog line in the file's last 64 KB (plain files only), else null.
async function readTailSyslog(file) {
  let fh = null;
  try {
    fh = await open(file, 'r');
    const { size } = await fh.stat();
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    if ((buf[0] === 0x1f && buf[1] === 0x8b && size === len) || buf.includes(0)) return null;
    let lines = buf.toString('utf8').split(/\r\n|\r|\n/);
    if (size > len) lines = lines.slice(1);
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = SYSLOG_RE.exec(stripContainerPrefix(lines[i]));
      const mon = m ? MONTHS[m[1].toLowerCase()] : undefined;
      if (mon !== undefined) return { mon, day: +m[2], h: +m[3], mi: +m[4], s: +m[5] };
    }
  } catch {
    return null;
  } finally {
    if (fh) await fh.close();
  }
  return null;
}

async function yearFor(file, explicit, deadline) {
  const base = { prevMonth: null, rolled: false, mtimeMs: null, anchorMs: null, anchorLine: 0, lineNo: 0, years: new Set(), lastYear: null, tail: null, source: 'option' };
  if (explicit) return { ...base, year: explicit };
  let mtimeMs = null;
  try {
    mtimeMs = (await stat(pathOf(file))).mtimeMs;
  } catch {
    mtimeMs = null;
  }
  const anchor = await findAnchor(file, deadline);
  if (anchor !== null) return { ...base, year: new Date(anchor.ms).getUTCFullYear(), anchorMs: anchor.ms, anchorLine: anchor.line, source: 'file-dates' };
  if (mtimeMs === null) return { ...base, year: new Date().getUTCFullYear(), source: 'clock' };
  const mtimeYear = new Date(mtimeMs).getUTCFullYear();
  const last = typeof file === 'string' ? await readTailSyslog(file) : null;
  let tail = null;
  if (last) {
    let year = mtimeYear;
    if (Date.UTC(year, last.mon, last.day, last.h, last.mi, last.s) > mtimeMs + 86400000) year -= 1;
    tail = { mon: last.mon, day: last.day, year };
  }
  return { ...base, year: mtimeYear, mtimeMs, tail, source: 'mtime' };
}

// A baseline is an earlier logtop-digest/2 file. Only its keys, levels and counts are read; a message is kept
// only when it is a valid template, so a hand-edited or older file cannot bring text into this digest.
async function loadBaseline(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    throw new DigestError(`cannot read the --baseline file (${errorCode(err)})`);
  }
  let d;
  try {
    d = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    throw new DigestError('the --baseline file is not valid JSON');
  }
  if (!d || typeof d.schema !== 'string' || !d.schema.startsWith('logtop-digest/') || !Array.isArray(d.signatures)) {
    throw new DigestError('the --baseline file is not a logtop digest');
  }
  if (d.schema !== SCHEMA) throw new DigestError(`the --baseline file was made by another logtop version (${d.schema === 'logtop-digest/1' ? 'logtop-digest/1' : 'unknown schema'}); make it again with this version`);
  if (!d.signatures.every((s) => s && typeof s.key === 'string' && /^[0-9a-f]{12}$/.test(s.key))) {
    throw new DigestError('the --baseline file has no valid signature keys');
  }
  const sigs = new Map(d.signatures.map((s) => [s.key, {
    key: s.key,
    level: Object.hasOwn(SEVERITY, s.level) ? s.level : 'ERROR',
    count: boundedCount(s.count),
    message: validTemplate(s.message) ? s.message : PH,
  }]));
  const lines = boundedCount(d.totals?.lines);
  return { lines, sigs, incomplete: (d.truncation?.dropped_occurrences ?? 0) > 0 };
}

// Parser boundary. The result holds counts, times, levels, generated ids (S001, L1, HOST-xxxxxx) and allowlisted
// templates only. Frame paths and raw message text for --repo stay in REPO_HINTS, read only by buildDigest for correlate.
const REPO_HINTS = new WeakMap();

async function scanLogs(files, options = {}) {
  const opts = {
    maxSignatures: options.maxSignatures ?? DEFAULT_MAX_SIGNATURES,
    year: options.year ?? null,
    timeBudgetMs: options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS,
    maxHosts: options.maxHosts ?? MAX_HOSTS_TRACKED,
    maxIds: options.maxIds ?? MAX_IDS_TRACKED,
    repo: Boolean(options.repo),
  };
  const state = newState(opts);
  state.baseline = options.baseline ? await loadBaseline(options.baseline) : null;
  state.deadline = Date.now() + opts.timeBudgetMs;
  const sources = [];
  for (const [k, file] of files.entries()) {
    let st;
    try {
      st = await stat(file);
    } catch (err) {
      throw new DigestError(`cannot read the --log file (--log number ${k + 1}, ${errorCode(err)})`);
    }
    if (st.isDirectory()) throw new DigestError(`--log needs a file, not a directory (--log number ${k + 1})`);
    let isZip = false;
    try {
      isZip = await hasZipMagic(file);
    } catch (err) {
      throw new DigestError(`cannot read the --log file (--log number ${k + 1}, ${errorCode(err)})`);
    }
    if (!isZip) {
      sources.push({ src: file, size: st.size, archive: null, logNumber: k + 1 });
      continue;
    }
    let zip;
    try {
      zip = await readZipDirectory(file);
    } catch (err) {
      if (err instanceof ZipFormatError) throw new DigestError(`the --log file is not a readable zip archive (--log number ${k + 1})`);
      throw new DigestError(`cannot read the --log file (--log number ${k + 1}, ${errorCode(err)})`);
    }
    const id = `Z${state.archives.length + 1}`;
    state.archives.push({ id, skipped: zip.skipped });
    for (const entry of zip.entries) sources.push({ src: { zip: file, entry }, size: entry.csize, archive: id, logNumber: k + 1 });
  }
  state.multiFile = sources.length > 1;
  for (const s of sources) await scanFile(state, s.src, await yearFor(s.src, opts.year, state.deadline), s.size, s.archive, s.logNumber);
  const sigs = [...state.sigs.values()];
  const { bursts, sparse, suppressed } = analyzeSignatures(sigs, state);
  const offsets = state.multiFile ? clockOffsets(state.logs) : [];
  const logs = state.logs.map(({ file, ids, ...rest }) => rest);
  const result = {
    opts: { maxSignatures: opts.maxSignatures, timeBudgetMs: opts.timeBudgetMs, maxHosts: opts.maxHosts, maxIds: opts.maxIds },
    logs,
    archives: state.archives,
    bursts,
    sparse,
    suppressed,
    hosts: { known: state.hostStats.size, capped: state.hostsCapped, quiet: quietHosts(state) },
    hostOrder: new Map([...state.hostAlias.values()].map((alias, i) => [alias, i])),
    baseline: state.baseline,
    knownIds: state.idIndex.size,
    idsCapped: state.idsCapped,
    bucketCoarsened: state.buckets.coarsened,
    bucketSeconds: state.buckets.ms / 1000,
    clockOffsets: offsets,
    signatures: sigs,
    privacy: { ...state.suppressed },
    totals: {
      lines: state.logs.reduce((n, l) => n + l.lines, 0),
      records: state.logs.reduce((n, l) => n + l.records, 0),
      signatures: sigs.length,
      occurrences_by_level: state.levelCounts,
      dropped_by_level: state.droppedByLevel,
    },
    truncation: {
      max_signatures: opts.maxSignatures,
      dropped_signatures: state.dropped.size,
      dropped_signatures_is_lower_bound: state.droppedCapped,
      dropped_occurrences: state.droppedOccurrences,
    },
  };
  if (state.repoHints) REPO_HINTS.set(result, state.repoHints);
  return result;
}

// ---------- output ----------

function isoOrNull(ms) {
  return isoOf(ms);
}

function baselineStatus(sig, raw) {
  const prev = raw.baseline.sigs.get(sig.hash);
  if (!prev) return { status: 'new', previous_count: 0 };
  const share = raw.totals.lines ? sig.count / raw.totals.lines : 0;
  const prevShare = raw.baseline.lines ? prev.count / raw.baseline.lines : 0;
  let status = 'same';
  if (prevShare > 0) {
    if (share >= RISE_FACTOR * prevShare && sig.count >= TREND_MIN_COUNT) status = 'rising';
    else if (share <= prevShare / RISE_FACTOR && prev.count >= TREND_MIN_COUNT) status = 'falling';
  }
  return { status, previous_count: prev.count };
}

const MAX_VIEW_IDS = 20;

// Extra orderings of the same signatures; the main rank order (severity first) is unchanged.
function buildViews(signatures, withBaseline) {
  const byImpact = (a, b) => b.hosts_hit - a.hosts_hit || b.count - a.count || a.rank - b.rank;
  const ids = (list) => list.sort(byImpact).slice(0, MAX_VIEW_IDS).map((s) => s.id);
  const views = { widest_impact: ids([...signatures]) };
  if (withBaseline) views.new_since_baseline = ids(signatures.filter((s) => s.vs_baseline && s.vs_baseline.status === 'new'));
  return views;
}

// ---------- output validation ----------

// Every string in the digest must be one of these shapes; anything else is replaced and counted.
const ISO_OUT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const GENERATED_RE = /^(?:S\d{3,7}|B\d{1,2}|L\d{1,6}|Z\d{1,6}|P\d|HOST-[0-9a-f]{6}|[0-9a-f]{12}|[0-9a-f]{40}|[0-9a-f]{64})$/;
const RANK_REASON_RE = /^severity (?:FATAL|CRITICAL|ERROR|WARN); (?:no host data|\d+ hosts? hit); [a-z ,()-]+; count \d+; first seen (?:unknown|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/;
const CODES = new Set(("FATAL CRITICAL ERROR WARN baseline anomaly intermittent unclassified new spike escalating blast-radius severe-short burst new-in-schedule id-list-large line-truncated unknown-zone low-parsed-share file-skipped zip-entries-skipped time-budget invalid-date syslog-year-inferred read-error read-failed insufficient-baseline periodic-activity range-sparse signatures-capped hosts-capped ids-capped bucket-coarsened baseline-incomplete error-token-unclassified long-error-period file-dates mtime clock option rising falling same file-in-stack file-in-stack-weak file-in-message time-only file-in-stack-after-first-seen file-in-stack-weak-after-first-seen file-in-message-after-first-seen time-only-after-first-seen no-original-text hosts scheduled templates-without-words rate spike-in-schedule future-time").split(' '));
const KEY_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,60}$/;
const FIXED_TEXT = new Set([SCHEMA, 'time zone shift (whole hours)', 'clock skew or pipeline delay', 'no time range',
  'no timestamps in the logs and no since: the latest commits were used']);

function allowedString(s) {
  return ISO_OUT_RE.test(s) || GENERATED_RE.test(s) || CODES.has(s) || KNOWN_ERROR_CODES.has(s) || FIXED_TEXT.has(s) || RANK_REASON_RE.test(s) || validTemplate(s);
}

// The last gate before output: object keys must be plain field names, strings must pass allowedString.
function validateProjection(value, counts) {
  if (typeof value === 'string') {
    if (allowedString(value)) return value;
    counts.invalid_fields += 1;
    return '<invalid>';
  }
  if (Array.isArray(value)) return value.map((v) => validateProjection(v, counts));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (!KEY_NAME_RE.test(k)) {
        counts.invalid_fields += 1;
        continue;
      }
      out[k] = validateProjection(v, counts);
    }
    return out;
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) return value;
    counts.invalid_fields += 1;
    return null;
  }
  return typeof value === 'boolean' || value === null ? value : null;
}

const NO_WORD_MIN_RECORDS = 10;
const NO_WORD_SHARE = 0.5;
const CORRELATION_NOTE = 'no timestamps in the logs and no since: the latest commits were used';

function finalizeDigest(raw, correlation = null) {
  const idWarnings = [];
  const signatures = raw.signatures.map((s) => {
    const out = {
      id: s.id,
      key: s.hash,
      rank: s.rank,
      rank_reason: s.rank_reason,
      level: s.level,
      class: s.class,
      reasons: s.reasons,
      hosts_hit: s.hosts_hit,
      affected_ids: s.affected_ids,
      hosts: [...s.hosts.entries()]
        .sort((a, b) => b[1] - a[1] || raw.hostOrder.get(a[0]) - raw.hostOrder.get(b[0]))
        .slice(0, MAX_SIG_HOSTS_LISTED)
        .map(([host, count]) => ({ host, count })),
      message: s.message,
      count: s.count,
      first_seen: isoOrNull(s.first_seen_ms),
      last_seen: isoOrNull(s.last_seen_ms),
      no_timestamp_count: s.no_timestamp_count,
      after_non_error: s.after_non_error_count === s.count,
      with_stack: s.with_stack_count,
      logs: s.logs,
    };
    if (raw.baseline) out.vs_baseline = baselineStatus(s, raw);
    if (correlation) {
      out.candidates = (correlation.candidates[s.id] ?? []).map((c) => ({
        sha: c.sha, author_time: c.author_time, reason: c.reason, matched_files: c.matched_files.length,
      }));
    }
    if (s.affected_ids && s.affected_ids.implausible) idWarnings.push({ type: 'id-list-large', signature: s.id, total: s.affected_ids.total, known_ids: raw.knownIds });
    return out;
  });
  const warnings = [...idWarnings];
  const futureCap = Date.now() + 86400000;
  const future = raw.signatures.filter((s) => typeof s.last_seen_ms === 'number' && s.last_seen_ms > futureCap).length;
  if (future) warnings.push({ type: 'future-time', signatures: future, git_window: Boolean(correlation) });
  const logs = raw.logs.map((l) => {
    const log = l.label;
    if (l.truncated_lines) warnings.push({ type: 'line-truncated', log, count: l.truncated_lines, max_chars: MAX_RAW_LINE_CHARS });
    if (l.unknown_zone_records) warnings.push({ type: 'unknown-zone', log, count: l.unknown_zone_records });
    const seen = l.parsed_lines + l.unparsed_lines;
    const share = seen === 0 ? null : Math.round((l.parsed_lines / seen) * 10000) / 10000;
    const shareOk = share === null || share >= PARSED_SHARE_MIN;
    if (!shareOk) warnings.push({ type: 'low-parsed-share', log, parsed_share: share, unparsed_lines: l.unparsed_lines, min: PARSED_SHARE_MIN });
    if (l.skipped) warnings.push({ type: 'file-skipped', log, reason: l.skipped });
    if (l.budget_stop) warnings.push({ type: 'time-budget', log, ...l.budget_stop, unread_bytes: l.budget_stop.compressed ? null : l.budget_stop.bytes_total - l.budget_stop.bytes_read });
    if (l.invalid_dates) warnings.push({ type: 'invalid-date', log, count: l.invalid_dates });
    if (l.error_token_lines) warnings.push({ type: 'error-token-unclassified', log, count: l.error_token_lines });
    if (l.year_inferred) warnings.push({ type: 'syslog-year-inferred', log, year: l.year_inferred.years[0], years: l.year_inferred.years, source: l.year_inferred.source });
    if (l.read_error) warnings.push({ type: 'read-error', log, code: l.read_error });
    return {
      id: log, ...(l.archive ? { archive: l.archive } : {}), lines: l.lines, records: l.records, no_timestamp_records: l.no_timestamp_records,
      truncated_lines: l.truncated_lines, unknown_zone_records: l.unknown_zone_records,
      parsed_lines: l.parsed_lines, unparsed_lines: l.unparsed_lines, parsed_share: share, parsed_share_ok: shareOk,
      error_token_lines: l.error_token_lines,
      // lines = blank + record_start + continuation + structured + other_timed + secret_value + unparsed
      coverage: {
        blank_lines: l.cov.blank, record_start_lines: l.cov.record_start, continuation_lines: l.cov.continuation,
        structured_lines: l.cov.structured, other_timed_lines: l.cov.timed_other, secret_value_lines: l.cov.secret_value,
        unparsed_lines: l.unparsed_lines,
      },
    };
  });
  for (const a of raw.archives) {
    if (Object.values(a.skipped).some((n) => n > 0)) warnings.push({ type: 'zip-entries-skipped', archive: a.id, ...a.skipped });
  }
  const privacy = {
    output: 'no-original-text',
    run_random_fields: ['hosts'],
    suppressed: { ...raw.privacy, invalid_fields: 0 },
  };
  const digest = {
    schema: SCHEMA,
    privacy,
    options: {
      max_signatures: raw.opts.maxSignatures,
      time_budget_seconds: raw.opts.timeBudgetMs / 1000,
    },
    logs,
    totals: raw.totals,
    truncation: raw.truncation,
    warnings,
    bursts: raw.bursts,
    hosts: raw.hosts,
    clock_offsets: raw.clockOffsets,
    signatures,
  };
  digest.views = buildViews(signatures, Boolean(raw.baseline));
  const t = raw.truncation;
  if (t.dropped_occurrences > 0) {
    warnings.push({ type: 'signatures-capped', max_signatures: t.max_signatures, dropped_signatures: t.dropped_signatures, dropped_signatures_is_lower_bound: t.dropped_signatures_is_lower_bound, dropped_occurrences: t.dropped_occurrences });
  }
  if (raw.sparse) warnings.push({ type: 'range-sparse', ...raw.sparse });
  for (const w of raw.suppressed) warnings.push(w);
  if (raw.hosts.capped) warnings.push({ type: 'hosts-capped', max_hosts: raw.opts.maxHosts });
  if (raw.idsCapped) warnings.push({ type: 'ids-capped', max_ids: raw.opts.maxIds });
  if (raw.bucketCoarsened > 0) warnings.push({ type: 'bucket-coarsened', bucket_seconds: raw.bucketSeconds });
  const recs = raw.totals.records;
  if (recs >= NO_WORD_MIN_RECORDS && raw.privacy.no_word_templates / recs > NO_WORD_SHARE) {
    warnings.push({ type: 'templates-without-words', records: raw.privacy.no_word_templates, of_records: recs });
  }
  if (raw.baseline) {
    const bl = raw.baseline;
    const now = new Set(raw.signatures.map((x) => x.hash));
    const reliable = raw.truncation.dropped_occurrences === 0;
    const goneByKey = new Map();
    if (reliable) {
      for (const x of bl.sigs.values()) {
        if (now.has(x.key)) continue;
        const key = sigHash(`${x.level}|${x.message}`);
        if (now.has(key)) continue;
        const seen = goneByKey.get(key);
        if (seen) seen.count += x.count;
        else goneByKey.set(key, { key, level: x.level, message: x.message, count: x.count });
      }
    }
    const resolved = [...goneByKey.values()];
    const stat = (name) => signatures.filter((x) => x.vs_baseline.status === name).length;
    if (bl.incomplete) warnings.push({ type: 'baseline-incomplete' });
    digest.baseline = {
      new: stat('new'), rising: stat('rising'), falling: stat('falling'),
      new_reliable: !bl.incomplete,
      resolved_reliable: reliable,
      // the key is recomputed from the checked level and template, never copied from the file
      resolved: resolved.slice(0, MAX_RESOLVED_LISTED).map((x) => ({ key: x.key, level: x.level, message: x.message, count: x.count })),
      resolved_total: resolved.length,
    };
  }
  if (correlation) {
    const c = correlation.info;
    digest.correlation = { since: c.since, until: c.until, commits_considered: c.commits_considered, note: c.note ? CORRELATION_NOTE : null };
  }
  const checked = validateProjection(digest, privacy.suppressed);
  checked.privacy.suppressed.invalid_fields = privacy.suppressed.invalid_fields;
  return checked;
}

async function buildDigest(files, options = {}) {
  const raw = await scanLogs(files, options);
  let correlation = null;
  if (options.repo) {
    const hints = REPO_HINTS.get(raw) ?? new Map();
    correlation = correlate(
      raw.signatures.map((s) => ({
        id: s.id, source_files: hints.get(s.key)?.source_files ?? [], match_text: hints.get(s.key)?.match_text ?? '',
        first_seen_ms: s.first_seen_ms, last_seen_ms: s.last_seen_ms,
      })),
      { repo: options.repo, since: options.since ?? null }
    );
  }
  return finalizeDigest(raw, correlation);
}

const pct = (x) => `${Math.round(x * 1000) / 10}%`;

// One readable sentence per warning kind; an unknown kind prints its fields as key=value.
function describeWarning(w) {
  switch (w.type) {
    case 'id-list-large': return `${w.signature} has ${w.total} distinct ids of ${w.known_ids} seen; it probably hit everything`;
    case 'line-truncated': return `${w.log}: ${w.count} lines cut at ${w.max_chars} characters`;
    case 'unknown-zone': return `${w.log}: ${w.count} records with an unknown time zone, read as UTC`;
    case 'low-parsed-share': return `${w.log}: only ${pct(w.parsed_share)} of lines parsed (min ${pct(w.min)}), ${w.unparsed_lines} unparsed; the format is probably not supported`;
    case 'file-skipped': return `${w.log}: skipped (${w.reason})`;
    case 'zip-entries-skipped': {
      const labels = { not_log: 'not a log', encrypted: 'encrypted', unsupported_method: 'unsupported method', zip64: 'ZIP64', damaged: 'damaged' };
      const parts = Object.entries(labels).filter(([k]) => w[k] > 0).map(([k, label]) => `${w[k]} ${label}`);
      return `${w.archive}: skipped ${Object.keys(labels).reduce((n, k) => n + w[k], 0)} entries (${parts.join(', ')})`;
    }
    case 'time-budget': return w.unread_bytes === null ? `${w.log}: stopped after ${w.lines_read} lines; unread size unknown (gzip, ${w.bytes_total} compressed bytes)` : `${w.log}: stopped after ${w.lines_read} lines; ${w.unread_bytes} of ${w.bytes_total} bytes unread`;
    case 'invalid-date': return `${w.log}: ${w.count} lines have a date that does not exist (Feb 30, month 13, Feb 29 in a non-leap year) or cannot be read; kept without a timestamp`;
    case 'error-token-unclassified': return `${w.log}: ${w.count} lines with an error word were not read as records (no error level found); check the log format`;
    case 'read-error': return `${w.log}: read error (${w.code})`;
    case 'syslog-year-inferred': return `${w.log}: syslog lines have no year; used ${(w.years ?? [w.year]).join(', ')} from ${w.source}`;
    case 'insufficient-baseline': return `${w.candidate_windows} burst candidate(s) not reported: ${w.baseline_seconds} s of observed quiet time, ${w.min_baseline_seconds} s needed (${w.observed_seconds} s observed, counted in whole ${w.bucket_seconds} s buckets, over a ${w.range_seconds} s log range)`;
    case 'periodic-activity': return `${w.schedule ? `schedule ${w.schedule}: ` : ''}${w.windows} equally spaced error windows (about every ${w.period_seconds} s) look like a schedule; its usual runs are not listed as bursts`;
    case 'long-error-period': return `${w.windows} burst candidate(s) not reported: they cover ${w.window_seconds} s of ${w.observed_seconds} s observed, too long to stand out from the rest of the log`;
    case 'range-sparse': return `time range is ${w.range_seconds} s but lines cover only ${w.covered_seconds} s`;
    case 'signatures-capped': return `cap ${w.max_signatures}; ${w.dropped_signatures}${w.dropped_signatures_is_lower_bound ? '+' : ''} signatures dropped (${w.dropped_occurrences} occurrences)`;
    case 'hosts-capped': return `host tracking stopped at ${w.max_hosts}`;
    case 'ids-capped': return `id tracking stopped at ${w.max_ids}`;
    case 'bucket-coarsened': return `time buckets widened to ${w.bucket_seconds} s`;
    case 'templates-without-words': return `${w.records} of ${w.of_records} records have a template with no readable word; different errors may share one signature`;
    case 'baseline-incomplete': return 'the baseline hit the signature cap; new may be wrong';
    case 'future-time': return `${w.signatures} signatures were last seen more than a day after now (a wrong clock?)${w.git_window ? '; the git window ends a day after now' : ''}`;
    default: return Object.entries(w).filter(([k]) => k !== 'type').map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' ');
  }
}

// Renders only fields of the validated digest.
function renderMarkdown(d) {
  const out = [];
  out.push('# Log digest', '');
  out.push('- Privacy: no original log text (templates of allowlisted words; values, ids and names removed; host names are random per run)');
  out.push(`- Logs: ${d.logs.map((l) => `${l.id} (${l.lines} lines)`).join(', ')}`);
  out.push(`- Signatures: ${d.totals.signatures} from ${d.totals.records} error/warning records`);
  const t = d.truncation;
  out.push(`- Truncated: ${t.dropped_signatures}${t.dropped_signatures_is_lower_bound ? '+' : ''} signatures dropped (${t.dropped_occurrences} occurrences, cap ${t.max_signatures})`);
  for (const w of d.warnings) out.push(`- Warning: ${w.type}: ${describeWarning(w)}`);
  if (d.correlation) {
    const c = d.correlation;
    out.push(`- Git window: ${c.since ?? 'open'} to ${c.until ?? 'open'}, ${c.commits_considered} commits${c.note ? ` (${c.note})` : ''}`);
  }
  out.push('');
  if (d.baseline) {
    const b = d.baseline;
    out.push(`- Baseline: ${b.new} new, ${b.rising} rising, ${b.falling} falling, ${b.resolved_reliable ? `${b.resolved_total} gone` : 'gone list not reliable (signatures were capped)'}`);
    for (const r of b.resolved) out.push(`  - gone: [${r.level}] ${r.message} (was ${r.count})`);
    out.push('');
  }
  if (d.hosts.quiet.length) out.push(`- Quiet hosts (stopped logging early): ${d.hosts.quiet.map((h) => `${h.host} (last ${h.last_seen})`).join(', ')}`, '');
  for (const c of d.clock_offsets) out.push(`- Clock offset ${c.logs.join(' vs ')}: ${c.offset_seconds} s over ${c.shared_ids} shared ids (${c.likely})`);
  if (d.clock_offsets.length) out.push('');
  if (d.bursts.length) {
    out.push('## Bursts', '');
    for (const b of d.bursts) {
      const fmt = (list) => list.map((x) => `${x.id} ${x.before}->${x.during}`).join(', ') || 'none';
      out.push(`- ${b.id} ${b.start} to ${b.end}: ${b.records} records${b.schedule ? ` (${b.reason} during schedule ${b.schedule})` : ''}; top ${b.top_signatures.map((x) => `${x.id} (${x.count})`).join(', ')}; rose ${fmt(b.rose)}; fell silent ${fmt(b.fell_silent)}`);
    }
    out.push('');
  }
  const viewLine = (id) => {
    const s = d.signatures.find((x) => x.id === id);
    const hostText = d.hosts && d.hosts.known === 0 ? 'no host data' : `${s.hosts_hit} host${s.hosts_hit === 1 ? '' : 's'} hit`;
    return `- ${s.id} [${s.level}] ${s.message} (${hostText}, ${s.count} record${s.count === 1 ? '' : 's'})`;
  };
  if (d.views && d.views.widest_impact.length) out.push('## Widest impact', '', ...d.views.widest_impact.slice(0, 5).map(viewLine), '');
  if (d.views && d.views.new_since_baseline && d.views.new_since_baseline.length) out.push('## New since baseline', '', ...d.views.new_since_baseline.slice(0, 5).map(viewLine), '');
  for (const s of d.signatures) {
    out.push(`## ${s.id} [${s.level}] ${s.message}`, '');
    out.push(`- Rank ${s.rank}: ${s.rank_reason}${s.vs_baseline ? `; vs baseline: ${s.vs_baseline.status} (was ${s.vs_baseline.previous_count})` : ''}`);
    out.push(`- Count: ${s.count}; first seen ${s.first_seen ?? 'unknown'}; last seen ${s.last_seen ?? 'unknown'}${s.no_timestamp_count ? `; ${s.no_timestamp_count} without timestamp` : ''}${s.with_stack ? `; ${s.with_stack} with a stack trace` : ''}`);
    if (s.hosts.length) out.push(`- Hosts: ${s.hosts.map((h) => `${h.host} (${h.count})`).join(', ')}`);
    if (s.affected_ids && typeof s.affected_ids.total === 'number') out.push(`- Distinct ids in its unusual window: ${s.affected_ids.total}${s.affected_ids.capped ? '+' : ''}`);
    out.push(`- Logs: ${s.logs.join(', ')}`, '');
    if (s.candidates) {
      if (s.candidates.length === 0) out.push('Candidate commits: none found in the window.', '');
      else {
        out.push('Candidate commits:', '');
        for (const c of s.candidates) out.push(`- ${c.sha.slice(0, 10)} ${c.author_time} [${c.reason}]${c.matched_files ? ` ${c.matched_files} matched files` : ''}`);
        out.push('');
      }
    }
  }
  return `${out.join('\n')}\n`;
}

async function writeOut(file, text, option) {
  try {
    await mkdir(path.dirname(path.resolve(file)), { recursive: true });
    await writeFile(file, text, 'utf8');
  } catch (err) {
    throw new DigestError(`cannot write the ${option} file (${errorCode(err)})`);
  }
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`digest.mjs: ${err.message}\n`);
    printUsageAndExit(2);
  }
  try {
    const digest = await buildDigest(args.logs, {
      maxSignatures: args.maxSignatures, year: args.year,
      repo: args.repo, since: args.since, timeBudgetMs: args.timeBudgetMs, baseline: args.baseline,
    });
    await writeOut(args.out, `${JSON.stringify(digest, null, 2)}\n`, '--out');
    if (args.md) await writeOut(args.md, renderMarkdown(digest), '--md');
    process.stdout.write(`digest.mjs: ${digest.totals.signatures} signatures from ${digest.totals.records} records; wrote the --out file${args.md ? ' and the --md file' : ''}\n`);
  } catch (err) {
    process.stderr.write(`digest.mjs: ${safeError(err)}\n`);
    process.exit(err instanceof DigestError || err instanceof CorrelateError ? 1 : 3);
  }
}

// Errors built by this tool name options, never their values; any other error is reported by its type and stack
// frames (file names without folders), never by its message (a parser error message can quote the input).
// One stack frame as `at <function> (<file name>:<line>:<col>)`: no folders (a folder can hold a user name, also with spaces).
function safeFrame(l) {
  const m = /^\s+at (?:(.+?) \()?(.+?)\)?$/.exec(l);
  if (!m) return '    at <frame>';
  const fn = m[1] && /^(?:async |new )?[\w$.<>]{1,80}$/.test(m[1]) ? m[1] : null;
  const base = m[2].split(/[\\/]/).pop();
  const loc = /^[\w.-]{1,80}(?::\d+){0,2}$/.test(base) ? base : '<file>';
  return fn ? `    at ${fn} (${loc})` : `    at ${loc}`;
}

function safeError(err) {
  if (err instanceof DigestError || err instanceof CorrelateError) return err.message;
  const frames = String(err && err.stack ? err.stack : '').split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 8).map(safeFrame);
  const name = err && typeof err.name === 'string' && /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : 'Error';
  return [`unexpected failure (${name}${err && KNOWN_ERROR_CODES.has(err.code) ? ` ${err.code}` : ''})`, ...frames].join('\n');
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`digest.mjs: ${safeError(err)}\n`);
    process.exit(1);
  });
}

export {
  parseArgs, parseTimestamp, detectLevel, parseFrame, templateOf, validTemplate,
  scanLogs, finalizeDigest, buildDigest, evictionVictim, renderMarkdown, validateProjection, safeError, DigestError, SCHEMA,
};