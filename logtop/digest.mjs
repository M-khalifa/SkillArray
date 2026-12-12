#!/usr/bin/env node
// Deterministic log digest: streams logs, groups errors into signatures,
// masks sensitive tokens, and (with --repo) lists candidate git commits.
// No model calls, no network. Design: logtop/README.md.

import { createReadStream } from 'node:fs';
import { stat, writeFile, mkdir, readFile, open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createGunzip } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { correlate, CorrelateError } from './correlate.mjs';
import { parseStructured, MAX_JSON_CHARS } from './formats.mjs';
import { newBuckets, addToBuckets, removeFromBuckets, noteLineBucket, analyzeSignatures, quietHosts, clockOffsets, SEVERITY } from './analyze.mjs';
import { extractIds, normalizeIdValues } from './ids.mjs';

const SCHEMA = 'logtop-digest/1';
const MAX_SEVERITY = Math.max(...Object.values(SEVERITY));
const DEFAULT_MAX_SIGNATURES = 200;
const DEFAULT_MAX_SAMPLE_LINES = 20;
const MAX_LINE_CHARS = 500;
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
const MAX_UNPARSED_SAMPLES = 3;
const MAX_UNPARSED_CHARS = 200;
const PARSED_SHARE_MIN = 0.95;
const MAX_HOSTS_TRACKED = 20000;
const MAX_HOSTS_PER_SIG = 1000;

class DigestError extends Error {}

function printUsageAndExit(code) {
  process.stderr.write(
    `Usage: node logtop/digest.mjs --log <file> [--log <file>...] --out <digest.json>\n` +
      `  [--md <digest.md>] [--repo <git repo> [--since <ISO time or commit>]]\n` +
      `  [--max-signatures N] [--max-sample-lines N] [--year YYYY] [--no-mask] [--time-budget SECONDS]\n` +
      `  [--baseline <earlier digest.json>]\n\n` +
      `--log: a log file; repeat for several. Read line by line, never loaded whole.\n` +
      `--out: digest JSON path (parent folders are created).\n` +
      `--md: also write a Markdown version.\n` +
      `--repo/--since: list candidate commits per signature; --since needs --repo.\n` +
      `--max-signatures: default ${DEFAULT_MAX_SIGNATURES}. --max-sample-lines: default ${DEFAULT_MAX_SAMPLE_LINES}.\n` +
      `--year: year for syslog timestamps (no year in the line). Default: the log file's modified year.\n` +
      `--no-mask: keep IP/MAC/email/hostname values (masking is on by default).\n` +
      `--baseline: an earlier digest of the same system; marks errors that are new since then.\n` +
      `--time-budget: stop reading after this many seconds (default ${DEFAULT_TIME_BUDGET_MS / 1000}); the unread rest is reported in warnings.\n` +
      `Timestamps without a zone are read as UTC.\n`
  );
  process.exit(code);
}

function parseArgs(argv) {
  const args = {
    logs: [], out: null, md: null, repo: null, since: null, mask: true,
    maxSignatures: DEFAULT_MAX_SIGNATURES, maxSampleLines: DEFAULT_MAX_SAMPLE_LINES, year: null,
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
    else if (tok === '--no-mask') args.mask = false;
    else if (tok === '--max-signatures') args.maxSignatures = takeInt(1);
    else if (tok === '--max-sample-lines') args.maxSampleLines = takeInt(1);
    else if (tok === '--year') args.year = takeInt(1970);
    else if (tok === '--baseline') args.baseline = takeValue();
    else if (tok === '--time-budget') args.timeBudgetMs = takeInt(1) * 1000;
    else if (tok === '-h' || tok === '--help') printUsageAndExit(0);
    else throw new DigestError(`unrecognized argument: ${tok}`);
  }
  if (args.logs.length === 0) throw new DigestError('at least one --log <file> is required');
  if (!args.out) throw new DigestError('--out <digest.json> is required');
  if (args.since && !args.repo) throw new DigestError('--since needs --repo');
  return args;
}

// ---------- timestamps ----------

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const LEVEL_WORDS = new Set(['FATAL', 'CRITICAL', 'CRIT', 'SEVERE', 'ERROR', 'WARN', 'WARNING', 'INFO', 'DEBUG', 'TRACE', 'NOTICE']);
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
    } else if ((z = /^ ([A-Z]{3,5})(?![A-Za-z])/.exec(rest)) && !LEVEL_WORDS.has(z[1])) {
      unknownZone = z[1];
      end += z[0].length;
    }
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
  if (!validParts(y.year, mon + 1, +m[2], +m[3], +m[4], +m[5])) return null;
  return { ms: Date.UTC(y.year, mon, +m[2], +m[3], +m[4], +m[5]), text: m[0].trimStart(), kind: 'syslog', unknownZone: null, mon, ...y };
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
    const off = m[7] && /^[+-]/.test(m[7]) ? zoneOffsetMs(m[7]) : 0;
    return partsTs(m[0], 'rfc1123', +m[3], mon + 1, +m[1], +m[4], +m[5], +m[6], null, off);
  }
  return null;
}

// Returns { ms, text, kind, unknownZone } or null. Anchored at the line start; `year` is only for syslog and klog lines.
// A syslog date that does not exist in the year gives invalid: true; any other date that does not exist gives null.
function parseTimestamp(line, year = new Date().getUTCFullYear()) {
  const t = readTimestamp(line, year);
  return t && t.invalid && t.kind !== 'syslog' ? null : t;
}

// Like parseTimestamp, but a date of a known shape that does not exist gives { ms: null, invalid: true }.
function readTimestamp(line, year) {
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
const BRACKET_LEVEL_RE = /\[(?:\w+:)?(fatal|crit|critical|error|warn|warning|info|debug|notice|emerg|alert|err|eror|wrn|ftl|crt)\]/i;
// A level word in any letter case right where the level column starts: after the timestamp (`<ts>\terror\t`, `<ts> warn`), or at
// the start of an untimed line when a colon follows (.NET `fail:`, `error:`, `warn:`).
const LEAD_LEVEL_RE = /^[\s|,\]-]*[[(<]?(fatal|panic|critical|crit|severe|error|err|warn|warning|emerg|alert|fail)[\])>]?(?=([\s:|,]|$))/i;
const KV_LEVEL_RE = /(?:^|[\s,;])(?:level|severity|lvl|loglevel)[ \t]*[=:][ \t]*"?(fatal|panic|critical|crit|severe|error|err|warn|warning|emerg|alert)(?![A-Za-z])/i;
const LEVEL_OF_WORD = { FATAL: 'FATAL', PANIC: 'FATAL', EMERG: 'FATAL', ALERT: 'FATAL', FTL: 'FATAL', CRITICAL: 'CRITICAL', CRIT: 'CRITICAL', CRT: 'CRITICAL',
  ERROR: 'ERROR', SEVERE: 'ERROR', ERR: 'ERROR', EROR: 'ERROR', FAIL: 'ERROR', WARN: 'WARN', WARNING: 'WARN', WRN: 'WARN' };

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

// ---------- shared token patterns (linear: every start is anchored by a lookbehind) ----------

