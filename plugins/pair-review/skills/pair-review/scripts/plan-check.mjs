// Preflight plan structure and timing check (no model). Reports structure and arithmetic only, never a headline.
// Reads a plan in Markdown: sections as headings, steps as a table under "Steps", timing as tables under "Timing".
// A plan with no table under "Steps" is free text: nothing is checked and no indicator questions are emitted.
import { readFileSync, writeFileSync, existsSync, realpathSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLAN_CHECK_VERSION = 2;
// writeFileSync follows a link planted at the output name, so refuse one; a missing file is fine.
const refuseLink = (file) => { if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${file} is a link; refusing to write through it`); };
export const KINDS = ['implementation', 'change', 'recovery'];
export const STRATEGIES = ['Reverse', 'Restore', 'Reconcile', 'Fail forward', 'Irreversible'];

const BASE_SECTIONS = ['Scope', 'Owners', 'Requirements', 'Assumptions', 'Open risks', 'Steps'];
const IMPL_SECTIONS = ['Revisions', 'Prerequisites'];
const PROD_SECTIONS = ['Blast radius', 'Timing', 'Abort triggers', 'Post-checks', 'Observation period', 'Communication', 'Schedule check', 'Approval authority'];
const RECOVERY_SECTIONS = ['Declaration criteria', 'Notification and roles', 'Recovery order', 'Recovery resources', 'Cross-system order', 'Failback', 'Last DR test'];
export const requiredSections = (kind) => [...BASE_SECTIONS, ...(kind === 'implementation' ? IMPL_SECTIONS : []), ...(kind === 'change' || kind === 'recovery' ? PROD_SECTIONS : []), ...(kind === 'recovery' ? RECOVERY_SECTIONS : [])];

const PLACEHOLDER_RE = /^(?:<[^>]*>|tbd|todo|\.\.\.|\?+)$/i;
// Empty, a bare placeholder, or only template markers around placeholders ("NEW:<path>", "<a>, <b>").
const isPlaceholder = (v) => {
  const t = String(v ?? '').trim();
  if (t === '' || PLACEHOLDER_RE.test(t)) return true;
  return /<[^>]*>/.test(t) && /^(?:new\s*:?|[\s,;:/-])*$/i.test(t.replace(/<[^>]*>/g, ''));
};
const norm = (s) => s.toLowerCase().replace(/[*_`]/g, '').replace(/^[\d.)\s]+/, '').replace(/[^a-z0-9/ ()-]+/g, ' ').replace(/\s+/g, ' ').trim();
const mod = (a, b) => ((a % b) + b) % b;
const EPS = 1e-6;
const le = (a, b) => a <= b + EPS;
const clean = (x) => Math.round(x * 1e6) / 1e6;

// ---- Markdown reading ----
export function readLines(text) {
  let fence = null;
  return String(text).replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), '').split(/\r?\n/).map((raw, i) => {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(raw);
    let inFence = fence !== null;
    if (f) {
      if (fence === null) { fence = f[1][0]; inFence = true; } else if (f[1][0] === fence) { fence = null; inFence = true; }
    }
    return { n: i + 1, text: raw, inFence };
  });
}

const splitRow = (line) => {
  const t = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let cur = '';
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '\\' && t[i + 1] === '|') { cur += '|'; i++; } else if (t[i] === '|') { cells.push(cur.trim()); cur = ''; } else cur += t[i];
  }
  cells.push(cur.trim());
  return cells;
};

export function readTables(lines) {
  const tables = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.inFence || !/^\s*\|/.test(l.text)) continue;
    const sep = lines[i + 1];
    if (!sep || sep.inFence || !/^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(sep.text) || !sep.text.includes('-')) continue;
    const header = splitRow(l.text);
    const rows = [];
    let j = i + 2;
    while (j < lines.length && !lines[j].inFence && /^\s*\|/.test(lines[j].text)) { rows.push({ line: lines[j].n, cells: splitRow(lines[j].text) }); j++; }
    tables.push({ line: l.n, sepLine: sep.n, header, rows });
    i = j - 1;
  }
  return tables;
}

export function readSections(lines) {
  const heads = [];
  for (const l of lines) {
    if (l.inFence) continue;
    const m = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t#]*$/.exec(l.text);
    if (m) heads.push({ level: m[1].length, name: m[2], key: norm(m[2]), line: l.n });
  }
  return heads.map((h, idx) => {
    let end = lines.length;
    for (let k = idx + 1; k < heads.length; k++) if (heads[k].level <= h.level) { end = heads[k].line - 1; break; }
    return { ...h, end, body: lines.filter((l) => l.n > h.line && l.n <= end) };
  });
}

// A section is filled when some prose line or table data row (not the header) holds more than placeholders.
const bodyFilled = (section, tables) => {
  const skip = new Set(tables.flatMap((t) => [t.line, t.sepLine]));
  const text = section.body.filter((l) => !skip.has(l.n)).map((l) => l.text).join('\n').replace(/<!--[\s\S]*?-->/g, '');
  return text.split('\n').some((ln) => {
    const t = ln.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').replace(/^\s*#{1,6}\s+.*$/, '').trim();
    if (!t) return false;
    if (/^\|/.test(t)) return splitRow(t).some((c) => !isPlaceholder(c) && !/^[:-]+$/.test(c));
    const stripped = t.replace(/<[^>]*>/g, '').replace(/^[\w /()-]{1,40}:\s*$/, '').trim();
    return stripped !== '' && !PLACEHOLDER_RE.test(stripped);
  });
};

// ---- values ----
export function parseMinutes(v) {
  const t = String(v ?? '').trim().toLowerCase();
  if (!t) return null;
  let m = /^(\d+(?:\.\d+)?)\s*(?:m|min|mins|minutes?)?$/.exec(t);
  if (m) return Number(m[1]);
  m = /^(?:(\d+(?:\.\d+)?)\s*h(?:ours?|rs?)?)\s*(?:(\d+(?:\.\d+)?)\s*(?:m|min|mins|minutes?)?)?$/.exec(t);
  if (m) return Number(m[1]) * 60 + Number(m[2] ?? 0);
  return null;
}

