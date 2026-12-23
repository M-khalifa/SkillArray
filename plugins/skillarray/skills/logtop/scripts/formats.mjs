// Structured log line formats: JSON lines, key=value, Apache/Nginx access, RFC 5424 syslog.
// Returns { ts, level, message, host, stack, kind } or null. `level` is an error-class level or null.

const LEVEL_NAMES = {
  fatal: 'FATAL', panic: 'FATAL', emerg: 'FATAL', emergency: 'FATAL', alert: 'FATAL',
  crit: 'CRITICAL', critical: 'CRITICAL',
  err: 'ERROR', error: 'ERROR', erro: 'ERROR', eror: 'ERROR', severe: 'ERROR',
  warn: 'WARN', warning: 'WARN',
};
const KNOWN_LEVEL_WORDS = new Set([...Object.keys(LEVEL_NAMES), 'info', 'debug', 'trace', 'notice', 'verbose']);
const TS_KEYS = ['@timestamp', 'timestamp', 'time', 'ts', 'datetime', 'date', 't.$date', 't', '@t'];
const MSG_KEYS = ['message', 'msg', '@m', '@mt', 'error', 'err', 'log', 'text', 'event'];
const LEVEL_KEYS = ['level', 'lvl', 'severity', 'levelname', 'loglevel', '@l', 'log.level'];
const HOST_KEYS = ['host', 'hostname', 'host.name', 'node', 'pod', 'instance', 'server'];
const STACK_KEYS = ['stack', 'stack_trace', 'stacktrace', 'exception', 'exc_info', 'trace', 'error.stack'];
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const MAX_JSON_CHARS = 32768;

const LOGFMT_PAIR_RE = /([\w.@-]+)=("(?:[^"\\]|\\.)*"|\S*)/g;
const ACCESS_RE = /^(\S+) \S+ \S+ \[(\d{2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2}) ([+-]\d{4})\] "([^"]*)" (\d{3}) /;
const RFC5424_RE = /^<(\d{1,3})>1 (\S+) (\S+) (\S+) (\S+) (\S+) (-|(?:\[(?:[^\]\\]|\\.)*\])+) ?(.*)$/;

function levelFromValue(v) {
  if (typeof v === 'number') return v >= 60 ? 'FATAL' : v >= 50 ? 'ERROR' : v >= 40 ? 'WARN' : null;
  if (typeof v !== 'string') return null;
  if (/^\d+$/.test(v)) return levelFromValue(Number(v));
  return LEVEL_NAMES[v.trim().toLowerCase()] ?? null;
}

// Epoch times outside 1970-01-01 .. 9999-12-31 (the years an ISO line can carry) are not times.
const MAX_TS_MS = Date.UTC(10000, 0, 1);

function validMs(ms) {
  return typeof ms === 'number' && ms >= 0 && ms < MAX_TS_MS;
}

// ISO text of a time the Date range can hold, else null.
function isoOf(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
}

// A UTC offset (`+05:30`, `-0800`, `+09`) is a zone only up to ±14:00 with minutes 0-59.
function zoneOk(z) {
  if (!z || z === 'Z') return true;
  const digits = z.slice(1).replace(':', '');
  const h = Number(digits.slice(0, 2));
  const mi = Number(digits.slice(2, 4) || '0');
  return mi <= 59 && h * 60 + mi <= 14 * 60;
}

// Epoch ms, null (no time) or NaN (a number out of range: an invalid date).
function tsFromValue(v, parseIso) {
  if (typeof v === 'number' || (typeof v === 'string' && /^\d{9,16}(?:\.\d+)?$/.test(v))) {
    const n = Number(v);
    const ms = Math.round(n >= 1e14 ? n / 1000 : n >= 1e11 ? n : n * 1000);
    return validMs(ms) ? ms : NaN;
  }
  if (typeof v !== 'string') return null;
  const t = parseIso(v.trim());
  return t ? t.ms : null;
}

function firstOf(map, keys) {
  for (const k of keys) if (map.has(k)) return map.get(k);
  return undefined;
}

function asText(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'object') return typeof v.message === 'string' ? v.message : null;
  return String(v);
}