const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+(?:@|%40)(?:[A-Za-z0-9_-]+\.)+[A-Za-z]{2,}(?![A-Za-z0-9_-])/g;
const EMAIL_BRACKET_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+(?:@|%40)\[[0-9A-Fa-f:.]{2,45}\]/g;
const MAC_RE = /(?<![0-9A-Fa-f:-])[0-9A-Fa-f]{2}(?:[:-][0-9A-Fa-f]{2}){5}(?![0-9A-Fa-f:-])/g;
const MAC_DOT_RE = /(?<![0-9A-Fa-f.])[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}(?![0-9A-Fa-f.])/g;
const MAC_KEYED_RE = /(?<![A-Za-z0-9_])((?:mac(?:addr(?:ess)?)?|hwaddr|ether)(?:\s*[=:]\s*|\s+))[0-9A-Fa-f]{12}(?![0-9A-Fa-f])/gi;
const IPV6_RE = /(?<![\w:])(?:[0-9A-Fa-f]{0,4}:){2,7}(?:(?:\d{1,3}\.){3}\d{1,3}|[0-9A-Fa-f]{0,4})(?:(?![\w:])|(?=:\d{1,5}(?![\w:])))/g;
const IP_DASH_RE = /(?<![A-Za-z0-9])ip-\d{1,3}-\d{1,3}-\d{1,3}-\d{1,3}(?![0-9])/gi;
const IPV4_RE = /(?<![0-9]|[0-9]\.)(?:\d{1,3}\.){3}\d{1,3}(?![0-9]|\.[0-9])/g;
const HOST_RE = /(?<![A-Za-z0-9_@.%-])(?:[A-Za-z0-9_-]+\.)+[A-Za-z]{2,24}(?![A-Za-z0-9_-])(?!\.[A-Za-z0-9_<])(?!\()/g;
// scheme://[userinfo@]host[:port][,host[:port]...]: the host list of a URL, one or several hosts.
const URL_AUTH_RE = /(\b([a-z][a-z0-9+.-]{1,15}):\/\/(?:[^\s\/@]*@)?)([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*(?::\d{1,5})?(?:,[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*(?::\d{1,5})?)*)/g;
const LOCALHOST_EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@localhost(?![A-Za-z0-9_.-])/g;

const FILE_EXTENSIONS = new Set(('java json log txt cfg conf yaml yml xml html htm bash mjs cjs js jsx ts tsx go rb php cpp hpp ' +
  'class jar sql ini lock pid csv tsv toml gz tar png jpg jpeg svg css kt scala war ear dll exe bat ps1 tmp bak out err sock').split(' '));
const AMBIGUOUS_EXTENSIONS = new Set(['py', 'sh', 'rs', 'md', 'pl', 'ps', 'cs', 'cc', 'so', 'zip', 'mov']);
// A dotted host name directly followed by a file extension (db01.corp.example.com.conf).
const HOST_FILE_EXTENSIONS = [...new Set([...FILE_EXTENSIONS, 'jsn', 'zip', 'tgz'])];
const HOST_FILE_RE = new RegExp(String.raw`(?<![A-Za-z0-9_@.%-])(?:[A-Za-z0-9_-]+\.){2,}[A-Za-z]{2,24}(?=\.(?:${HOST_FILE_EXTENSIONS.join('|')})(?![A-Za-z0-9_]))`, 'g');
const METHOD_WORDS = new Set(('get set put exec call send read write open close start stop init main load save push pop add remove ' +
  'update create emit then catch finally map filter apply bind connect fetch parse join split keys values length size count text ' +
  'data body done next end log debug warn error trace fatal').split(' '));
const KNOWN_TLDS = new Set(('com net org io co edu gov mil int info biz dev app ai cloud local internal corp lan home xyz online site tech me us uk de fr nl in cn jp ru br au ca md').split(' '));
const STRONG_TLDS = new Set(['com', 'edu', 'gov', 'mil', 'biz', 'local', 'internal', 'corp', 'lan']);
const PACKAGE_ROOTS = new Set(['com', 'org', 'net', 'io', 'java', 'javax', 'jakarta', 'sun', 'jdk', 'android', 'kotlin', 'scala']);

// Decides whether a dotted match is a hostname rather than a file, member call, class or package name.
function hostLike(m) {
  const parts = m.split('.');
  const last = parts[parts.length - 1];
  const lower = last.toLowerCase();
  if (FILE_EXTENSIONS.has(lower) || METHOD_WORDS.has(lower)) return false;
  if (parts.length === 2 && AMBIGUOUS_EXTENSIONS.has(lower)) return false;
  if (last !== lower && last !== last.toUpperCase() && !KNOWN_TLDS.has(lower)) return false;
  if (parts.length >= 3 && PACKAGE_ROOTS.has(parts[0]) && !STRONG_TLDS.has(lower)) return false;
  if (parts.length === 2 && /^[A-Z][a-z]+(?:[A-Z][a-z]+)*$/.test(parts[0]) && !STRONG_TLDS.has(lower)) return false;
  return true;
}

const CONFIG_FIRST_LABELS = new Set('app application appsettings config settings messages strings translations locale locales i18n lang labels resources logging'.split(' '));
const ENV_LAST_LABELS = new Set('local dev prod production test staging development default example sample override'.split(' '));

// app.config.local.ini and messages.pt.br.json are config and locale files, not host names.
function hostFileLike(m) {
  const dot = m.lastIndexOf('.');
  const last = m.slice(dot + 1).toLowerCase();
  if (CONFIG_FIRST_LABELS.has(m.slice(0, m.indexOf('.')).toLowerCase()) && (ENV_LAST_LABELS.has(last) || last.length === 2)) return false;
  return hostLike(m) && (KNOWN_TLDS.has(last) || m.length - dot === 3);
}

const NETWORK_SCHEMES = new Set(('http https ftp ftps sftp ssh ws wss tcp udp amqp amqps redis rediss postgres postgresql mysql mongodb ldap ldaps smtp ' +
  'smtps imap kafka nats grpc jdbc').split(' '));

// Masks each host of a URL host list: dotted names that look like hosts, and single-label names when
// the URL has credentials or a network scheme (never localhost). `mark()` returns the replacement text.
function replaceUrlHosts(pre, scheme, hosts, mark) {
  const creds = pre.includes('@');
  return hosts.split(',').map((h) => {
    const [name, port = ''] = h.split(/(?=:\d)/);
    const dotted = name.includes('.');
    const hit = name.toLowerCase() !== 'localhost' && !/^\d+$/.test(name) && (dotted ? creds || hostLike(name) : creds || NETWORK_SCHEMES.has(scheme));
    return hit ? mark() + port : h;
  }).join(',');
}

const VERSION_CUE_RE = /(?<![A-Za-z0-9_])(?:v|ver|version|release|build|rev|revision)\s*[:=]?\s*$|[=<>~!]=\s*$/i;
const VERSION_SUFFIX_RE = /^(?:-(?:rc|alpha|beta|snapshot|final|release|pre|ga|dev|m)(?![A-Za-z])|\+[A-Za-z0-9])/i;

// A four-part dotted number is an IPv4 address unless an octet is above 255, a version word or
// operator comes right before it (version, v, build, ==, >=), or a -tag / +build suffix follows it.
function isIpv4(m, offset, whole) {
  if (m.split('.').some((o) => Number(o) > 255)) return false;
  if (VERSION_CUE_RE.test(whole.slice(Math.max(0, offset - 16), offset))) return false;
  return !VERSION_SUFFIX_RE.test(whole.slice(offset + m.length, offset + m.length + 12));
}

function isIpv6(s) {
  if (!/[0-9A-Fa-f]/.test(s)) return false;
  const colons = (s.match(/:/g) || []).length;
  if (s.includes('::')) return true;
  return s.includes('.') ? colons >= 6 : colons >= 7;
}

// ---------- normalisation (signature keys) ----------

const MAX_MESSAGE_CHARS = 2000;

const NORMALISERS = [
  [/"[^"\n]*"|(?<![\w])'[^'\n]*'(?!\w)|`[^`\n]*`/g, '<str>'],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>'],
  [EMAIL_BRACKET_RE, '<email>'],
  [EMAIL_RE, '<email>'],
  [MAC_RE, '<mac>'],
  [MAC_DOT_RE, '<mac>'],
  [IPV6_RE, (m) => (isIpv6(m) ? '<ip>' : m)],
  [IPV4_RE, (m, offset, whole) => (isIpv4(m, offset, whole) ? '<ip>' : m)],
  [HOST_FILE_RE, (m) => (hostFileLike(m) ? '<host>' : m)],
  [URL_AUTH_RE, (m, pre, scheme, hosts) => pre + replaceUrlHosts(pre, scheme, hosts, () => '<host>')],
  [HOST_RE, (m) => (hostLike(m) ? '<host>' : m)],
  [/(?<![0-9A-Za-z])0x[0-9a-fA-F]+(?![0-9A-Za-z])|(?<![0-9A-Za-z])(?=[0-9a-f]*[a-f])(?=[0-9a-f]*[0-9])[0-9a-f]{8,}(?![0-9A-Za-z])/gi, '<hex>'],
  [/(?:[A-Za-z]:)?(?:[\\/][\w.@+~-]+){3,}/g, (m) => {
    const sep = m.includes('\\') ? '\\' : '/';
    const parts = m.split(/[\\/]/).filter(Boolean);
    const lead = /^[A-Za-z]:/.test(m) ? '' : sep;
    return `${lead}${parts.slice(0, 2).join(sep)}${sep}<path>`;
  }],
  [/\d+(?:\.\d+)?/g, '<n>'],
  [/\bsub-exceptions?\b/g, 'sub-exceptions'],
];

function normalizeMessage(text) {
  let s = redactSecrets(String(text).slice(0, MAX_MESSAGE_CHARS));
  s = normalizeIdValues(s);
  for (const [re, rep] of NORMALISERS) s = s.replace(re, rep);
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > 300 ? `${s.slice(0, 300)}...` : s;
}

// ---------- masking ----------

function newMaskCounts() {
  return { email: 0, mac: 0, ipv6: 0, ipv4: 0, hostname: 0, secret: 0, query: 0 };
}

// A lone word after "key:" or after Bearer/Basic is prose only when it is a status or filler word (or CamelCase made of them,
// such as NotFound); any other word is the value. The list is closed on purpose: an unknown word is treated as a secret.
const PROSE_WORDS = new Set(('a an the is are was were be been not no cannot can could should must may might will would shall needs need needed ' +
  'required requires invalid missing empty expired expiring disabled enabled incorrect wrong mismatch rejected failed failure unknown unset none null ' +
  'undefined true false consent policy reset changed updated update hash hashed length check validation authentication authorization scheme auth ' +
  'credentials header type realm manager rotation rotated too short long weak strong same old accepted denied provided supplied specified found set ' +
  'used ignored redacted hidden masked encrypted configuration token realm for in of to on at and or but if when while with without ' +
  'ok okay present absent loaded loading refresh refreshed refreshing revoked revoking issued issuing valid validated validating verified verifying ' +
  'changing rotate rotating generated generating mounted skipped started starting stopped expire expires closed closing succeeded success successful ' +
  'successfully sent sending prompt prompted pending blocked granted allowed approved created deleted removed added saved stored cached cleared renewed ' +
  'requested received retrieved fetched applied enforced restored synced initialized ready done complete completed timeout unavailable available ' +
  'forbidden unauthorized unauthenticated authenticated locked unlocked active inactive queue full connection refused error errors tokens secrets ' +
  'passwords cookies sessions keys only via from by as using').split(' '));
const SCHEME_WORDS = /^(?:Bearer|Basic|Digest|Token|ApiKey|NTLM|Negotiate)$/i;

function isProse(token) {
  if (!/^[A-Za-z]+$/.test(token)) return false;
  if (PROSE_WORDS.has(token.toLowerCase())) return true;
  const humps = token.match(/[A-Z][a-z]+/g);
  return humps !== null && humps.length >= 2 && humps.join('') === token && humps.every((w) => PROSE_WORDS.has(w.toLowerCase()));
}

// A key is secret by its words (split at _ - . and camelCase): the last word is a secret noun, or a qualifier
// (hash, confirm, value, base, id, ...) after one. password_hash, passwordConfirm, secret_key_base, api_key_id and
// ASP.NET_SessionId are secret; password_min_length, token_count and max_tokens are not.
const KEY_HINT_RE = /pass|pw|secret|token|cred|sess|sid|signature|key|cookie/i;
const KEY_NOUNS = new Set('password passwd passphrase passcode pass pwd pw secret token creds credential credentials session sess sid signature apikey cookie'.split(' '));
const KEY_NOUN_END_RE = /(?:password|passwd|secret|token|sessionid|sessid|apikey)$/;
const KEY_PAIR_FIRST = new Set('api access private secret client signing encryption master'.split(' '));
const KEY_QUALIFIERS = new Set('hash confirmation confirm value base id key digest salt enc encrypted b64 base64 raw plain plaintext old new current str string text val data'.split(' '));
const COOKIE_KEY_RE = /^(?:set-)?cookies?$/i;

// Returns 'pwd', 'sid', 'secret' or null.
function secretKeyKind(key) {
  if (!KEY_HINT_RE.test(key) || COOKIE_KEY_RE.test(key)) return null;
  const segs = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[\s_.-]+/).filter(Boolean).map((x) => x.toLowerCase());
  const noun = (i) => i >= 0 && (KEY_NOUNS.has(segs[i]) || KEY_NOUN_END_RE.test(segs[i]) || (segs[i] === 'key' && i > 0 && KEY_PAIR_FIRST.has(segs[i - 1])));
  let i = segs.length - 1;
  for (let q = 0; q < 2 && i > 0 && !noun(i) && KEY_QUALIFIERS.has(segs[i]); q++) i -= 1;
  if (!noun(i)) return null;
  return segs[i] === 'pwd' || segs[i] === 'sid' ? segs[i] : 'secret';
}

// A quoted value with no closing quote (cut line, broken log) runs to the end of the line.
const VALUE_ALT = String.raw`\\"(?:[^"\\]|\\(?!"))*(?:\\"|$)|"(?:[^"\\\n]|\\.)*(?:"|(?=\n)|$)|'[^'\n]*(?:'|(?=\n)|$)|[^\s,;&"'}\])]+`;
const KEY_HEAD_RE = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)(?:\\?["'])?[ \t]*(=>|=|:)[ \t]*/g;
const VALUE_AT_RE = new RegExp(VALUE_ALT, 'y');
// ENV REDIS_PASSWORD value, PASSWORD value: an upper-case password, secret or token key, then spaces, then the value.
const CAPS_KEY_RE = /(?<![A-Za-z0-9_.-])((?:[A-Z][A-Z0-9_]*)?(?:PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN))([ \t]+)([^\s,;&"'}\])]+)/g;
const NATIVE_KEY_RE = new RegExp(String.raw`(?<![\p{L}\p{N}_])((?:mot[ _]de[ _]passe|passwort|kennwort|contrase[ñn]a|senha|wachtwoord|lösenord|hasło|parola|şifre|пароль|パスワード|密码|密碼|비밀번호)(?:\\?["'])?[ \t]*(=>|=|:)[ \t]*)(${VALUE_ALT})`, 'giu');
// <password>value</password>, or cut before the closing tag (a bare <secret> placeholder is followed by other text)
const XML_KEY_RE = /<([A-Za-z_][\w.-]*)((?:\s[^<>]*)?>)([^<\n]+)(?=<\/\1>|\n|$)/g;
const URLENC_KEY_RE = /((?:^|[^A-Za-z0-9_.%-]|%26|%3[Ff]|%2[Cc])([A-Za-z0-9_.-]+)%3[Dd])((?:[^\s&%"]|%(?!26)[0-9A-Fa-f]{2})+)/g;
const COOKIE_RE = /(?<![A-Za-z0-9_-])((?:Set-Cookie|Cookie|cookies?)(?:\\?["'])?[ \t]*(=>|=|:)[ \t]*)((?:"[^"\n]*"|'[^'\n]*'|[^\s;]+)(?:;[ \t]*[^\s;]+)*)/gi;
const PATHISH_RE = /^(?:["']?\/|["']?[A-Za-z]:[\\/])/;
const OPEN_QUOTE_RE = /^\\?["']/;
const PLACEHOLDER_RE = /^<(?:masked:\w+|secret|n|str|id|uuid|hex)>$/;
const LITERAL_RE = /^(?:true|false|null|nil|undefined)$/i;
const AUTH_SCHEMES = 'Bearer|Basic|Digest|Token|ApiKey|NTLM|Negotiate|AWS4-HMAC-SHA256|OAuth|HOBA|Mutual|Signature|SCRAM-SHA-256|SCRAM-SHA-1';
// Digest/AWS4 style: name=value pairs after the scheme, masked as one value.
const AUTH_PARAMS = String.raw`[\w-]+=(?:"[^"\n]*(?:"|$)|[^\s,"]*)(?:[ \t]*,[ \t]*[\w-]+=(?:"[^"\n]*(?:"|$)|[^\s,"]*))*`;
const AUTHZ_RE = new RegExp(String.raw`(?<![A-Za-z0-9_-])((?:Proxy-)?Authorization(?:\\?["'])?[ \t]*([:=])[ \t]*)((?:${AUTH_SCHEMES})[ \t]+)?(${AUTH_PARAMS}|"[^"\n]*(?:"|$)|'[^'\n]*(?:'|$)|[^\s,;&"']+)`, 'gi');

// Keeps a value that is a placeholder, a literal (true, false, null) or, after ":" or spaces, a prose word.
function keepValue(kind, sep, value, before) {
  const q = OPEN_QUOTE_RE.exec(value)?.[0] ?? '';
  const inner = q ? value.replace(OPEN_QUOTE_RE, '').replace(/\\?["']$/, '') : value;
  if (q === '' && (PLACEHOLDER_RE.test(inner) || LITERAL_RE.test(inner))) return true;
  if (q === '' && sep !== '=' && sep !== '=>' && isProse(inner)) return true;
  if (kind === 'pwd' && PATHISH_RE.test(value)) return true;
  // Oracle SIDs (ORCL, oracle sid: ORCLPROD1) are database names; a session sid is 8+ characters.
  if (kind === 'sid' && (inner.length < 8 || /oracle[ \t_]*$/i.test(before))) return true;
  return false;
}

// key=value / key: value / key => value with a secret key. Scanning resumes right after the separator of any other
// key, so a value such as `dump:  password: x` or `https://h/cb?token=x` is still looked into.
function maskKeyedValues(text, mark, onHit) {
  let out = '';
  let last = 0;
  KEY_HEAD_RE.lastIndex = 0;
  let m;
  while ((m = KEY_HEAD_RE.exec(text)) !== null) {
    const kind = secretKeyKind(m[1]);
    if (!kind) continue;
    const end = m.index + m[0].length;
    VALUE_AT_RE.lastIndex = end;
    const v = VALUE_AT_RE.exec(text);
    if (!v) continue;
    const before = `${text.slice(Math.max(0, m.index - 12), m.index)}${m[1].slice(0, -3)}`;
    if (keepValue(kind, m[2], v[0], before)) continue;
    out += `${text.slice(last, end)}${mark}`;
    last = end + v[0].length;
    KEY_HEAD_RE.lastIndex = last;
    onHit();
  }
  return last === 0 ? text : out + text.slice(last);
}

function authorization(mark, m, head, sep, scheme, value) {
  if (scheme) return `${head}${scheme}${mark}`;
  if (SCHEME_WORDS.test(value) || PLACEHOLDER_RE.test(value)) return null;
  return sep === ':' && isProse(value) ? null : `${head}${mark}`;
}

// A standalone Bearer token is masked unless it is a prose word or an auth parameter name (realm="api"); a standalone
// Basic value only when it looks encoded (a digit, +, /, = or an inner capital), since "basic" is an ordinary word.
function bearerBasic(mark, m, head, tok) {
  if (isProse(tok) || PLACEHOLDER_RE.test(tok)) return null;
  if (/^(?:realm|charset|scope|error|nonce|algorithm|qop|opaque|domain|stale|title)=$/i.test(tok)) return null;
  if (/^basic/i.test(head) && !/[0-9+\/=]|.[A-Z]/.test(tok)) return null;
  return `${head}${mark}`;
}

// [regex, replacer(mark, match, ...groups, offset, whole)]; the replacer returns the new text or null to leave the match.
const SECRET_RULES = [
  [AUTHZ_RE, authorization],
  [/(?<![A-Za-z0-9_-])((?:Bearer|Basic)[ \t]+)([A-Za-z0-9._~+\/-]+=*)/gi, bearerBasic],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, (mark) => mark],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, (mark) => mark],
  [/(?<![A-Za-z0-9])(secret(?:[_ -]?(?:access[_ -]?)?key)?\s*[=: ]\s*["']?)[A-Za-z0-9\/+=]{40}(?![A-Za-z0-9\/+=])/gi, (mark, m, head) => `${head}${mark}`],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, (mark) => mark],
  [XML_KEY_RE, (mark, m, name, rest, value) => (secretKeyKind(name) && !PLACEHOLDER_RE.test(value) ? `<${name}${rest}${mark}` : null)],
  [URLENC_KEY_RE, (mark, m, head, key) => (secretKeyKind(key) ? `${head}${mark}` : null)],
  [NATIVE_KEY_RE, (mark, m, head, sep, value) => (keepValue('secret', sep, value, '') ? null : `${head}${mark}`)],
  [COOKIE_RE, (mark, m, head, sep, value) => (keepValue('secret', sep, value, '') || (sep === ':' && /^\d+$/.test(value)) ? null : `${head}${mark}`)],
  maskKeyedValues,
  [CAPS_KEY_RE, (mark, m, key, gap, value) => (keepValue('secret', ' ', value, '') ? null : `${key}${gap}${mark}`)],
  [/(\b[a-z][a-z0-9+.-]{1,15}:\/\/)[^\s\/@:]*:[^\s\/]+@/g, (mark, m, head) => `${head}${mark}@`],
];

// A line that ends with a secret key and its separator, or with a Bearer/Basic/Authorization head: its value is on the next line.
const DANGLING_KEY_RE = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)(?:\\?["'])?[ \t]*(?:=>|=|:)$/;
const DANGLING_SCHEME_RE = /(?:(?<![A-Za-z0-9_-])(?:Bearer|Basic|Digest)|Authorization(?:\\?["'])?[ \t]*[:=])$/i;

function endsWithSecretKey(line) {
  const tail = line.trimEnd().slice(-120);
  const c = tail[tail.length - 1];
  if (c === '=' || c === ':' || c === '>') {
    const m = DANGLING_KEY_RE.exec(tail);
    return m !== null && secretKeyKind(m[1]) !== null;
  }
  return DANGLING_SCHEME_RE.test(tail);
}

// The value that continues a dangling key: the first token (or quoted text) of the line.
function maskContinuation(line, mark) {
  return line.replace(/^(\s*)(?:"[^"\n]*(?:"|$)|'[^'\n]*(?:'|$)|\S+)/, (m, ws) => `${ws}${mark}`);
}

// Applies every rule once, in order; `mark` replaces a secret and `onHit` is called per replacement.
function applySecretRules(text, mark, onHit) {
  let s = text;
  for (const rule of SECRET_RULES) {
    if (typeof rule === 'function') {
      s = rule(s, mark, onHit);
      continue;
    }
    const [re, fn] = rule;
    s = s.replace(re, (...a) => {
      const r = fn(mark, ...a);
      if (r === null) return a[0];
      onHit();
      return r;
    });
  }
  return s;
}

// Signature text is built from digits-normalised text, so secrets must go before normalisation.
function redactSecrets(text) {
  return applySecretRules(text, '<secret>', () => {});
}

const QUERY_RE = /\b((?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+[^\s?"]*)\?[^\s"]*/g;

// `hosts: false` is for code identifiers (frames, function names, file paths), where dotted names are not hosts.
function maskText(text, counts, { hosts = true } = {}) {
  const hit = (kind) => () => {
    counts[kind] += 1;
    return `<masked:${kind}>`;
  };
  let s = String(text);
  s = applySecretRules(s, '<masked:secret>', () => {
    counts.secret += 1;
  });
  s = s.replace(QUERY_RE, (m, head) => {
    counts.query += 1;
    return `${head}?<masked:query>`;
  });
  s = s.replace(IP_DASH_RE, hit('ipv4'));
  s = s.replace(LOCALHOST_EMAIL_RE, hit('email'));
  s = s.replace(EMAIL_BRACKET_RE, hit('email')).replace(EMAIL_RE, hit('email'));
  s = s.replace(MAC_KEYED_RE, (m, key) => {
    counts.mac += 1;
    return `${key}<masked:mac>`;
  });
  s = s.replace(MAC_RE, hit('mac')).replace(MAC_DOT_RE, hit('mac'));
  s = s.replace(IPV6_RE, (m) => (isIpv6(m) ? hit('ipv6')() : m));
  s = s.replace(IPV4_RE, (m, offset, whole) => (isIpv4(m, offset, whole) ? hit('ipv4')() : m));
  s = s.replace(URL_AUTH_RE, (m, pre, scheme, hosts) => pre + replaceUrlHosts(pre, scheme, hosts, hit('hostname')));
  if (hosts) {
    s = s.replace(HOST_FILE_RE, (m) => (hostFileLike(m) ? hit('hostname')() : m));
    // connect.sid=<masked:secret> is a key, not a host
    s = s.replace(HOST_RE, (m, offset, whole) => (hostLike(m) && !/^[ \t]*[:=][ \t]*<masked:secret>/.test(whole.slice(offset + m.length, offset + m.length + 20)) ? hit('hostname')() : m));
  }
  return s;
}

// ---------- scanning ----------

function clip(line) {
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}...` : line;
}

function newRecord(level, ts, headline, bare, line, logFile, host = null) {
  return {
    level, ts, host, headline, bare, exc: null, rootCause: null, inGroup: false, pyTrace: false, hadTrace: false, chainPending: false, blank: false,
    head: [line], tail: [], omitted: 0, frames: [], logFile,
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

function addLine(rec, line, cap) {
  const headCap = cap >= 8 ? cap - 6 : cap;
  if (rec.head.length < headCap) {
    rec.head.push(line);
    return;
  }
  if (cap < 8) {
    rec.omitted += 1;
    return;
  }
  rec.tail.push(line);
  if (rec.tail.length > 5) {
    rec.tail.shift();
    rec.omitted += 1;
  }
}

function recordSample(rec) {
  if (rec.omitted === 0) return [...rec.head, ...rec.tail];
  return [...rec.head, `... ${rec.omitted} lines omitted ...`, ...rec.tail];
}

function headlineOf(line, ts, lv) {
  let s = ts ? line : line.replace(TIME_ONLY_RE, ' ');
  if (ts) {
    s = s.replace(ts.text, ' ');
    if (ts.kind === 'syslog') s = s.replace(/^\s*(?:<\d+>)?\s*\S+\s+/, '');
  }
  if (lv) {
    const idx = detectLevel(s) ?? (lv.lead ? leadLevel(s, Boolean(ts)) : null);
    if (idx && idx.index >= 0) s = `${s.slice(0, idx.index)} ${s.slice(idx.index + idx.length)}`;
  }
  return s.replace(/^[\s\-:|,]+/, '').trim();
}

function signatureText(rec) {
  if (rec.bare) return normalizeMessage(rec.exc ?? rec.headline);
  let s = normalizeMessage(rec.headline);
  if (rec.exc) s += ` :: ${normalizeMessage(rec.exc)}`;
  if (rec.rootCause) s += ` <= ${normalizeMessage(rec.rootCause)}`;
  return s;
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
    sampleLinesTruncated: 0,
    logs: [],
    buckets: newBuckets(),
    lineRange: { start: null, end: null },
    hostStats: new Map(),
    hostsCapped: false,
    multiFile: false,
    allIds: new Set(),
    idsCapped: false,
  };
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
  state.buckets.sigMaps.delete(sig.buckets);
  removeFromBuckets(state.buckets, sig.buckets);
  noteDropped(state, sig.key, sig.level, sig.count);
}

function commitRecord(state, rec, fileStat) {
  fileStat.records += 1;
  if (rec.ts === null) fileStat.no_timestamp_records += 1;
  const sigText = signatureText(rec);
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
    const frames = rec.frames.filter(usableFrame);
    state.sampleLinesTruncated += rec.omitted;
    sig = {
      key, hash: createHash('sha1').update(key).digest('hex').slice(0, 12), level: rec.level, message: sigText, count: 0, first_seen_ms: null, last_seen_ms: null,
      no_timestamp_count: 0, after_non_error_count: 0, sample: recordSample(rec), sample_truncated_lines: rec.omitted,
      frames: frames.slice(0, MAX_LIST), source_files: [], functions: [], logs: [],
      buckets: new Map(), hosts: new Map(), idRecs: [], idRecsDropped: 0,
      match_text: [rec.headline, rec.exc, rec.rootCause].filter(Boolean).join('\n'),
    };
    state.sigs.set(key, sig);
    state.buckets.sigMaps.add(sig.buckets);
  }
  sig.count += 1;
  if (rec.afterNonError) sig.after_non_error_count += 1;
  if (rec.ts !== null) {
    const ids = extractIds(rec.head.join('\n'));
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
  for (const f of rec.frames) {
    if (!usableFrame(f) || isJdkFrame(f)) continue;
    pushUnique(sig.source_files, f.file);
    pushUnique(sig.functions, f.function);
  }
  pushUnique(sig.logs, rec.logFile);
}

// Remembers every id seen (for the share check) and, with several logs, its first-seen time per file.
function trackIds(state, fileStat, line, ms) {
  for (const id of extractIds(line)) {
    if (state.allIds.size < state.opts.maxIds) state.allIds.add(id);
    else state.idsCapped = true;
  }
  if (!state.multiFile || ms === null) return;
  for (const id of extractIds(line, { sessions: true })) {
    if (!fileStat.ids.has(id) && fileStat.ids.size < MAX_IDS_PER_FILE) fileStat.ids.set(id, ms);
  }
}

function commitStructured(state, st, line, file, fileStat, cap) {
  const frames = [];
  let exc = null;
  for (const l of st.stack ?? []) {
    const fr = parseFrame(l);
    if (fr && frames.length < MAX_FRAMES_PER_RECORD) frames.push(fr);
    else if (exc === null && !fr && EXC_START_RE.test(l.trim())) exc = l.trim();
  }
  const rec = newRecord(st.level, st.ts, st.message, false, line.slice(0, MAX_RAW_LINE_CHARS), file, st.host);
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

// Raw byte chunks of the file; gzip is detected by its magic bytes and unpacked on the fly.
async function* openContent(file, ctx) {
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

function timeOnlyLevel(line, found) {
  const m = TIME_ONLY_RE.exec(line);
  return m !== null && found.index >= m[0].length && found.index - m[0].length <= TIME_ONLY_LEVEL_WINDOW;
}

async function scanFile(state, file, year, size) {
  const cap = state.opts.maxSampleLines;
  const fileStat = {
    file, lines: 0, records: 0, no_timestamp_records: 0, truncated_lines: 0, unknown_zone_records: 0, unknown_zones: [],
    parsed_lines: 0, unparsed_lines: 0, unparsed_samples: [], read_error: null, ids: new Map(),
    budget_stop: null, skipped: null, year_inferred: null, invalid_dates: 0,
  };
  state.logs.push(fileStat);
  if (state.logs.length > 1 && Date.now() >= state.deadline) {
    fileStat.skipped = 'time-budget';
    return;
  }
  const ctx = { truncatedLines: 0 };
  let cur = null;
  let afterNonError = false;
  let danglingKey = false;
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
        if (cur) cur.blank = true;
        continue;
      }
      const afterSecretKey = danglingKey;
      danglingKey = endsWithSecretKey(line);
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
          fileStat.parsed_lines += 1;
          addLine(cur, rawLine, cap);
          continue;
        }
        afterNonError = Boolean(cur.ignore);
        flush();
      }
      const st = parseStructured(line, deps);
      if (st) {
        afterNonError = false;
        fileStat.parsed_lines += 1;
        if (st.ts !== null) noteLine(state, st.ts, st.host);
        trackIds(state, fileStat, line, st.ts);
        if (st.level) commitStructured(state, st, rawLine, file, fileStat, cap);
        continue;
      }
      const ts = readTimestamp(line, year);
      if (ts) acceptSyslog(year, ts);
      if (ts && ts.invalid) fileStat.invalid_dates += 1;
      const tsMs = ts && !ts.invalid ? ts.ms : null;
      trackIds(state, fileStat, line, tsMs);
      let found = detectLevel(line);
      if (!found && ts) found = ts.level ? { level: ts.level, index: -1, length: 0, lead: true } : ts.kind === 'syslog' ? null : leadLevel(line.slice(ts.text.length), true);
      else if (!found && !EXC_START_RE.test(line)) found = leadLevel(line, false);
      let lv = found && (ts || found.lead || UNTIMED_LEVEL_RE.test(line) || timeOnlyLevel(line, found)) ? found : null;
      // A level word right after a date-like prefix that could not be read: kept without a time and counted as an invalid date.
      const unreadable = !lv && found !== null && !ts && unreadableDatePrefix(line, found.index);
      if (unreadable) {
        lv = found;
        fileStat.invalid_dates += 1;
      }
      const header = TRACE_HEADER_RE.test(line);
      const bareExc = !lv && EXC_START_RE.test(line);
      const groupHead = !lv && GROUP_HEADER_RE.test(line);
      const afterNon = afterNonError && !ts && !lv && (header || bareExc || groupHead);
      afterNonError = false;
      if (ts || lv || header || bareExc || groupHead) fileStat.parsed_lines += 1;
      else {
        fileStat.unparsed_lines += 1;
        // kept whole and cut only after masking, so a cut never opens a quoted secret
        if (fileStat.unparsed_samples.length < MAX_UNPARSED_SAMPLES) fileStat.unparsed_samples.push({ text: line, afterKey: afterSecretKey });
      }
      const host = ts ? hostOf(line, ts) : null;
      if (tsMs !== null) noteLine(state, tsMs, host);
      if (lv || header || bareExc || groupHead) {
        if (ts && ts.unknownZone) {
          fileStat.unknown_zone_records += 1;
          if (!fileStat.unknown_zones.includes(ts.unknownZone) && fileStat.unknown_zones.length < 5) fileStat.unknown_zones.push(ts.unknownZone);
        }
        const headline = unreadable ? headlineOf(line.slice(lv.index), null, lv) : headlineOf(line, ts, lv);
        cur = newRecord(lv ? lv.level : 'ERROR', tsMs, headline, !lv, rawLine, file, host);
        cur.afterNonError = afterNon;
        if (header) {
          cur.pyTrace = true;
          cur.hadTrace = true;
        } else if (groupHead) cur.inGroup = true;
        else if (bareExc) cur.exc = line.trim();
      } else if (ts) {
        cur = newRecord(null, tsMs, '', true, rawLine, file, host);
        cur.ignore = true;
      }
    }
    if (Date.now() >= state.deadline && (ctx.gz || ctx.bytesRead < size)) {
      fileStat.budget_stop = { lines_read: fileStat.lines, bytes_read: ctx.bytesRead, bytes_total: size, compressed: Boolean(ctx.gz) };
      break;
    }
  }
  } catch (err) {
    if (/^(?:E[A-Z]+)$/.test(String(err.code ?? '')) && !/^ERR_/.test(err.code)) throw new DigestError(`cannot read log file: ${file} (${err.code})`);
    if (!/^Z_|ERR_/.test(String(err.code ?? '')) && !/zlib|gzip|unexpected end/i.test(String(err.message))) throw err;
    fileStat.read_error = String(err.message).slice(0, 200);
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
    mtimeMs = (await stat(file)).mtimeMs;
  } catch {
    mtimeMs = null;
  }
  const anchor = await findAnchor(file, deadline);
  if (anchor !== null) return { ...base, year: new Date(anchor.ms).getUTCFullYear(), anchorMs: anchor.ms, anchorLine: anchor.line, source: 'file-dates' };
  if (mtimeMs === null) return { ...base, year: new Date().getUTCFullYear(), source: 'clock' };
  const mtimeYear = new Date(mtimeMs).getUTCFullYear();
  const last = await readTailSyslog(file);
  let tail = null;
  if (last) {
    let year = mtimeYear;
    if (Date.UTC(year, last.mon, last.day, last.h, last.mi, last.s) > mtimeMs + 86400000) year -= 1;
    tail = { mon: last.mon, day: last.day, year };
  }
  return { ...base, year: mtimeYear, mtimeMs, tail, source: 'mtime' };
}

async function loadBaseline(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    throw new DigestError(`cannot read baseline digest: ${file}`);
  }
  let d;
  try {
    d = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new DigestError(`baseline is not valid JSON: ${file}`);
  }
  if (!d || typeof d.schema !== 'string' || !d.schema.startsWith('logtop-digest/') || !Array.isArray(d.signatures)) {
    throw new DigestError(`baseline is not a logtop digest: ${file}`);
  }
  if (!d.signatures.every((s) => s && typeof s.key === 'string')) {
    throw new DigestError(`baseline has no signature keys (made by an older logtop?): ${file}`);
  }
  const sigs = new Map(d.signatures.map((s) => [s.key, s]));
  const lines = Number(d.totals?.lines) || 0;
  return { file, schema: d.schema, lines, sigs, incomplete: (d.truncation?.dropped_occurrences ?? 0) > 0 };
}

// Raw scan result: signatures still carry internal fields (match_text, *_ms) and unmasked text.
async function scanLogs(files, options = {}) {
  const opts = {
    maxSignatures: options.maxSignatures ?? DEFAULT_MAX_SIGNATURES,
    maxSampleLines: options.maxSampleLines ?? DEFAULT_MAX_SAMPLE_LINES,
    year: options.year ?? null,
    mask: options.mask !== false,
    timeBudgetMs: options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS,
    maxHosts: options.maxHosts ?? MAX_HOSTS_TRACKED,
    maxIds: options.maxIds ?? MAX_IDS_TRACKED,
  };
  const state = newState(opts);
  state.baseline = options.baseline ? await loadBaseline(options.baseline) : null;
  state.deadline = Date.now() + opts.timeBudgetMs;
  state.multiFile = files.length > 1;
  for (const file of files) {
    let st;
    try {
      st = await stat(file);
    } catch {
      throw new DigestError(`cannot read log file: ${file}`);
    }
    if (st.isDirectory()) throw new DigestError(`--log needs a file, not a directory: ${file}`);
    await scanFile(state, file, await yearFor(file, opts.year, state.deadline), st.size);
  }
  const sigs = [...state.sigs.values()];
  const { bursts, sparse, suppressed } = analyzeSignatures(sigs, state);
  return {
    opts,
    logs: state.logs,
    bursts,
    sparse,
    suppressed,
    hostOrder: [...state.hostStats.keys()],
    hosts: { known: state.hostStats.size, capped: state.hostsCapped, quiet: quietHosts(state) },
    baseline: state.baseline,
    knownIds: state.allIds.size,
    idsCapped: state.idsCapped,
    bucketCoarsened: state.buckets.coarsened,
    bucketSeconds: state.buckets.ms / 1000,
    clockOffsets: state.multiFile ? clockOffsets(state.logs) : [],
    signatures: sigs,
    totals: {
      lines: state.logs.reduce((n, l) => n + l.lines, 0),
      records: state.logs.reduce((n, l) => n + l.records, 0),
      signatures: sigs.length,
      occurrences_by_level: state.levelCounts,
      dropped_by_level: state.droppedByLevel,
    },
    truncation: {
      max_signatures: opts.maxSignatures,
      max_sample_lines: opts.maxSampleLines,
      dropped_signatures: state.dropped.size,
      dropped_signatures_is_lower_bound: state.droppedCapped,
      dropped_occurrences: state.droppedOccurrences,
      sample_lines_omitted: state.sampleLinesTruncated,
    },
  };
}

// ---------- output ----------

const COMMON_HOST_WORDS = new Set(('web app db api www mail smtp proxy cache queue worker server host node master primary replica backup main default ' +
  'localhost test dev prod staging admin gateway lb nginx redis postgres mysql mongo kafka cron batch job jobs auth login store files data').split(' '));
const HOST_TOKEN_RE = /(?<![\w.\/\\<>-])[A-Za-z0-9][\w.<>-]*(?![\w.<>\/\\-])/g;
const SYSLOG_HOST_FIELD_RE = /^(\s*(?:<\d+>)?[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+)([A-Za-z0-9][\w.-]*)(?=\s)/;
const RFC5424_HOST_FIELD_RE = /^(<\d{1,3}>1 \S+ )(\S+)/;
const KEYED_HOST_RE = /((?:"|\b)(?:host|hostname|host\.name|node|pod|instance|server)"?\s*[:=]\s*"?)([A-Za-z0-9][\w.-]*)/gi;

function isoOrNull(ms) {
  return typeof ms === 'number' ? new Date(ms).toISOString() : null;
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

// Relative to the working folder when inside it, with ~ for the home folder, else <path>/name.
function displayRepo(repo) {
  const abs = path.resolve(repo);
  const rel = path.relative(process.cwd(), abs);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel === '' ? '.' : rel.split(path.sep).join('/');
  const home = os.homedir();
  const fromHome = path.relative(home, abs);
  if (!fromHome.startsWith('..') && !path.isAbsolute(fromHome)) return `~${fromHome === '' ? '' : `/${fromHome.split(path.sep).join('/')}`}`;
  return `<path>/${path.basename(abs)}`;
}

function finalizeDigest(raw, correlation = null) {
  const counts = newMaskCounts();
  const on = raw.opts.mask;
  const m = on ? (s) => maskText(s, counts) : (s) => s;
  const pseudonyms = new Map();
  const host = (h) => {
    if (!on || h === null || h === undefined) return h;
    if (!pseudonyms.has(h)) pseudonyms.set(h, `HOST-${String(pseudonyms.size + 1).padStart(2, '0')}`);
    return pseudonyms.get(h);
  };
  const knownHosts = new Set(raw.hostOrder);
  for (const h of [...knownHosts].sort()) host(h);
  // A host name that is also an ordinary word (web, app, db) is replaced only in the host field, never in text.
  const textHosts = new Set([...knownHosts].filter((h) => !COMMON_HOST_WORDS.has(h.toLowerCase())));
  const textHostsNorm = new Set([...textHosts].map((h) => h.replace(/\d+(?:\.\d+)?/g, '<n>')));
  const swapTokens = (s, test, to) => s.replace(HOST_TOKEN_RE, (tok) => {
    const core = tok.replace(/[.-]+$/, '');
    return test(core) ? to(core) + tok.slice(core.length) : tok;
  });
  const swapField = (s) => {
    for (const re of [SYSLOG_HOST_FIELD_RE, RFC5424_HOST_FIELD_RE]) {
      const m = re.exec(s);
      if (m) return knownHosts.has(m[2]) ? m[1] + host(m[2]) + s.slice(m[0].length) : s;
    }
    return s.replace(KEYED_HOST_RE, (m, head, value) => (knownHosts.has(value) ? head + host(value) : m));
  };
  const messageHosts = (s) => (on && textHostsNorm.size ? swapTokens(s, (c) => textHostsNorm.has(c), () => '<host>') : s);
  const sampleHosts = (s) => {
    if (!on || !knownHosts.size) return s;
    const body = stripContainerPrefix(s);
    const field = swapField(body);
    return s.slice(0, s.length - body.length) + (isFrameLine(body) ? field : swapTokens(field, (c) => textHosts.has(c), host));
  };
  const code = on ? (s) => maskText(s, counts, { hosts: false }) : (s) => s;
  const line = (s) => clip(on ? maskText(sampleHosts(s), counts, { hosts: !isFrameLine(stripContainerPrefix(s)) }) : s);
  const logName = (file) => (on ? maskText(path.basename(file), counts) : file);
  // An unparsed line right after a dangling secret key (password=, Authorization: Bearer) starts with its value.
  const unparsed = ({ text, afterKey }) => {
    let s = text;
    if (on && afterKey) {
      const c = maskContinuation(s, '<masked:secret>');
      if (c !== s) counts.secret += 1;
      s = c;
    }
    if (on) s = maskText(sampleHosts(s), counts, { hosts: !isFrameLine(stripContainerPrefix(s)) });
    return s.length > MAX_UNPARSED_CHARS ? s.slice(0, MAX_UNPARSED_CHARS) : s;
  };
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
      affected_ids: s.affected_ids && s.affected_ids.ids ? { ...s.affected_ids, ids: s.affected_ids.ids.map(m) } : s.affected_ids,
      hosts: [...s.hosts.entries()]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
        .slice(0, MAX_SIG_HOSTS_LISTED)
        .map(([name, count]) => ({ host: host(name), count })),
      message: m(messageHosts(s.message)),
      count: s.count,
      first_seen: isoOrNull(s.first_seen_ms),
      last_seen: isoOrNull(s.last_seen_ms),
      no_timestamp_count: s.no_timestamp_count,
      after_non_error: s.after_non_error_count === s.count,
      sample: s.sample.map(line),
      sample_truncated_lines: s.sample_truncated_lines,
      frames: s.frames.map((f) => ({ file: code(f.file), line: f.line, function: f.function === null ? null : code(f.function) })),
      source_files: s.source_files.map(code),
      functions: s.functions.map(code),
      logs: s.logs.map(logName),
    };
    if (raw.baseline) out.vs_baseline = baselineStatus(s, raw);
    if (correlation) {
      out.candidates = (correlation.candidates[s.id] ?? []).map((c) => ({
        ...c, subject: m(c.subject), matched_files: c.matched_files.map(m),
      }));
    }
    if (s.affected_ids && s.affected_ids.implausible) idWarnings.push({ type: 'id-list-large', signature: s.id, total: s.affected_ids.total, known_ids: raw.knownIds });
    return out;
  });
  const warnings = [...idWarnings];
  const logs = raw.logs.map((l) => {
    const file = logName(l.file);
    if (l.truncated_lines) warnings.push({ type: 'line-truncated', file, count: l.truncated_lines, max_chars: MAX_RAW_LINE_CHARS });
    if (l.unknown_zone_records) warnings.push({ type: 'unknown-zone', file, count: l.unknown_zone_records, zones: l.unknown_zones.map(m) });
    const seen = l.parsed_lines + l.unparsed_lines;
    const share = seen === 0 ? null : Math.round((l.parsed_lines / seen) * 10000) / 10000;
    const shareOk = share === null || share >= PARSED_SHARE_MIN;
    if (!shareOk) warnings.push({ type: 'low-parsed-share', file, parsed_share: share, unparsed_lines: l.unparsed_lines, min: PARSED_SHARE_MIN });
    if (l.skipped) warnings.push({ type: 'file-skipped', file, reason: l.skipped });
    if (l.budget_stop) warnings.push({ type: 'time-budget', file, ...l.budget_stop, unread_bytes: l.budget_stop.compressed ? null : l.budget_stop.bytes_total - l.budget_stop.bytes_read });
    if (l.invalid_dates) warnings.push({ type: 'invalid-date', file, count: l.invalid_dates });
    if (l.year_inferred) warnings.push({ type: 'syslog-year-inferred', file, year: l.year_inferred.years[0], years: l.year_inferred.years, source: l.year_inferred.source });
    if (l.read_error) warnings.push({ type: 'read-error', file, message: l.read_error });
    return {
      file, lines: l.lines, records: l.records, no_timestamp_records: l.no_timestamp_records,
      truncated_lines: l.truncated_lines, unknown_zone_records: l.unknown_zone_records,
      parsed_lines: l.parsed_lines, unparsed_lines: l.unparsed_lines, parsed_share: share, parsed_share_ok: shareOk,
      unparsed_samples: l.unparsed_samples.map(unparsed),
    };
  });
  const digest = {
    schema: SCHEMA,
    options: {
      max_signatures: raw.opts.maxSignatures,
      max_sample_lines: raw.opts.maxSampleLines,
      mask: raw.opts.mask,
      time_budget_seconds: raw.opts.timeBudgetMs / 1000,
    },
    logs,
    totals: raw.totals,
    truncation: raw.truncation,
    warnings,
    masking: { enabled: raw.opts.mask, counts, total: Object.values(counts).reduce((a, b) => a + b, 0) },
    bursts: raw.bursts,
    hosts: { ...raw.hosts, quiet: raw.hosts.quiet.map((h) => ({ ...h, host: host(h.host) })) },
    clock_offsets: raw.clockOffsets.map((c) => ({ ...c, files: c.files.map(logName) })),
    signatures,
  };
  digest.views = buildViews(signatures, Boolean(raw.baseline));
  const t = raw.truncation;
  if (t.dropped_occurrences > 0) {
    warnings.push({ type: 'signatures-capped', max_signatures: t.max_signatures, dropped_signatures: t.dropped_signatures, dropped_signatures_is_lower_bound: t.dropped_signatures_is_lower_bound, dropped_occurrences: t.dropped_occurrences });
  }
  if (raw.sparse) warnings.push({ type: 'range-sparse', ...raw.sparse });
  if (raw.suppressed) warnings.push(raw.suppressed);
  if (raw.hosts.capped) warnings.push({ type: 'hosts-capped', max_hosts: raw.opts.maxHosts });
  if (raw.idsCapped) warnings.push({ type: 'ids-capped', max_ids: raw.opts.maxIds });
  if (raw.bucketCoarsened > 0) warnings.push({ type: 'bucket-coarsened', bucket_seconds: raw.bucketSeconds });
  if (raw.baseline) {
    const bl = raw.baseline;
    const now = new Set(raw.signatures.map((x) => x.hash));
    const reliable = raw.truncation.dropped_occurrences === 0;
    const resolved = reliable ? [...bl.sigs.values()].filter((x) => !now.has(x.key)) : [];
    const stat = (name) => signatures.filter((x) => x.vs_baseline.status === name).length;
    if (bl.incomplete) warnings.push({ type: 'baseline-incomplete', file: logName(bl.file) });
    digest.baseline = {
      file: logName(bl.file), schema: bl.schema, new: stat('new'), rising: stat('rising'), falling: stat('falling'),
      new_reliable: !bl.incomplete,
      resolved_reliable: reliable,
      resolved: resolved.slice(0, MAX_RESOLVED_LISTED).map((x) => ({ key: x.key, level: x.level, message: m(String(x.message)), count: x.count })),
      resolved_total: resolved.length,
    };
  }
  if (correlation) digest.correlation = { ...correlation.info, repo: on ? m(displayRepo(correlation.info.repo)) : correlation.info.repo };
  return digest;
}

async function buildDigest(files, options = {}) {
  const raw = await scanLogs(files, options);
  let correlation = null;
  if (options.repo) {
    correlation = correlate(
      raw.signatures.map((s) => ({
        id: s.id, source_files: s.source_files, match_text: s.match_text,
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
    case 'id-list-large': return `${w.signature} lists ${w.total} ids of ${w.known_ids} seen; it probably hit everything`;
    case 'line-truncated': return `${w.file}: ${w.count} lines cut at ${w.max_chars} characters`;
    case 'unknown-zone': return `${w.file}: ${w.count} records with an unknown time zone (${w.zones.join(', ')}), read as UTC`;
    case 'low-parsed-share': return `${w.file}: only ${pct(w.parsed_share)} of lines parsed (min ${pct(w.min)}), ${w.unparsed_lines} unparsed; the format is probably not supported`;
    case 'file-skipped': return `${w.file}: skipped (${w.reason})`;
    case 'time-budget': return w.unread_bytes === null ? `${w.file}: stopped after ${w.lines_read} lines; unread size unknown (gzip, ${w.bytes_total} compressed bytes)` : `${w.file}: stopped after ${w.lines_read} lines; ${w.unread_bytes} of ${w.bytes_total} bytes unread`;
    case 'invalid-date': return `${w.file}: ${w.count} lines have a date that does not exist (Feb 30, month 13, Feb 29 in a non-leap year) or cannot be read; kept without a timestamp`;
    case 'read-error': return `${w.file}: ${w.message}`;
    case 'syslog-year-inferred': return `${w.file}: syslog lines have no year; used ${(w.years ?? [w.year]).join(', ')} from ${w.source}`;
    case 'insufficient-baseline': return `${w.candidate_windows} burst candidate(s) not reported: ${w.baseline_seconds} s of observed quiet time, ${w.min_baseline_seconds} s needed (observed ${w.observed_seconds} s of a ${w.range_seconds} s range)`;
    case 'periodic-activity': return `${w.windows} equally spaced error windows (about every ${w.period_seconds} s) look like a schedule, not bursts`;
    case 'range-sparse': return `time range is ${w.range_seconds} s but lines cover only ${w.covered_seconds} s`;
    case 'signatures-capped': return `cap ${w.max_signatures}; ${w.dropped_signatures}${w.dropped_signatures_is_lower_bound ? '+' : ''} signatures dropped (${w.dropped_occurrences} occurrences)`;
    case 'hosts-capped': return `host tracking stopped at ${w.max_hosts}`;
    case 'ids-capped': return `id tracking stopped at ${w.max_ids}`;
    case 'bucket-coarsened': return `time buckets widened to ${w.bucket_seconds} s`;
    case 'baseline-incomplete': return `baseline ${w.file} hit the signature cap; new may be wrong`;
    default: return Object.entries(w).filter(([k]) => k !== 'type').map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' ');
  }
}

function renderMarkdown(d) {
  const out = [];
  out.push('# Log digest', '');
  out.push(`- Logs: ${d.logs.map((l) => `${path.basename(l.file)} (${l.lines} lines)`).join(', ')}`);
  out.push(`- Signatures: ${d.totals.signatures} from ${d.totals.records} error/warning records`);
  const t = d.truncation;
  out.push(`- Truncated: ${t.dropped_signatures}${t.dropped_signatures_is_lower_bound ? '+' : ''} signatures dropped (${t.dropped_occurrences} occurrences, cap ${t.max_signatures}); ${t.sample_lines_omitted} sample lines omitted`);
  for (const w of d.warnings) out.push(`- Warning: ${w.type}: ${describeWarning(w)}`);
  out.push(`- Masking: ${d.masking.enabled ? `on, ${d.masking.total} items masked` : 'OFF'}`);
  if (d.correlation) {
    const c = d.correlation;
    out.push(`- Git window: ${c.since ?? 'open'} to ${c.until ?? 'open'}, ${c.commits_considered} commits${c.note ? ` (${c.note})` : ''}`);
  }
  out.push('');
  if (d.baseline) {
    const b = d.baseline;
    out.push(`- Baseline ${b.file}: ${b.new} new, ${b.rising} rising, ${b.falling} falling, ${b.resolved_reliable ? `${b.resolved_total} gone` : 'gone list not reliable (signatures were capped)'}`);
    for (const r of b.resolved) out.push(`  - gone: [${r.level}] ${r.message} (was ${r.count})`);
    out.push('');
  }
  if (d.hosts.quiet.length) out.push(`- Quiet hosts (stopped logging early): ${d.hosts.quiet.map((h) => `${h.host} (last ${h.last_seen})`).join(', ')}`, '');
  for (const c of d.clock_offsets) out.push(`- Clock offset ${c.files.join(' vs ')}: ${c.offset_seconds} s over ${c.shared_ids} shared ids (${c.likely})`);
  if (d.clock_offsets.length) out.push('');
  if (d.bursts.length) {
    out.push('## Bursts', '');
    for (const b of d.bursts) {
      const fmt = (list) => list.map((x) => `${x.id} ${x.before}->${x.during}`).join(', ') || 'none';
      out.push(`- ${b.id} ${b.start} to ${b.end}: ${b.records} records; top ${b.top_signatures.map((x) => `${x.id} (${x.count})`).join(', ')}; rose ${fmt(b.rose)}; fell silent ${fmt(b.fell_silent)}`);
    }
    out.push('');
  }
  const viewLine = (id) => {
    const s = d.signatures.find((x) => x.id === id);
    return `- ${s.id} [${s.level}] ${s.message} (${s.hosts_hit} hosts, ${s.count} records)`;
  };
  if (d.views && d.views.widest_impact.length) out.push('## Widest impact', '', ...d.views.widest_impact.slice(0, 5).map(viewLine), '');
  if (d.views && d.views.new_since_baseline && d.views.new_since_baseline.length) out.push('## New since baseline', '', ...d.views.new_since_baseline.slice(0, 5).map(viewLine), '');
  for (const s of d.signatures) {
    out.push(`## ${s.id} [${s.level}] ${s.message}`, '');
    out.push(`- Rank ${s.rank}: ${s.rank_reason}${s.vs_baseline ? `; vs baseline: ${s.vs_baseline.status} (was ${s.vs_baseline.previous_count})` : ''}`);
    out.push(`- Count: ${s.count}; first seen ${s.first_seen ?? 'unknown'}; last seen ${s.last_seen ?? 'unknown'}${s.no_timestamp_count ? `; ${s.no_timestamp_count} without timestamp` : ''}`);
    if (s.source_files.length) out.push(`- Source files: ${s.source_files.join(', ')}`);
    if (s.functions.length) out.push(`- Functions: ${s.functions.join(', ')}`);
    out.push(`- Logs: ${s.logs.map((l) => path.basename(l)).join(', ')}`, '', '```text', ...s.sample, '```', '');
    if (s.candidates) {
      if (s.candidates.length === 0) out.push('Candidate commits: none found in the window.', '');
      else {
        out.push('Candidate commits:', '');
        for (const c of s.candidates) {
          out.push(`- ${c.sha.slice(0, 10)} ${c.author_time} ${c.subject} [${c.reason}]${c.matched_files.length ? ` ${c.matched_files.join(', ')}` : ''}`);
        }
        out.push('');
      }
    }
  }
  return `${out.join('\n')}\n`;
}

async function writeOut(file, text) {
  await mkdir(path.dirname(path.resolve(file)), { recursive: true });
  await writeFile(file, text, 'utf8');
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
      maxSignatures: args.maxSignatures, maxSampleLines: args.maxSampleLines, year: args.year,
      mask: args.mask, repo: args.repo, since: args.since, timeBudgetMs: args.timeBudgetMs, baseline: args.baseline,
    });
    await writeOut(args.out, `${JSON.stringify(digest, null, 2)}\n`);
    if (args.md) await writeOut(args.md, renderMarkdown(digest));
    process.stdout.write(`digest.mjs: ${digest.totals.signatures} signatures from ${digest.totals.records} records; wrote ${args.out}\n`);
  } catch (err) {
    process.stderr.write(`digest.mjs: ${err.message}\n`);
    process.exit(err instanceof DigestError || err instanceof CorrelateError ? 1 : 3);
  }
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`digest.mjs: unexpected failure: ${err.stack || err}\n`);
    process.exit(1);
  });
}

export {
  parseArgs, parseTimestamp, detectLevel, parseFrame, normalizeMessage, maskText, newMaskCounts,
  scanLogs, finalizeDigest, buildDigest, evictionVictim, renderMarkdown, DigestError, SCHEMA,
};