export function parseTime(v) {
  const t = String(v ?? '').trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/.exec(t);
  if (m) {
    const [y, mo, d, h, mi] = m.slice(1).map(Number);
    if (h > 23 || mi > 59) return null;
    const ms = Date.UTC(y, mo - 1, d, h, mi);
    const back = new Date(ms);
    if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
    return { abs: ms / 60000 };
  }
  m = /^(\d{1,2}):(\d{2})(?:\s*\(?\+(\d+)d?\)?)?$/.exec(t);
  if (m) {
    const h = Number(m[1]);
    const mi = Number(m[2]);
    if (h > 23 || mi > 59) return null;
    return { tod: h * 60 + mi, days: Number(m[3] ?? 0) };
  }
  return null;
}

const TIME_TOKEN_RE = /(\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}|\d{1,2}:\d{2}(?:\s*\(\+\d+d?\))?)/;
const pad2 = (n) => String(n).padStart(2, '0');
// Seconds are kept: 22:00 + 119.6 min is 23:59:36, never 23:60.
function clockOf(abs) {
  const secs = Math.round(abs * 60);
  const s = mod(secs, 60);
  const m = mod(Math.floor(secs / 60), 60);
  const h = mod(Math.floor(secs / 3600), 24);
  return `${pad2(h)}:${pad2(m)}${s ? `:${pad2(s)}` : ''}`;
}
export const fmtTime = clockOf;
const fmtDated = (abs) => `${new Date(Math.round(abs * 60) * 1000).toISOString().slice(0, 10)} ${clockOf(abs)}`;