function stackLines(v) {
  const text = typeof v === 'string' ? v : v && typeof v === 'object' && typeof v.stack === 'string' ? v.stack : null;
  return text ? text.split(/\r?\n/).filter((l) => l.trim() !== '') : null;
}

// MongoDB 4.4+ JSON logs: severity in "s" (F, E, W, I, D1-D5), only when "c" and "msg" are there too.
const MONGO_LEVELS = { F: 'fatal', E: 'error', W: 'warn', I: 'info' };

function fromMap(map, line, deps, kind) {
  let rawLevel = firstOf(map, LEVEL_KEYS);
  if (rawLevel === undefined && kind === 'json' && typeof map.get('s') === 'string' && map.has('c') && map.has('msg')) {
    rawLevel = MONGO_LEVELS[map.get('s')] ?? 'debug';
  }
  if (kind === 'logfmt' && !(typeof rawLevel === 'string' && KNOWN_LEVEL_WORDS.has(rawLevel.trim().toLowerCase()) && map.has('msg'))) return null;
  let level = levelFromValue(rawLevel);
  // A CLI result object has no level key: is_error / an HTTP-style api_error_status of 400 or more marks the error.
  const status = map.get('api_error_status');
  const flagged = kind === 'json' && level === null && (map.get('is_error') === true || (typeof status === 'number' && status >= 400));
  if (flagged) level = 'ERROR';
  const rawTs = firstOf(map, TS_KEYS);
  let ts = rawTs === undefined ? null : tsFromValue(rawTs, deps.parseIso);
  const badTime = Number.isNaN(ts);
  if (badTime) ts = null;
  if (ts === null && !badTime && kind === 'logfmt') {
    const lead = deps.parseIso(line.slice(0, 64));
    if (lead) ts = lead.ms;
  }
  const rawMsg = firstOf(map, MSG_KEYS);
  let msg = asText(rawMsg);
  if (flagged) {
    const code = map.get('api_error');
    msg = [typeof code === 'string' ? code : null, msg ?? asText(map.get('result'))].filter(Boolean).join(' ') || null;
  }
  if (msg === null && rawLevel === undefined && !flagged) return null;
  if (rawLevel === undefined && ts === null && !flagged) return null;
  const hostRaw = firstOf(map, HOST_KEYS);
  const stackRaw = firstOf(map, STACK_KEYS) ?? (rawMsg && typeof rawMsg === 'object' ? rawMsg : undefined);
  return {
    ts, badTime, level, message: (msg ?? '').replace(/\s+/g, ' ').trim(), kind,
    host: typeof hostRaw === 'string' && hostRaw ? hostRaw : null,
    stack: stackRaw === undefined ? null : stackLines(stackRaw),
  };
}

const CUT_LEVEL_RE = /"(?:level|lvl|severity|levelname|loglevel|@l)"\s*:\s*(?:"([A-Za-z]+)"|(\d+))/i;
const CUT_TS_RE = /"(?:@timestamp|timestamp|time|ts|datetime|date|t|@t)"\s*:\s*(?:"([^"]{1,64})"|(\d{9,16}(?:\.\d+)?))/i;
const CUT_MSG_RE = /"(?:message|msg|@m|@mt|error|err|log|text|event)"\s*:\s*"((?:[^"\\]|\\.){0,500})/i;

// A JSON line cut at MAX_JSON_CHARS (or otherwise broken) still gives its level, time and message when they come first.
function parseCutJson(line, deps) {
  const head = line.slice(0, 4096);
  const lv = CUT_LEVEL_RE.exec(head);
  if (!lv) return null;
  const level = levelFromValue(lv[1] ?? lv[2]);
  const t = CUT_TS_RE.exec(head);
  let ts = t ? tsFromValue(t[1] ?? t[2], deps.parseIso) : null;
  const badTime = Number.isNaN(ts);
  if (badTime) ts = null;
  const msg = CUT_MSG_RE.exec(head);
  if (!msg && ts === null) return null;
  let message = msg ? msg[1] : '';
  try {
    message = JSON.parse(`"${message.replace(/\\$/, '')}"`);
  } catch {
    // keep the raw escaped text
  }
  return { ts, badTime, level, message: message.replace(/\s+/g, ' ').trim(), host: null, stack: null, kind: 'json-cut' };
}