// ---- column maps ----
const STEP_COLS = {
  id: /^(?:step )?id$/, action: /^(?:step|action|what|description)$/, reason: /^(?:reason|why)/, check: /^(?:measurable )?check/,
  expected: /^expected/, recovery: /^recovery/, depends: /^depend/, paths: /^(?:paths?|files?)$/, target: /^target/, service: /^service$/,
};
const TIMING_STEP_COLS = { id: /^(?:step|step id|id)$/, d: /^d(?:\b|\()/, r: /^r(?:\b|\()/, observable: /^(?:abort )?trigger|^observable/ };
const SERVICE_COLS = { service: /^service/, rto: /^rto/, rpo: /^rpo/ };
const PARAMS = {
  windowStart: /^window start/, windowEnd: /^window end/, outageStart: /^(?:earliest )?outage start/, allowedOutage: /^(?:allowed outage|permitted downtime)/,
  otherDeadlines: /^other (?:hard )?deadlines?/, plannedStart: /^planned start/, E: /^e\b/, V: /^v\b/, Vf: /^vf\b/, C: /^c\b/,
  goNoGo: /^go\/?-?no-?go/, declaration: /^declaration time/,
};
const PARAM_LABELS = { windowStart: 'Window start', windowEnd: 'Window end', outageStart: 'Earliest outage start', allowedOutage: 'Allowed outage (min)', otherDeadlines: 'Other deadlines', plannedStart: 'Planned start', E: 'E (min)', V: 'V (min)', Vf: 'Vf (min)', C: 'C (min)', goNoGo: 'Go/no-go time', declaration: 'Declaration time' };
const NONE_RE = /^(?:none|n\/a|-)$/i;

function mapColumns(header, defs) {
  const map = {};
  header.forEach((h, i) => {
    const k = norm(h);
    for (const [name, re] of Object.entries(defs)) if (map[name] === undefined && re.test(k)) { map[name] = i; break; }
  });
  return map;
}
const cell = (row, map, name) => (map[name] === undefined ? '' : (row.cells[map[name]] ?? '').trim());

const normStrategy = (s) => {
  const k = s.toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  return STRATEGIES.find((x) => x.toLowerCase() === k) ?? null;
};

// ---- indicators (section 3): questions only; the readiness policy decides what they imply ----
const INDICATORS = [
  { id: 'delete-or-overwrite', re: /\b(delet\w*|drop\w*|destroy\w*|wipe\w*|purg\w*|truncat\w*|overwrit\w*|format\w*|remov\w* (?:data|volume|lun|snapshot|replica))\b/i, q: (s) => `Step ${s}: does it delete or overwrite data? What data, and how is it recovered?` },
  { id: 'move', re: /\b(move\w*|migrat\w*|relocat\w*|evacuat\w*)\b/i, q: (s) => `Step ${s}: does it move data or workloads? What is the source of truth while it runs?` },
  { id: 'cutover', re: /\b(cut ?over|cut-over|switch ?over|fail ?over|fail ?back)\b/i, q: (s) => `Step ${s}: is this a cutover? What is the point of no return and the check before it?` },
  { id: 'repoint-writes', re: /\b(re-?point\w*|redirect\w*|re-?route\w*|change\w* (?:the )?(?:dns|endpoint|path|target))\b/i, q: (s) => `Step ${s}: does it re-point writes? Where do writes go after it, and how are they reconciled on rollback?` },
  { id: 'retention', re: /\b(retention|snapshot polic\w*|expir\w*)\b/i, q: (s) => `Step ${s}: does it change retention? Which data can expire or be removed earlier, and how is it recovered?` },
  { id: 'replication', re: /\b(replicat\w*|sync\w*)\b/i, q: (s) => `Step ${s}: does it change replication? What is the sync status and lag bound before and after?` },
  { id: 'deploy-production', re: /\b(deploy\w*|releas\w*|roll ?out|promot\w*|push\w* to)\b/i, q: (s) => `Step ${s}: does it deploy to production? Which blast radius and window apply?`, also: /\bprod(?:uction)?\b/i },
];
const DATA_RE = /\b(data|database|db|volume|lun|datastore|file ?system|bucket|pool|array|share|backup|snapshot|replica)\b/i;
const MULTI_SYSTEM_RE = /\b(more than one system|multiple systems|several systems|across systems|cross-system|two systems)\b/i;

function indicatorsFor(steps) {
  const out = [];
  for (const s of steps) {
    const text = `${s.action} ${s.reason}`;
    for (const ind of INDICATORS) {
      if (ind.re.test(text) && (!ind.also || ind.also.test(`${text} ${s.target}`))) out.push({ id: ind.id, step: s.id, question: ind.q(s.id), line: s.line });
    }
    if (DATA_RE.test(`${text} ${s.target}`)) out.push({ id: 'holds-data', step: s.id, question: `Step ${s.id}: does it touch a target that holds data that matters${s.target ? ` ("${s.target}")` : ''}? Which data, and is it protected before the step?`, line: s.line });
    if (MULTI_SYSTEM_RE.test(text)) out.push({ id: 'multi-system', step: s.id, question: `Step ${s.id}: it names more than one system: what is the order across systems, and is there a consistency point between them?`, line: s.line });
  }
  const targets = [...new Set(steps.map((s) => s.target.toLowerCase()).filter((t) => t && !isPlaceholder(t)))];
  if (targets.length > 1) out.push({ id: 'multi-system', step: null, question: `The plan touches ${targets.length} targets (${targets.join(', ')}): what is the order across systems, and is there a consistency point between them?`, line: null });
  return out;
}

// ---- main check ----
const err = (problems, code, message, extra = {}) => problems.push({ severity: 'error', code, message, ...extra });
const note = (problems, code, message, extra = {}) => problems.push({ severity: 'note', code, message, ...extra });

function checkRowShape(table, problems, what) {
  for (const r of table.rows) if (r.cells.length !== table.header.length) err(problems, 'table-row-malformed', `${what}: row has ${r.cells.length} cells, the header has ${table.header.length}`, { line: r.line });
}

function readSteps(table, kind, problems) {
  const map = mapColumns(table.header, STEP_COLS);
  for (const need of ['id', 'action', 'reason', 'check', 'expected', 'recovery']) if (map[need] === undefined) err(problems, 'steps-column-missing', `Steps table has no "${need === 'action' ? 'step' : need}" column`, { line: table.line });
  if (kind === 'recovery' && map.service === undefined) err(problems, 'steps-column-missing', 'Steps table of a recovery plan needs a "Service" column', { line: table.line });
  checkRowShape(table, problems, 'Steps table');
  const steps = [];
  const seen = new Set();
  for (const row of table.rows) {
    const s = {
      line: row.line, id: cell(row, map, 'id'), action: cell(row, map, 'action'), reason: cell(row, map, 'reason'), check: cell(row, map, 'check'),
      expected: cell(row, map, 'expected'), recoveryRaw: cell(row, map, 'recovery'), depends: cell(row, map, 'depends'), pathsRaw: cell(row, map, 'paths'),
      target: cell(row, map, 'target'), service: cell(row, map, 'service'),
    };
    if (isPlaceholder(s.id)) { err(problems, 'step-id-missing', 'a step has no id', { line: row.line }); continue; }
    if (seen.has(s.id.toLowerCase())) err(problems, 'step-id-duplicate', `step id "${s.id}" appears twice (ids are not case-sensitive)`, { step: s.id, line: row.line });
    seen.add(s.id.toLowerCase());
    for (const [field, label] of [['action', 'step text'], ['reason', 'reason'], ['check', 'check'], ['expected', 'expected result']]) {
      if (map[field] !== undefined && isPlaceholder(s[field])) err(problems, 'step-field-missing', `step ${s.id}: ${label} is missing`, { step: s.id, line: row.line });
    }
    if (map.recovery !== undefined) {
      s.recovery = normStrategy(s.recoveryRaw);
      if (isPlaceholder(s.recoveryRaw)) err(problems, 'step-field-missing', `step ${s.id}: recovery strategy is missing`, { step: s.id, line: row.line });
      else if (!s.recovery) err(problems, 'strategy-unknown', `step ${s.id}: recovery strategy "${s.recoveryRaw}" is not one of ${STRATEGIES.join(', ')}`, { step: s.id, line: row.line });
    }
    steps.push(s);
  }
  return { steps, map };
}

// True when abs, after following links, is the root or inside it (compared by path components).
function contained(root, abs) {
  let realRoot;
  try { realRoot = realpathSync(root); } catch { return false; }
  let probe = abs;
  const rest = [];
  while (!existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) return false;
    rest.unshift(path.basename(probe));
    probe = parent;
  }
  let real;
  try { real = path.join(realpathSync(probe), ...rest); } catch { return false; }
  const rel = path.relative(realRoot, real);
  return rel === '' || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..');
}

function checkPaths(steps, map, kind, repo, problems) {
  const result = [];
  if (kind === 'implementation' && map.paths === undefined) err(problems, 'steps-column-missing', 'Steps table of an implementation plan needs a "Paths" column (paths, or NEW:path, or none)', {});
  if (map.paths === undefined) return result;
  for (const s of steps) {
    const raw = s.pathsRaw;
    if (isPlaceholder(raw)) { if (kind === 'implementation') err(problems, 'paths-missing', `step ${s.id}: paths not stated (list paths, NEW:path, or "none")`, { step: s.id, line: s.line }); continue; }
    if (NONE_RE.test(raw.trim())) continue;
    for (const part of raw.split(/[,;]/).map((x) => x.trim().replace(/^`|`$/g, '')).filter(Boolean)) {
      const m = /^NEW\s*:\s*(.+)$/i.exec(part) ?? /^(.+?)\s*\(NEW\)$/i.exec(part);
      const p = (m ? m[1] : part).trim().replace(/^`|`$/g, '');
      if (isPlaceholder(p)) { err(problems, 'paths-missing', `step ${s.id}: path "${part}" is a template placeholder`, { step: s.id, line: s.line }); continue; }
      const entry = { step: s.id, path: p, status: m ? 'new' : 'unchecked' };
      if (repo) {
        const abs = path.resolve(repo, p);
        const rel = path.relative(repo, abs);
        const lexicalOut = path.isAbsolute(rel) || rel.split(path.sep)[0] === '..';
        if (lexicalOut || !contained(repo, abs)) { entry.status = 'outside-repo'; err(problems, 'path-outside-repo', `step ${s.id}: path "${p}" is outside the repo root`, { step: s.id, line: s.line }); }
        else if (m) { if (existsSync(abs)) { entry.status = 'new-but-exists'; note(problems, 'path-new-exists', `step ${s.id}: "${p}" is marked NEW but exists`, { step: s.id, line: s.line }); } }
        else if (existsSync(abs)) entry.status = 'exists';
        else { entry.status = 'missing'; err(problems, 'path-missing', `step ${s.id}: path "${p}" does not exist and is not marked NEW`, { step: s.id, line: s.line }); }
      }
      result.push(entry);
    }
  }
  return result;
}

function checkDependencies(steps, map, problems) {
  const ids = new Set(steps.map((s) => s.id));
  const order = new Map(steps.map((s, i) => [s.id, i]));
  const edges = new Map();
  for (const s of steps) {
    const deps = /^(?:none|-|n\/a|)$/i.test(s.depends.trim()) || isPlaceholder(s.depends) ? [] : s.depends.split(/[,;]/).map((x) => x.trim()).filter(Boolean);
    edges.set(s.id, deps);
    for (const d of deps) {
      if (!ids.has(d)) err(problems, 'dependency-unknown', `step ${s.id} depends on unknown step "${d}"`, { step: s.id, line: s.line });
      else if (order.get(d) > order.get(s.id)) note(problems, 'dependency-after', `step ${s.id} depends on step ${d}, which is listed after it`, { step: s.id, line: s.line });
    }
  }
  const state = new Map();
  let cycle = null;
  const visit = (id, stack) => {
    if (cycle) return;
    state.set(id, 1);
    for (const d of edges.get(id) ?? []) {
      if (!ids.has(d)) continue;
      if (state.get(d) === 1) { const trail = [...stack, id]; cycle = [...trail.slice(trail.indexOf(d)), d]; return; }
      if (!state.get(d)) visit(d, [...stack, id]);
      if (cycle) return;
    }
    state.set(id, 2);
  };
  if (map.depends !== undefined) for (const s of steps) if (!state.get(s.id)) visit(s.id, []);
  if (cycle) err(problems, 'dependency-cycle', `dependency cycle: ${cycle.join(' -> ')}`, {});
  return { cycle };
}

function readParams(tables) {
  const params = {};
  const dups = [];
  for (const t of tables) {
    if (!/^param/.test(norm(t.header[0] ?? ''))) continue;
    for (const r of t.rows) {
      const key = norm(r.cells[0] ?? '');
      for (const [name, re] of Object.entries(PARAMS)) {
        if (!re.test(key)) continue;
        if (params[name] !== undefined) dups.push({ name, line: r.line });
        else params[name] = { raw: (r.cells[1] ?? '').trim(), line: r.line };
        break;
      }
    }
  }
  return { params, dups };
}

const absentValue = (p) => !p || isPlaceholder(p.raw);

function checkTiming(kind, steps, sectionTables, problems) {
  const timing = { status: 'incomplete', applicable: true, kind, params: {}, D: null, deadlineSource: null, steps: [], rules: {}, services: [], missing: [], criticalPathTiming: 'incomplete', P: null };
  const missing = (what, line) => { timing.missing.push(what); err(problems, 'timing-incomplete', `timing table: ${what}`, line ? { line } : {}); };
  const { params, dups } = readParams(sectionTables);
  timing.params = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, v.raw]));
  for (const d of dups) missing(`parameter "${PARAM_LABELS[d.name]}" is given twice`, d.line);
  const tStepsTable = sectionTables.find((t) => /^(?:step|id)/.test(norm(t.header[0] ?? '')));
  const svcTable = sectionTables.find((t) => /^service/.test(norm(t.header[0] ?? '')));
  if (!Object.keys(params).length && !tStepsTable) { missing('no timing tables found under "Timing"'); return timing; }
  const recovery = kind === 'recovery';
  const seen = { dated: false, bare: false };
  const kindOf = (p) => { if (p.abs !== undefined) seen.dated = true; else seen.bare = true; };

  const mins = (name, { allowNone = false } = {}) => {
    const p = params[name];
    if (absentValue(p)) { missing(`parameter "${PARAM_LABELS[name]}" is missing`); return undefined; }
    if (allowNone && NONE_RE.test(p.raw)) return null;
    const v = parseMinutes(p.raw);
    if (v === null || v < 0) { missing(`parameter "${PARAM_LABELS[name]}": "${p.raw}" is not a number of minutes`, p.line); return undefined; }
    return v;
  };
  const time = (name, { allowNone = false } = {}) => {
    const p = params[name];
    if (absentValue(p)) { missing(`parameter "${PARAM_LABELS[name]}" is missing`); return undefined; }
    if (allowNone && NONE_RE.test(p.raw)) return null;
    const v = parseTime(p.raw);
    if (!v) { missing(`parameter "${PARAM_LABELS[name]}": "${p.raw}" is not a real time (HH:MM or YYYY-MM-DD HH:MM)`, p.line); return undefined; }
    kindOf(v);
    return v;
  };

  const Vf = mins('Vf');
  const C = mins('C');
  let E; let V; let ref; let start; let D = null;
  let ws; let we; let os; let ao; let decl; let ps;
  const otherDeadlines = [];
  const resolve = (p) => (p.abs !== undefined ? p.abs : ref === undefined ? undefined : ref + mod(p.tod - mod(ref, 1440), 1440) + p.days * 1440);
  if (recovery) {
    decl = time('declaration');
    if (decl) ref = decl.abs ?? decl.tod;
    const p = params.plannedStart;
    if (!absentValue(p) && !NONE_RE.test(p.raw)) ps = time('plannedStart');
  } else {
    E = mins('E');
    V = mins('V');
    ws = time('windowStart');
    we = time('windowEnd');
    os = time('outageStart', { allowNone: true });
    ao = mins('allowedOutage', { allowNone: true });
    ps = time('plannedStart');
    if (ws) ref = ws.abs ?? ws.tod;
    const od = params.otherDeadlines;
    if (absentValue(od)) missing('parameter "Other deadlines" is missing (list times, or "none")');
    else if (!NONE_RE.test(od.raw)) {
      const parts = od.raw.split(/[,;]/).map((x) => x.trim()).filter(Boolean);
      if (parts.length === 0) missing('"Other deadlines" lists no time (write "none" for no other deadline)', od.line);
      for (const part of parts) {
        const tok = TIME_TOKEN_RE.exec(part)?.[1];
        const t = tok ? parseTime(tok) : null;
        if (!t) missing(`other deadline "${part}" is not a real time`, od.line); else { kindOf(t); otherDeadlines.push({ label: part, t }); }
      }
    }
  }
  const mixed = seen.dated && seen.bare;
  if (recovery) {
    if (!svcTable) missing('no services table (Service | RTO (min) | RPO (min)) under "Timing"');
    else {
      const sm = mapColumns(svcTable.header, SERVICE_COLS);
      checkRowShape(svcTable, problems, 'services table');
      if (sm.service === undefined || sm.rto === undefined || sm.rpo === undefined) missing('services table needs "Service", "RTO" and "RPO" columns', svcTable.line);
      else for (const r of svcTable.rows) {
        const name = cell(r, sm, 'service');
        if (isPlaceholder(name)) continue;
        const rto = parseMinutes(cell(r, sm, 'rto'));
        const rpo = parseMinutes(cell(r, sm, 'rpo'));
        if (rto === null || rto < 0) { missing(`service "${name}": RTO "${cell(r, sm, 'rto')}" is not a number of minutes`, r.line); continue; }
        if (rpo === null || rpo < 0) missing(`service "${name}": RPO "${cell(r, sm, 'rpo')}" is not a number of minutes`, r.line);
        timing.services.push({ name, rto, rpo });
      }
      if (timing.services.length === 0 && !timing.missing.some((m) => m.startsWith('service'))) missing('services table has no service rows');
    }
    for (const s of steps) if (isPlaceholder(s.service)) missing(`step ${s.id} has no service`, s.line);
  }
  if (!tStepsTable) missing('no per-step timing table (Step | d (min) | R (min) | Trigger observable by) under "Timing"');

  const rows = new Map();
  if (tStepsTable) {
    const tm = mapColumns(tStepsTable.header, TIMING_STEP_COLS);
    checkRowShape(tStepsTable, problems, 'per-step timing table');
    if (tm.id === undefined || tm.d === undefined) missing('per-step timing table needs "Step" and "d" columns', tStepsTable.line);
    else for (const r of tStepsTable.rows) {
      const id = cell(r, tm, 'id');
      if (isPlaceholder(id)) continue;
      if (!steps.some((s) => s.id === id)) err(problems, 'timing-unknown-step', `timing table row for unknown step "${id}"`, { step: id, line: r.line });
      if (rows.has(id)) { missing(`step ${id} has two rows in the per-step timing table`, r.line); continue; }
      rows.set(id, { line: r.line, d: cell(r, tm, 'd'), r: cell(r, tm, 'r'), observable: cell(r, tm, 'observable'), hasObs: tm.observable !== undefined });
    }
  }
  const P = recovery ? -1 : steps.findIndex((s) => s.recovery === 'Irreversible' || s.recovery === 'Fail forward');
  timing.P = P >= 0 ? steps[P].id : null;
  for (const row of rows.values()) {
    if (row.hasObs && !isPlaceholder(row.observable) && !NONE_RE.test(row.observable)) { const pt = parseTime(row.observable); if (pt) { row.obsT = pt; kindOf(pt); } }
  }
  let g; let gState = 'none';
  if (P >= 0) {
    const p = params.goNoGo;
    if (!absentValue(p) && !NONE_RE.test(p.raw)) {
      g = parseTime(p.raw);
      if (g) { kindOf(g); gState = 'time'; } else { gState = 'bad'; missing(`parameter "${PARAM_LABELS.goNoGo}": "${p.raw}" is not a real time`, p.line); }
    }
  }
  const mixedNow = seen.dated && seen.bare;
  if (mixedNow) missing('the plan mixes dated times (YYYY-MM-DD HH:MM) and bare times (HH:MM); use one form for every time');
  const fmt = (abs) => (seen.dated ? fmtDated(abs) : clockOf(abs));

  // reference time line
  const deadlines = [];
  if (!mixedNow) {
    if (recovery) {
      if (ref !== undefined) {
        start = ps ? resolve(ps) : ref;
        if (ps && start < ref) { missing('planned start is before the declaration time', params.plannedStart?.line); start = undefined; }
        else if (ps && ps.abs === undefined && start - ref > 720) { missing('planned start is more than 12 hours after the declaration time (a bare time before it wraps to the next day)', params.plannedStart?.line); start = undefined; }
      }
    } else {
      if (ref !== undefined && we) {
        const end = resolve(we);
        if (end <= ref) missing('window end is not after window start', params.windowEnd?.line);
        else deadlines.push({ what: 'window end', at: end });
      }
      if ((os === null) !== (ao === null) && os !== undefined && ao !== undefined) missing('"Earliest outage start" and "Allowed outage" must both be a value or both "none"');
      else if (os && ao !== undefined && ao !== null && ref !== undefined) deadlines.push({ what: 'outage start + allowed outage', at: resolve(os) + ao });
      for (const o of otherDeadlines) if (ref !== undefined) deadlines.push({ what: `other deadline ${o.label}`, at: resolve(o.t) });
      if (ps && ref !== undefined) {
        start = resolve(ps);
        const end = deadlines.find((d) => d.what === 'window end');
        if (start < ref) { missing('planned start is before the window start', params.plannedStart?.line); start = undefined; }
        else if (end && start >= end.at) { missing('planned start is not inside the window', params.plannedStart?.line); start = undefined; }
      }
      if (deadlines.length) { const first = deadlines.reduce((a, b) => (b.at < a.at ? b : a)); D = first.at; timing.deadlineSource = first.what; }
    }
  }

  // worst-case finish T(k) in table order
  const calc = [];
  let t = start;
  for (const [idx, s] of steps.entries()) {
    const row = rows.get(s.id);
    const entry = { id: s.id, d: null, R: null, T: null, obs: row?.obsT ?? null };
    const d = row ? parseMinutes(row.d) : null;
    if (!row) missing(`step ${s.id} has no row in the per-step timing table`, s.line);
    else if (d === null || d < 0) missing(`step ${s.id}: duration "${row.d}" is not a number of minutes`, row.line);
    entry.d = d !== null && d >= 0 ? d : null;
    if (!recovery && (P < 0 || idx < P) && row) {
      const R = parseMinutes(row.r);
      if (R === null || R < 0) missing(`step ${s.id}: rollback time R "${row.r}" is not a number of minutes`, row.line);
      else entry.R = R;
    }
    t = t !== undefined && t !== null && entry.d !== null ? t + entry.d : null;
    entry.T = t ?? null;
    calc.push(entry);
  }
  if (!recovery) {
    let prev = null;
    for (const e of calc) { if (e.R !== null) { if (prev !== null && e.R < prev) note(problems, 'rollback-shrinks', `step ${e.id}: R(${e.id}) is smaller than the step before it; R(k) normally grows`, { step: e.id }); prev = e.R; } }
  }

  const rules = {};
  const have = (...v) => v.every((x) => x !== undefined && x !== null && !Number.isNaN(x));
  if (!mixedNow && !recovery) {
    const r1 = { status: 'pass', steps: [] };
    for (const [idx, e] of calc.entries()) {
      if (P >= 0 && idx >= P) break;
      const item = { id: e.id, T: null, R: e.R, sum: null, A: null, fits: null, lateByMin: null, observableBy: null, observableOk: null };
      if (have(e.T, e.R, E, V, C, D)) {
        const sum = e.T + E + e.R + V + C;
        const A = D - (E + e.R + V + C);
        item.T = fmt(e.T); item.sum = fmt(sum); item.A = fmt(A); item.fits = le(sum, D); item.lateByMin = item.fits ? 0 : clean(sum - D);
        if (!item.fits) { r1.status = 'fail'; err(problems, 'rule-1', `rule 1: step ${e.id} abort does not fit: T+E+R+V+C = ${item.sum}, deadline ${fmt(D)}, ${item.lateByMin} min late (latest safe abort ${item.A})`, { step: e.id }); }
        if (e.obs) {
          const at = resolve(e.obs);
          item.observableBy = fmt(at);
          item.observableOk = le(at, A);
          if (!item.observableOk) { r1.status = 'fail'; err(problems, 'rule-1-trigger', `rule 1: step ${e.id} abort trigger is observable at ${item.observableBy}, after the latest safe abort ${item.A}`, { step: e.id }); }
        } else {
          missing(`step ${e.id}: no usable "Trigger observable by" time; a step before the point of no return needs one (rule 1)`, rows.get(e.id)?.line);
          if (r1.status !== 'fail') r1.status = 'incomplete';
        }
      } else if (r1.status !== 'fail') r1.status = 'incomplete';
      r1.steps.push(item);
    }
    if (r1.steps.length === 0) r1.status = 'not-applicable';
    rules['1'] = r1;

    const last = calc[calc.length - 1];
    if (have(last?.T, Vf, C, D)) {
      const sum2 = last.T + Vf + C;
      const ok2 = le(sum2, D);
      rules['2'] = { status: ok2 ? 'pass' : 'fail', finish: fmt(sum2), lateByMin: ok2 ? 0 : clean(sum2 - D) };
      if (!ok2) err(problems, 'rule-2', `rule 2: forward path finishes ${fmt(sum2)} (with Vf and C), deadline ${fmt(D)}, ${rules['2'].lateByMin} min late`, {});
    } else rules['2'] = { status: 'incomplete' };

    if (P < 0) rules['3'] = { status: 'not-applicable', note: 'no step is Irreversible or Fail forward' };
    else {
      const r3 = { status: 'pass', P: steps[P].id };
      const prevT = P === 0 ? start : calc[P - 1].T;
      if (gState === 'none') {
        r3.status = 'fail';
        err(problems, 'rule-3-no-go-no-go', `rule 3: step ${steps[P].id} is the point of no return and the plan has no go/no-go time before it`, { step: steps[P].id });
      } else if (gState === 'bad' || !have(prevT, last?.T, Vf, C, D)) r3.status = 'incomplete';
      else {
        const G = resolve(g);
        const sum = G + (last.T - prevT) + Vf + C;
        r3.G = fmt(G);
        r3.go = fmt(sum);
        if (G < prevT - EPS) { r3.status = 'fail'; err(problems, 'rule-3-early', `rule 3: go/no-go time ${fmt(G)} is before step ${steps[P - 1]?.id ?? 'the start'} can finish in the worst case (${fmt(prevT)}); the checks so far cannot have passed`, { step: steps[P].id }); }
        if (G > prevT + EPS) { r3.status = 'fail'; err(problems, 'rule-3-late', `rule 3: go/no-go time ${fmt(G)} is after step ${steps[P].id} starts (${fmt(prevT)})`, { step: steps[P].id }); }
        if (!le(sum, D)) { r3.status = 'fail'; r3.lateByMin = clean(sum - D); err(problems, 'rule-3-go-condition', `rule 3: G + time of ${steps[P].id}..last + Vf + C = ${fmt(sum)}, deadline ${fmt(D)}, ${r3.lateByMin} min late`, { step: steps[P].id }); }
      }
      rules['3'] = r3;
    }
  }
  if (!mixedNow && recovery) {
    const r4 = { status: 'pass', services: [] };
    const lastIdx = new Map();
    steps.forEach((s, i) => lastIdx.set(s.service, i));
    for (const svc of timing.services) {
      const li = lastIdx.get(svc.name);
      if (li === undefined) { missing(`service "${svc.name}" has no steps`); r4.status = r4.status === 'fail' ? 'fail' : 'incomplete'; continue; }
      if (!have(ref, calc[li].T, Vf, C)) { r4.status = r4.status === 'fail' ? 'fail' : 'incomplete'; continue; }
      const Dsvc = ref + svc.rto;
      const sum = calc[li].T + Vf + C;
      const fits = le(sum, Dsvc);
      r4.services.push({ service: svc.name, D: fmt(Dsvc), finish: fmt(sum), fits, lateByMin: fits ? 0 : clean(sum - Dsvc), rto: svc.rto, rpo: svc.rpo });
      if (!fits) { r4.status = 'fail'; err(problems, 'rule-4', `rule 4: service "${svc.name}" finishes ${fmt(sum)} but its RTO deadline is ${fmt(Dsvc)} (${clean(sum - Dsvc)} min late)`, { service: svc.name }); }
    }
    for (const s of steps) if (!timing.services.some((x) => x.name === s.service) && !isPlaceholder(s.service)) { err(problems, 'service-unknown', `step ${s.id}: service "${s.service}" has no RTO row`, { step: s.id, line: s.line }); missing(`step ${s.id}: service "${s.service}" has no RTO row`); }
    rules['4'] = r4;
    rules['2'] = { status: 'not-applicable', note: 'replaced by rule 4 per service' };
  }
  timing.rules = rules;
  timing.D = !recovery && D !== null && !mixedNow ? fmt(D) : null;
  timing.Dmin = !recovery && !mixedNow ? D : null;
  timing.steps = calc.map((e) => ({ id: e.id, d: e.d, R: e.R, T: e.T === null ? null : fmt(e.T) }));
  const fail = Object.values(rules).some((r) => r.status === 'fail');
  timing.status = fail ? 'fail' : timing.missing.length ? 'incomplete' : 'pass';
  timing.criticalPathTiming = timing.status === 'fail' ? 'FAILED' : timing.status === 'pass' ? 'ok' : 'incomplete';
  return timing;
}