function parseJson(line, deps) {
  if (line.length > MAX_JSON_CHARS) return null;
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return parseCutJson(line, deps);
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const map = new Map();
  for (const [k, v] of Object.entries(obj)) {
    map.set(k.toLowerCase(), v);
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [k2, v2] of Object.entries(v)) if (!map.has(`${k.toLowerCase()}.${k2.toLowerCase()}`)) map.set(`${k.toLowerCase()}.${k2.toLowerCase()}`, v2);
    }
  }
  return fromMap(map, line, deps, 'json');
}

function parseLogfmt(line, deps) {
  if (!/\b(?:level|lvl|severity)=/i.test(line)) return null;
  const map = new Map();
  for (const m of line.matchAll(LOGFMT_PAIR_RE)) {
    let v = m[2];
    if (v.startsWith('"')) {
      try {
        v = JSON.parse(v);
      } catch {
        v = v.slice(1, -1);
      }
    }
    if (!map.has(m[1].toLowerCase())) map.set(m[1].toLowerCase(), v);
  }
  if (map.size < 2) return null;
  return fromMap(map, line, deps, 'logfmt');
}

function parseAccess(line) {
  const m = ACCESS_RE.exec(line);
  if (!m) return null;
  const mon = MONTHS[m[3].toLowerCase()];
  if (mon === undefined) return null;
  const zone = m[8];
  const unknownZone = zoneOk(zone) ? null : zone;
  const off = unknownZone ? 0 : (zone[0] === '-' ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3, 5))) * 60000;
  const ts = Date.UTC(Number(m[4]), mon, Number(m[2]), Number(m[5]), Number(m[6]), Number(m[7])) - off;
  const status = Number(m[10]);
  const req = /^(\S+) (\S+)/.exec(m[9]);
  const message = req ? `HTTP ${status} ${req[1]} ${req[2].split('?')[0]}` : `HTTP ${status}`;
  return { ts, unknownZone, level: status >= 500 ? 'ERROR' : null, message, host: null, stack: null, kind: 'access' };
}

const PRI_LEVELS = ['FATAL', 'FATAL', 'CRITICAL', 'ERROR', 'WARN'];

function parse5424(line, deps) {
  const m = RFC5424_RE.exec(line);
  if (!m) return null;
  const sev = Number(m[1]) & 7;
  const t = m[2] === '-' ? null : deps.parseIso(m[2]);
  const msg = m[8].replace(/^\uFEFF/, '');
  const word = deps.detectLevel(msg);
  // The level word is not part of the message, so `ERROR disk full` and a PRI-level `disk full` share a signature.
  const text = word ? `${msg.slice(0, word.index)} ${msg.slice(word.index + word.length)}`.replace(/^[\s\-:|,]+/, '') : msg;
  return {
    ts: t ? t.ms : null,
    unknownZone: t ? t.unknownZone : null,
    level: word ? word.level : PRI_LEVELS[sev] ?? null,
    message: text.trim(),
    host: m[3] === '-' ? null : m[3],
    stack: null,
    kind: 'syslog5424',
  };
}

// A time at or past 10000-01-01 (an offset moved 9999-12-31 there) cannot be written as ISO: an invalid date.
function parseStructured(line, deps) {
  const r = parseAnyStructured(line, deps);
  if (r && typeof r.ts === 'number' && !(r.ts < MAX_TS_MS)) return { ...r, ts: null, badTime: true, unknownZone: null };
  return r;
}

function parseAnyStructured(line, deps) {
  const c = line.charCodeAt(0);
  if (c === 123) return parseJson(line, deps);
  if (c === 60) return parse5424(line, deps);
  if (c >= 48 && c <= 57 && line.includes('] "')) {
    const a = parseAccess(line);
    if (a) return a;
  }
  if (line.includes('=')) return parseLogfmt(line, deps);
  return null;
}

export { parseStructured, MAX_JSON_CHARS, PRI_LEVELS, validMs, isoOf, zoneOk };