// opts: { kind, repo, file } ; text is the plan. Returns the JSON-able result.
export function checkPlan(text, opts = {}) {
  const problems = [];
  const lines = readLines(text);
  const tables = readTables(lines);
  const sections = readSections(lines);
  const result = {
    tool: 'plan-check', version: PLAN_CHECK_VERSION, file: opts.file ?? null,
    digest: createHash('sha256').update(String(text)).digest('hex'),
    noHeadline: true, kind: null, planType: null, structured: false, problems, sections: [], steps: [], paths: [], dependencies: { cycle: null }, timing: { status: 'not-applicable', applicable: false }, indicators: [],
  };

  const declared = /^\s*(?:\*\*)?plan kind(?:\*\*)?\s*:\s*(\w+)/im.exec(text)?.[1]?.toLowerCase();
  const kind = (opts.kind ?? declared ?? '').toLowerCase();
  if (opts.kind && !KINDS.includes(kind)) throw new Error(`unknown kind "${opts.kind}"; use ${KINDS.join(', ')}`);
  result.kind = KINDS.includes(kind) ? kind : null;
  result.planType = result.kind === 'implementation' ? 'implementation' : result.kind ? 'change' : null;

  const stepsSections = sections.filter((s) => s.key === 'steps' || s.key.startsWith('steps '));
  const stepsSection = stepsSections[0];
  const inSteps = stepsSection ? tables.filter((t) => t.line > stepsSection.line && t.line <= stepsSection.end) : [];
  const stepsTable = inSteps[0];
  if (!stepsTable) {
    result.freeText = true;
    note(problems, 'free-text', 'no table under "Steps": plan read as free text; nothing was checked and no indicator questions were made');
    return result;
  }
  result.structured = true;
  result.freeText = false;
  if (stepsSections.length > 1) err(problems, 'steps-section-duplicate', 'the plan has more than one "Steps" section', { line: stepsSections[1].line });
  if (inSteps.length > 1) err(problems, 'steps-table-multiple', 'the Steps section holds more than one table; put every step in one table', { line: inSteps[1].line });
  if (!result.kind) err(problems, 'kind-missing', 'plan kind not given: add a "Plan kind: implementation|change|recovery" line or pass --kind; only the universal checks ran');

  for (const name of requiredSections(result.kind)) {
    const key = norm(name);
    const sec = sections.find((s) => s.key === key || s.key.startsWith(`${key} `));
    const filled = sec ? (key === 'steps' ? true : bodyFilled(sec, tables.filter((t) => t.line > sec.line && t.line <= sec.end))) : false;
    result.sections.push({ name, present: Boolean(sec), filled, line: sec?.line ?? null });
    if (!sec) err(problems, 'section-missing', `required section "${name}" is missing`);
    else if (!filled) err(problems, 'section-empty', `required section "${name}" is empty or still a placeholder`, { line: sec.line });
  }

  const timingSection = sections.find((s) => s.key === 'timing' || s.key.startsWith('timing '));
  // A table row that the reader did not consume would be silently dropped: refuse it.
  const consumed = new Set(tables.flatMap((t) => [t.line, t.sepLine, ...t.rows.map((r) => r.line)]));
  for (const sec of [stepsSection, timingSection]) {
    if (!sec) continue;
    for (const l of sec.body) {
      if (l.inFence || consumed.has(l.n)) continue;
      if (l.text.trim() === '' || /^\s*<!--/.test(l.text)) continue;
      if ((l.text.match(/\|/g) ?? []).length >= 2) {
        err(problems, 'table-line-unread', `"${l.text.trim().slice(0, 60)}" looks like a table row but was not read as one (a gap in the table, a block with no header, or a missing leading "|")`, { line: l.n });
      }
    }
  }

  const { steps, map } = readSteps(stepsTable, result.kind, problems);
  if (steps.length === 0) err(problems, 'steps-empty', 'the steps table has no steps', { line: stepsTable.line });
  result.steps = steps.map((s) => ({ id: s.id, reason: s.reason, check: s.check, expected: s.expected, recovery: s.recovery ?? null, depends: s.depends, service: s.service || undefined, line: s.line }));
  result.paths = checkPaths(steps, map, result.kind, opts.repo ? path.resolve(opts.repo) : null, problems);
  result.dependencies = checkDependencies(steps, map, problems);
  result.indicators = indicatorsFor(steps);

  const prodIndicator = result.indicators.some((i) => i.id === 'deploy-production');
  const needTiming = result.kind === 'change' || result.kind === 'recovery' || (result.kind === 'implementation' && (Boolean(timingSection) || prodIndicator));
  if (needTiming && steps.length > 0) {
    const tt = timingSection ? tables.filter((t) => t.line > timingSection.line && t.line <= timingSection.end) : [];
    result.timing = checkTiming(result.kind === 'recovery' ? 'recovery' : 'change', steps, tt, problems);
    result.timing.applicable = true;
    if (!timingSection) { err(problems, 'timing-incomplete', 'no "Timing" section'); result.timing.status = 'incomplete'; }
  }
  return result;
}

// ---- text summary ----
export function formatText(r) {
  const out = [];
  const errors = r.problems.filter((p) => p.severity === 'error');
  out.push(`plan-check: ${r.file ?? '(stdin)'} kind=${r.kind ?? 'unknown'} structured=${r.structured} errors=${errors.length} notes=${r.problems.length - errors.length}`);
  out.push('plan-check reports structure and arithmetic only; it gives no headline.');
  if (r.freeText) out.push('Free-text plan: no checks, no indicator questions.');
  for (const p of r.problems) out.push(`${p.severity.toUpperCase()} [${p.code}]${p.line ? ` line ${p.line}` : ''}: ${p.message}`);
  if (r.timing?.applicable) {
    out.push(`Timing: ${r.timing.status}${r.timing.D ? ` deadline D=${r.timing.D} (${r.timing.deadlineSource})` : ''}`);
    for (const s of r.timing.rules?.['1']?.steps ?? []) if (s.sum) out.push(`  step ${s.id}: T+E+R+V+C=${s.sum} A=${s.A} ${s.fits ? 'fits' : `FAILED ${s.lateByMin} min late`}`);
    for (const s of r.timing.rules?.['4']?.services ?? []) out.push(`  service ${s.service}: finish ${s.finish} vs deadline ${s.D} ${s.fits ? 'fits' : `FAILED ${s.lateByMin} min late`}`);
    for (const [k, v] of Object.entries(r.timing.rules ?? {})) if (k !== '1') out.push(`  rule ${k}: ${v.status}`);
    if (r.timing.rules?.['1']) out.push(`  rule 1: ${r.timing.rules['1'].status}`);
  }
  if (r.indicators.length) {
    out.push('Indicator questions (open until answered with reason and evidence):');
    for (const i of r.indicators) out.push(`  - [${i.id}] ${i.question}`);
  }
  return `${out.join('\n')}\n`;
}

export const HELP = `usage: node plan-check.mjs <plan.md> [--kind implementation|change|recovery] [--repo <dir>] [--json <file|->] [--text <file>] [--quiet]
Checks a plan's structure and timing arithmetic. No model call. It never gives a headline.
  --kind   plan kind when the plan has no "Plan kind:" line
  --repo   repo root; paths in the Paths column must exist there (inside it, links followed) or be marked NEW:path
  --json   write the full result as JSON to the file ("-" for stdout)
  --text   write the short text summary to the file (it is printed to stdout unless --quiet or --json -)
exit codes: 0 checked, no errors (notes allowed; a free-text plan exits 0)
            1 checked, one or more errors (missing fields, bad paths, a cycle, an incomplete or failed timing rule)
            2 usage error or the plan file cannot be read
`;

export function runCli(argv) {
  const opts = { quiet: false };
  let file;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') return { code: 0, out: HELP, err: '' };
    if (a === '--quiet') opts.quiet = true;
    else if (['--kind', '--repo', '--json', '--text'].includes(a)) {
      if (argv[i + 1] === undefined) return { code: 2, out: '', err: `plan-check: ${a} needs a value\n${HELP}` };
      opts[a.slice(2)] = argv[++i];
    } else if (a.startsWith('--')) return { code: 2, out: '', err: `plan-check: unknown option ${a}\n${HELP}` };
    else if (file === undefined) file = a;
    else return { code: 2, out: '', err: `plan-check: only one plan file\n${HELP}` };
  }
  if (!file) return { code: 2, out: '', err: `plan-check: plan file required\n${HELP}` };
  if (opts.kind && !KINDS.includes(opts.kind.toLowerCase())) return { code: 2, out: '', err: `plan-check: unknown kind "${opts.kind}"\n${HELP}` };
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) { return { code: 2, out: '', err: `plan-check: cannot read ${file}: ${e.message}\n` }; }
  if (opts.repo && !existsSync(opts.repo)) return { code: 2, out: '', err: `plan-check: repo root ${opts.repo} does not exist\n` };
  const result = checkPlan(text, { kind: opts.kind, repo: opts.repo, file });
  const json = `${JSON.stringify(result, null, 2)}\n`;
  const textOut = formatText(result);
  let out = opts.quiet ? '' : textOut;
  try {
    if (opts.json === '-') out = json;
    else if (opts.json) { refuseLink(opts.json); writeFileSync(opts.json, json); }
    if (opts.text) { refuseLink(opts.text); writeFileSync(opts.text, textOut); }
  } catch (e) { return { code: 2, out: '', err: `plan-check: cannot write output: ${e.message}\n` }; }
  return { code: result.problems.some((p) => p.severity === 'error') ? 1 : 0, out, err: '' };
}

// Entry check without a shared helper, so this file imports nothing but node built-ins.
const isMain = () => {
  if (typeof process.argv[1] !== 'string') return false;
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  try { return fold(realpathSync(fileURLToPath(import.meta.url))) === fold(realpathSync(path.resolve(process.argv[1]))); } catch { return false; }
};

if (isMain()) {
  const { code, out, err: e } = runCli(process.argv.slice(2));
  process.stdout.write(out);
  process.stderr.write(e);
  process.exitCode = code;
}
