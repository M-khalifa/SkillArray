#!/usr/bin/env node
// SnapTrail: `capture` writes the JSON record, `report` also writes the change paperwork (commit message, PR text,
// work-item comment, before/after table) for a change reviewed with SkillArray, from files that already exist.
// Anything it cannot find becomes a "FILL:" line. `history`, `compare`, `changes` and `export` read the records back.
import { promises as fs, statSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadRun, generatorLine, outcomeOf, evidenceLocations, groupFindings } from './build-report.mjs';
import { SNAPSHOT_COMMANDS, SNAPSHOT_USAGE, runSnapshotCommand } from './snaptrail-snapshot.mjs';

const SCHEMA = 'skillarray-snaptrail/1';
const TYPES = ['fix', 'feat', 'refactor', 'docs', 'test', 'chore'];
const RECORD = 'snaptrail.json';
const SUBCOMMANDS = ['capture', 'report'];
const VIEW_COMMANDS = ['compare', 'history', 'changes', 'export'];
const ALL_COMMANDS = [...SUBCOMMANDS, ...VIEW_COMMANDS];
const OUTPUTS = {
  capture: [RECORD],
  report: ['commit-message.txt', 'pr.md', 'ado-comment.md', 'before-after.md', RECORD],
};
const MAX_FILE_BULLETS = 20;

class UsageError extends Error {}

const USAGE = `Usage: node snaptrail.mjs <${SUBCOMMANDS.join('|')}> --run-dir <review run dir> --out <dir> [--evidence <preflight evidence json>]
         [--repo <git repo> --base <commit>] [--ticket <id>] [--component <name>] [--type ${TYPES.join('|')}]
capture writes snaptrail.json only. report writes commit-message.txt, pr.md, ado-comment.md, before-after.md and snaptrail.json
into --out (existing files are never overwritten;
all files are written beside --out first and moved in together, so a failure leaves nothing behind).
Missing inputs become "FILL:" lines and a warning on stderr (exit 0). A missing --run-dir or unreadable required file exits 2.`;

export function parseArgs(argv) {
  const args = { runDir: null, evidence: null, repo: null, base: null, ticket: null, component: null, type: null, out: null, help: false };
  const flags = { '--run-dir': 'runDir', '--evidence': 'evidence', '--repo': 'repo', '--base': 'base', '--ticket': 'ticket', '--component': 'component', '--type': 'type', '--out': 'out' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '-h' || argv[i] === '--help') { args.help = true; continue; }
    const key = flags[argv[i]];
    if (!key) throw new UsageError(`unknown argument "${argv[i]}"`);
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${argv[i - 1]} needs a value`);
    args[key] = value;
  }
  if (args.help) return args;
  if (!args.runDir) throw new UsageError('--run-dir <review run dir> is required');
  if (!args.out) throw new UsageError('--out <dir> is required');
  if (args.type && !TYPES.includes(args.type)) throw new UsageError(`--type must be one of ${TYPES.join(', ')}, got "${args.type}"`);
  if (args.repo && !args.base && !args.evidence) throw new UsageError('--repo needs --base <commit>');
  return args;
}

// One line: every control character, line or paragraph separator and run of white space becomes one space.
const flat = (text) => String(text ?? '').replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
const MARK = '<redacted>';
const SHAPES = [
  // A private key block with no END line is masked to the end of the text.
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}/g,
  /(?<=\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"']*:)[^\s/"']+(?=@)/gi,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
];
const KEYED = /\b([A-Za-z0-9_-]*(?:key|token|secret|passw(?:or)?d|pwd)\s*=\s*)(?:"[A-Za-z0-9+/=_-]{16,}"|'[A-Za-z0-9+/=_-]{16,}'|[A-Za-z0-9+/=_-]{16,})/gi;
export function redact(text) {
  let out = String(text);
  for (const re of SHAPES) out = out.replace(re, MARK);
  return out.replace(KEYED, `$1${MARK}`);
}
// NAME=value words in front of a command (also after && ; |) hide their value.
const ENV_WORD = /^(\s*)([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S*)/;
export function redactCommand(command) {
  const parts = String(command).split(/(&&|\|\||;|\|)/);
  const masked = parts.map((part) => {
    let rest = part;
    let out = '';
    for (let m = ENV_WORD.exec(rest); m; m = ENV_WORD.exec(rest)) {
      out += `${m[1]}${m[2]}=${MARK}`;
      rest = rest.slice(m[0].length);
    }
    return out + rest;
  });
  return redact(masked.join(''));
}

// Paths: under the repo or the run's target they are shown relative; else the home folder shows as ~.
let scrubRoots = [];
const rxEscape = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const slashForms = (dir) => [...new Set([dir, dir.replace(/\\/g, '/'), dir.replace(/\//g, '\\')])];
const rxFlags = process.platform === 'win32' ? 'gi' : 'g';
function stripRoot(text, dir) {
  let out = text;
  for (const v of slashForms(dir.replace(/[\\/]+$/, ''))) out = out.replace(new RegExp(`${rxEscape(v)}(?:[\\\\/]+|(?![\\w.-]|~[\\w.-]))`, rxFlags), '');
  return out;
}
function swapHome(text) {
  const home = os.homedir();
  if (!home) return text;
  let out = text;
  const trimmed = home.replace(/[\\/]+$/, '');
  for (const v of slashForms(trimmed)) out = out.replace(new RegExp(`${rxEscape(v)}(?=[\\\\/]|(?![\\w.-]|~[\\w.-]))`, rxFlags), '~');
  if (process.platform !== 'win32') return out;
  // The short (8.3) spelling of the home folder holds most of the user name too.
  const stem = path.basename(trimmed).replace(/[ .]/g, '').slice(0, 6);
  for (const v of slashForms(path.dirname(trimmed))) out = out.replace(new RegExp(`${rxEscape(v)}[\\\\/]${rxEscape(stem)}~\\d+(?=[\\\\/]|(?![\\w.-]))`, rxFlags), '~');
  return out;
}
const scrubPaths = (text) => swapHome(scrubRoots.reduce((acc, root) => stripRoot(acc, root), text));
const homeRel = (p) => swapHome(path.resolve(p)).replace(/\\/g, '/');
// Any evidence or user string for the outputs: one line, no secrets, no machine paths.
const oneLine = (text) => redact(scrubPaths(flat(text)));
const oneLineCommand = (text) => redactCommand(scrubPaths(flat(text)));

// A title longer than 100 characters is cut at a word boundary and ends with "...".
export function cutTitle(text, max = 100) {
  if (text.length <= max) return text;
  let room = text.slice(0, max - 3);
  if (text[max - 3] !== ' ') {
    const cut = room.lastIndexOf(' ');
    if (cut > 0) room = room.slice(0, cut);
  }
  return `${room.trimEnd()}...`;
}

// A code span whose fence is longer than any backtick run inside.
const code = (text) => {
  const t = String(text);
  const fence = '`'.repeat(Math.max(0, ...(t.match(/`+/g) ?? []).map((r) => r.length)) + 1);
  const pad = t.startsWith('`') || t.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${t}${pad}${fence}`;
};
const cell = (text) => oneLine(text).replace(/\\(?=\|)/g, '\\\\').replace(/\|/g, '\\|');
// "<" never reaches markdown raw; the redaction marker is ours.
const mdOut = (text) => text.replace(/</g, '&lt;').replaceAll('&lt;redacted>', MARK);
const fill = (what, write = null) => `FILL: ${what}${write ? ` (you write: ${write})` : ''}`;

async function readJsonFile(file, what) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    throw new UsageError(`cannot read ${what} ${file}: ${err.message}`);
  }
  try {
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (err) {
    throw new UsageError(`${what} ${file} is not valid JSON: ${err.message}`);
  }
}

function gitRaw(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
}
const git = (repo, args) => gitRaw(repo, args).trim();

// Pass and fail totals a test runner printed (node:test, TAP, pytest); null for a count the output does not show.
export function testCounts(result) {
  const out = result?.stdout;
  const lines = typeof out === 'string' ? out.split(/\r?\n/) : [...(Array.isArray(out?.summary) ? out.summary : []), ...(Array.isArray(out?.tail) ? out.tail : [])];
  const last = (res) => {
    let found = null;
    for (const line of lines) for (const re of res) { const m = re.exec(line); if (m) found = Number(m[1]); }
    return found;
  };
  return { pass: last([/(?:ℹ|#)\s+pass\s+(\d+)/, /\b(\d+)\s+passed\b/, /\b(\d+)\s+passing\b/]), fail: last([/(?:ℹ|#)\s+fail\s+(\d+)/, /\b(\d+)\s+failed\b/, /\b(\d+)\s+failing\b/]) };
}

export function testLines(evidence) {
  const tiers = [evidence?.tier2, ...(Array.isArray(evidence?.tier2Repos) ? evidence.tier2Repos : [])].filter((t) => t && Array.isArray(t.results));
  const lines = [];
  for (const t of tiers) {
    for (const r of t.results) {
      const c = testCounts(r);
      const parts = [r.timedOut ? `timed out after ${r.timeoutS ?? '?'} s` : `exit ${r.exitCode}`];
      if (c.pass !== null) parts.push(`${c.pass} passed`);
      if (c.fail !== null) parts.push(`${c.fail} failed`);
      lines.push(`${code(oneLineCommand(r.command))}: ${parts.join(', ')}`);
    }
  }
  return lines;
}

// Changed files against the base commit and the working tree, from NUL-separated git output so names are never quoted;
// a rename arrives as "add<TAB>del<TAB>" then the old and new name.
export function parseNumstatZ(raw) {
  const tok = raw.split('\0');
  const files = [];
  for (let i = 0; i < tok.length; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(tok[i]);
    if (!m) continue;
    const counts = { added: m[1] === '-' ? null : Number(m[1]), deleted: m[2] === '-' ? null : Number(m[2]) };
    if (m[3] === '') {
      const from = tok[++i];
      files.push({ file: tok[++i], from, ...counts, note: null });
    } else files.push({ file: m[3], from: null, ...counts, note: null });
  }
  return files;
}

function changedFiles(repo, base, outDir) {
  const tracked = parseNumstatZ(gitRaw(repo, ['-c', 'core.quotePath=false', 'diff', '--numstat', '-z', '-M', base]));
  const untracked = gitRaw(repo, ['-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter((f) => f !== '');
  const top = git(repo, ['rev-parse', '--show-toplevel']);
  const inOut = (f) => { const rel = path.relative(outDir, path.resolve(top, f)); return !rel.startsWith('..') && !path.isAbsolute(rel); };
  return [...tracked, ...untracked.filter((f) => !inOut(f)).map((file) => ({ file, from: null, added: null, deleted: null, note: 'new, untracked' }))];
}

// A file:line in evidence text. A path with spaces is rebuilt from the words before the match when that file exists under the
// repo or the target; a quoted or backticked path is taken whole.
function locationIn(text, searchRoots) {
  const line = flat(text);
  const quoted = /[`"']([^`"'\n]+?\.[A-Za-z][A-Za-z0-9]{0,5}:\d+)[`"']/.exec(line);
  if (quoted) return quoted[1];
  const loc = evidenceLocations([line])[0];
  if (!loc) return null;
  const present = (cand) => { const file = cand.replace(/:\d+$/, ''); return path.isAbsolute(file) ? existsSync(file) : searchRoots.some((r) => existsSync(path.resolve(r, file))); };
  if (present(loc)) return loc;
  const words = line.slice(0, line.indexOf(loc)).split(' ').filter((w) => w !== '');
  for (let k = 1; k <= Math.min(8, words.length); k++) {
    const cand = `${words.slice(-k).join(' ').replace(/^[`"'(]+/, '')} ${loc}`;
    if (present(cand)) return cand;
  }
  return loc;
}
const locationOf = (raw, searchRoots) => {
  for (const group of [raw.evidence, [raw.auditor_check?.evidence], [raw.summary]]) {
    for (const entry of Array.isArray(group) ? group : []) {
      const found = locationIn(entry ?? '', searchRoots);
      if (found) return found;
    }
  }
  return null;
};

// What the report prints as caveats, from its own model: status, open blockers, ticket verdicts, fixes not re-reviewed.
export function caveatLines(report) {
  const groups = groupFindings(report);
  const lines = [];
  if (report.status === 'NOT FINAL') lines.push('Review status: NOT FINAL (status, pass counts and cost are unknown or stale).');
  else if (report.status === 'INCOMPLETE') lines.push('Review status: INCOMPLETE.');
  const blockers = [...groups.fixNow, ...groups.decide].filter((f) => f.blocker).map((f) => f.id);
  if (blockers.length > 0) lines.push(`Open blockers: ${blockers.join(', ')} (not fixed and not withdrawn).`);
  const tickets = report.criteria?.tickets ?? [];
  for (const t of tickets.some((x) => x.verdict) ? tickets : []) {
    lines.push(`Ticket ${t.id}: ${t.verdict ?? 'NO VERDICT'}${new Set(Object.values(t.seats ?? {})).size > 1 ? ' (reviewers disagree)' : ''}`);
  }
  if (groups.fixed.length > 0) lines.push(`Fixed but not re-reviewed: ${groups.fixed.map((f) => f.id).join(', ')}.`);
  for (const caveat of report.caveats ?? []) if (!/^Changes made after the reviewed snapshot/.test(caveat)) lines.push(caveat);
  return lines.map(oneLine);
}

// The ready-check result file a review run's task packet names ("Result file `.../ready.json`"), when it exists.
async function recordedEvidence(runDir) {
  const packet = await fs.readFile(path.join(runDir, 'task-packet.md'), 'utf8').catch(() => '');
  for (const m of packet.matchAll(/`([^`\n]*ready\.json)`/g)) {
    const file = path.resolve(m[1]);
    if (existsFile(file)) return file;
  }
  return null;
}

// Files that are byte-identical copies under the same name (twin plugins, generated bundles) become one entry with `copies`.
async function groupIdenticalCopies(files, roots) {
  const locate = (f) => roots.map((r) => path.resolve(r, f)).find((p) => existsFile(p)) ?? null;
  const groups = new Map();
  const out = [];
  for (const x of files) {
    const p = x.from === null ? locate(x.file) : null;
    const buf = p ? await fs.readFile(p).catch(() => null) : null;
    if (buf === null || buf.length === 0) { out.push(x); continue; }
    const key = `${path.posix.basename(x.file.replaceAll('\\', '/'))}\0${createHash('sha256').update(buf).digest('hex')}`;
    const first = groups.get(key);
    if (first) first.copies.push(x.file);
    else { const g = { ...x, copies: [] }; groups.set(key, g); out.push(g); }
  }
  return out;
}

export async function buildSnapTrail(args, warn) {
  const runDir = path.resolve(args.runDir);
  try {
    if (!(await fs.stat(runDir)).isDirectory()) throw new Error('not a directory');
  } catch (err) {
    throw new UsageError(`--run-dir ${runDir} is not readable: ${err.message}`);
  }
  let report;
  try {
    report = await loadRun(runDir);
  } catch (err) {
    throw new UsageError(`cannot read the review run in ${runDir}: ${err.message}`);
  }
  const findingsFile = path.join(runDir, 'phase3', 'findings.json');
  const notesFile = path.join(runDir, 'phase3', 'report-notes.md');
  const manifestFile = path.join(runDir, 'manifest.json');
  let rawById = new Map();
  try {
    const doc = JSON.parse(await fs.readFile(findingsFile, 'utf8'));
    rawById = new Map((Array.isArray(doc.findings) ? doc.findings : []).map((f) => [f.id, f]));
  } catch (err) {
    warn(`phase3/findings.json not readable (${err.message}); file:line and failure text fall back to the report titles`);
  }
  let evidence = null;
  let evidencePath = args.evidence ? path.resolve(args.evidence) : null;
  if (evidencePath) evidence = await readJsonFile(evidencePath, '--evidence file');
  else {
    evidencePath = await recordedEvidence(runDir);
    if (evidencePath) {
      try {
        evidence = await readJsonFile(evidencePath, 'evidence file named in the run');
        const runHash = (await readJsonFile(path.join(runDir, 'run.json'), 'run.json').catch(() => null))?.fingerprint?.snapshotHash;
        if (runHash && evidence.snapshotHash && runHash !== evidence.snapshotHash) throw new Error('its snapshotHash differs from the run\'s');
        warn(`no --evidence file: using the ready-check result the run's task packet names (${homeRel(evidencePath)})`);
      } catch (err) {
        warn(`the run's task packet names ${homeRel(evidencePath)} but it is not usable (${err.message})`);
        evidence = null;
        evidencePath = null;
      }
    }
    if (!evidence) warn('no --evidence file: the test line is a FILL: placeholder');
  }

  const repoDir = args.repo ? path.resolve(args.repo) : null;
  let targetDir = null;
  try {
    const t = JSON.parse(await fs.readFile(path.join(runDir, 'run.json'), 'utf8'))?.targetDir;
    if (typeof t === 'string' && t !== '') targetDir = path.resolve(t);
  } catch { /* no run.json: no target folder to show paths against */ }
  scrubRoots = [repoDir, targetDir].filter(Boolean);
  const searchRoots = scrubRoots;

  const sources = new Set();
  const fields = {};
  const set = (name, value, from, via = null) => {
    const own = [...new Set((from ?? []).filter((s) => existsSync(s)))];
    for (const s of own) sources.add(s);
    fields[name] = { value, source: own.map(homeRel), ...(via ? { via } : {}) };
    return value;
  };

  // Fixed and not fixed are the report's own grouping, so a withdrawn or refuted finding is never counted fixed.
  const groups = groupFindings(report);
  const fixed = groups.fixed;
  const fixedIds = new Set(fixed.map((f) => f.id));
  const outcomeWord = (f) => {
    if (fixedIds.has(f.id)) return 'fixed';
    const word = outcomeOf(f.status)?.word ?? null;
    return word === 'fixed' ? 'withdrawn' : word;
  };
  if (!existsFile(notesFile)) warn('phase3/report-notes.md not found: no outcome is recorded, so no finding counts as fixed (record them with review-run outcome)');
  else if (fixed.length === 0) warn('no finding is marked fixed in phase3/report-notes.md');
  const outcomeCounts = {};
  for (const f of report.findings) { const w = outcomeWord(f) ?? 'no outcome recorded'; outcomeCounts[w] = (outcomeCounts[w] ?? 0) + 1; }
  if (report.status === 'NOT FINAL') warn('the review run is not final (NOT FINAL): the paperwork carries that caveat; run review-run manifest and the report again, then rerun snaptrail');

  const fullTitle = (f) => oneLine(rawById.get(f.id)?.title?.trim?.() || rawById.get(f.id)?.summary || f.title);
  const titleOf = (f) => cutTitle(fullTitle(f));
  const noteOf = (f) => { const o = outcomeOf(f.status); return oneLine(o ? o.reason : f.status ?? ''); };

  // Changed files and commits.
  const outDir = path.resolve(args.out);
  let base = args.base ?? evidence?.tier1?.base ?? null;
  let head = null;
  let baseCommit = null;
  let files = null;
  let filesSource = null;
  let filesVia = null;
  if (repoDir) {
    try {
      head = git(repoDir, ['rev-parse', 'HEAD']);
      if (base) baseCommit = git(repoDir, ['rev-parse', '--verify', `${base}^{commit}`]);
      if (baseCommit) { files = changedFiles(repoDir, baseCommit, outDir); filesVia = `git diff --numstat -z ${baseCommit} (base to working tree) and git ls-files --others --exclude-standard in ${homeRel(repoDir)}`; }
    } catch (err) {
      warn(`git failed in ${repoDir}: ${flat(err.stderr || err.message)}`);
    }
  } else if (!base) {
    warn('no --repo and --base: the files come from the evidence file when it lists them');
  }
  if (!files && Array.isArray(evidence?.tier1?.changedFiles)) {
    files = evidence.tier1.changedFiles.map((file) => ({ file, from: null, added: null, deleted: null, note: null }));
    filesSource = evidencePath;
    filesVia = 'tier1.changedFiles of the evidence file';
  }
  if (!files) warn('no changed-file list found: the file lines are FILL: placeholders');
  else if (repoDir && !filesSource) {
    try { files = await groupIdenticalCopies(files, [git(repoDir, ['rev-parse', '--show-toplevel']), repoDir]); } catch (err) { warn(`could not group identical copies: ${flat(err.stderr || err.message)}`); }
  }
  const fileText = (x) => {
    const name = x.from ? `${oneLine(x.from)} -> ${oneLine(x.file)}` : oneLine(x.file);
    return `${name}${x.added === null ? '' : ` (+${x.added}/-${x.deleted})`}${x.note ? ` (${x.note})` : ''}${x.copies?.length ? ` (+ ${x.copies.length} identical cop${x.copies.length === 1 ? 'y' : 'ies'}: ${x.copies.map(oneLine).join(', ')})` : ''}`;
  };
  const diffRange = baseCommit && files && !filesSource ? { range: `${baseCommit}..working tree`, head: 'working tree', headCommit: head } : null;

  const tests = evidence ? testLines(evidence) : [];
  const evidenceSrc = evidence ? [evidencePath] : null;
  if (evidence && tests.length === 0) warn('the evidence file holds no test command result (no --exec was run?)');
  const testSummary = tests.length > 0 ? tests.join('; ') : fill('test command and result (no evidence file or no command in it)');

  // Subject.
  const type = args.type ?? fill('type');
  const component = args.component ? oneLine(args.component) : fill('component');
  if (!args.type) warn('no --type: FILL: placeholder in the subject');
  if (!args.component) warn('no --component: FILL: placeholder in the subject');
  const summary = fixed.length === 1 ? titleOf(fixed[0]) : fixed.length > 1 ? `address ${fixed.length} review findings (${fixed.map((f) => oneLine(f.id)).join(', ')})` : fill('short summary', 'one line on what the change does');
  const subject = set('subject', `${type}(${component}): ${summary}`, fixed.length > 0 ? [findingsFile, notesFile] : null);

  const bullets = [
    ...fixed.map((f) => `- ${oneLine(f.id)}: ${titleOf(f)}`),
    ...(files ? files.slice(0, MAX_FILE_BULLETS).map((x) => `- Changed ${fileText(x)}`) : [`- ${fill('list of changed files')}`]),
    ...(files && files.length > MAX_FILE_BULLETS ? [`- ... and ${files.length - MAX_FILE_BULLETS} more files`] : []),
  ];
  if (fixed.length === 0) bullets.unshift(`- ${fill('what changed (no finding is marked fixed)', 'one line per change')}`);
  const commitMessage = set('commit_message', `${subject}\n\n${bullets.join('\n')}\n\nTested with ${fill('simulator | real env', 'which one the tests ran against')}: ${testSummary}.\n`, [...(fixed.length > 0 ? [findingsFile, notesFile] : []), ...(filesSource ? [filesSource] : []), ...(evidenceSrc ?? [])], filesVia);

  const attribution = generatorLine(report.generator);
  const c = report.counts;
  const severityText = [`${c.critical} critical`, `${c.high} high`, `${c.medium} medium`, `${c.low} low`, ...(c.other > 0 ? [`${c.other} other`] : []), ...(c.withdrawn > 0 ? [`${c.withdrawn} withdrawn`] : [])].join(', ');
  const outcomeText = Object.entries(outcomeCounts).map(([w, n]) => `${n} ${w}`).join(', ') || 'none';
  const reviewLines = [
    `- Review status: ${report.status}; ${report.total} finding(s): ${severityText}.`,
    `- Author outcomes: ${outcomeText}.`,
    `- ${attribution}`,
  ];
  set('review', reviewLines.join('\n'), [findingsFile, manifestFile, notesFile]);
  const ticket = args.ticket ? oneLine(args.ticket) : fill('work item id (--ticket)');
  if (!args.ticket) warn('no --ticket: FILL: placeholder in the Work item line');
  const caveats = caveatLines(report);
  const caveatBlock = caveats.length > 0 ? caveats.map((l) => `- ${l}`).join('\n') : '';

  const fileList = files ? files.map((x) => `- ${fileText(x)}`).join('\n') || '- (no changed files)' : `- ${fill('list of changed files')}`;
  const rangeLine = diffRange ? `Diff range: ${diffRange.range} (HEAD ${head})\n\n` : '';
  const rootCause = fixed.length > 0 ? fixed.map((f) => `- ${oneLine(f.id)}: ${oneLine(rawById.get(f.id)?.summary ?? f.title)}`).join('\n') : `- ${fill('root cause (no finding is marked fixed)', 'why it went wrong')}`;
  const fixSummary = fixed.length > 0 ? fixed.map((f) => `- ${oneLine(f.id)}: marked fixed by the author${noteOf(f) ? ` (${noteOf(f)})` : ''}.`).join('\n') : `- ${fill('fix summary', 'what the fix does')}`;
  const testingBlock = tests.length > 0 ? tests.map((t) => `- ${t}`).join('\n') : `- ${testSummary}`;
  const prTitle = `${component} - ${summary}`;
  const pr = mdOut(`# ${prTitle}\n\n## Root cause\n\n${rootCause}\n\n## Fix summary\n\n${fixSummary}\n\n## Testing evidence\n\n${testingBlock}\n\n## Files changed\n\n${rangeLine}${fileList}\n\n## Review\n\n${reviewLines.join('\n')}\n${caveatBlock ? `\n## Caveats\n\n${caveatBlock}\n` : ''}\n## Work item\n\n- ${ticket}\n`);
  set('pr_title', prTitle, fixed.length > 0 ? [findingsFile, notesFile] : null);

  const ado = mdOut(`**${summary}**\n\n- Fixed: ${fixed.length > 0 ? fixed.map((f) => `${oneLine(f.id)} ${titleOf(f)}`).join('; ') : fill('what was fixed', 'what you fixed')}\n- Tested: ${testSummary}\n- Review: ${report.status}, ${report.total} finding(s) (${severityText}); outcomes: ${outcomeText}\n${caveatBlock ? `\n**Caveats**\n\n${caveatBlock}\n\n` : ''}- Commit: ${fill('commit link', 'the link after you commit')}\n- PR: ${fill('PR link', 'the link after you open the PR')}\n`);

  const rows = fixed.map((f) => {
    const raw = rawById.get(f.id) ?? {};
    const where = oneLine(locationOf(raw, searchRoots) ?? fill('file:line', 'file and line of the fix'));
    const before = oneLine(raw.summary ?? f.title);
    const after = `fixed${noteOf(f) ? ` (${noteOf(f)})` : ''}; ${tests.length > 0 ? `tests: ${tests.join('; ')}` : `tests: ${fill('test evidence')}`}`;
    return { id: oneLine(f.id), where, before, after };
  });
  const table = rows.length > 0
    ? ['| Finding | File:line | Before | After |', '|---|---|---|---|', ...rows.map((r) => `| ${r.id} | ${cell(r.where)} | ${cell(r.before)} | ${cell(r.after)} |`)].join('\n')
    : `No finding is marked fixed in the run's outcome records; ${fill('rows', 'one row per fix: finding, file:line, before, after')}`;
  const beforeAfter = mdOut(`# Before and after\n\n${table}\n`);
  set('before_after', rows, rows.length > 0 ? [findingsFile, notesFile, ...(evidenceSrc ?? [])] : null);
  set('ticket', args.ticket ? oneLine(args.ticket) : null, null);
  set('tests', tests, evidenceSrc);
  set('files', files, filesSource ? [filesSource] : null, filesVia);
  set('attribution', attribution, [manifestFile]);
  set('caveats', caveats, [findingsFile, manifestFile, notesFile]);

  for (const s of [findingsFile, manifestFile, notesFile]) if (existsSync(s)) sources.add(s);
  const record = {
    schema: SCHEMA,
    homeNote: 'Paths under the user home folder are written with ~; other absolute paths are kept as they are.',
    runDir: homeRel(runDir),
    repo: repoDir ? homeRel(repoDir) : null,
    base: baseCommit ?? base,
    head: diffRange ? diffRange.head : null,
    headCommit: head,
    range: diffRange ? diffRange.range : null,
    ticket: args.ticket ? oneLine(args.ticket) : null,
    component: args.component ? oneLine(args.component) : null,
    type: args.type ?? null,
    reviewStatus: report.status,
    fixed: fixed.map((f) => f.id),
    findings: report.findings.map((f) => ({ id: f.id, severity: f.severity, title: fullTitle(f), outcome: outcomeWord(f) })),
    fields,
    sources: [...sources].map(homeRel),
  };
  return { files: { 'commit-message.txt': commitMessage, 'pr.md': pr, 'ado-comment.md': ado, 'before-after.md': beforeAfter }, record };
}

const existsFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

// Real path of the nearest existing ancestor plus the rest, so a link into a folder is seen.
async function realTarget(p) {
  const tail = [];
  for (let head = p; ; head = path.dirname(head)) {
    try { return path.join(await fs.realpath(head), ...tail); } catch { if (path.dirname(head) === head) return p; }
    tail.unshift(path.basename(head));
  }
}

async function refuseOutInRun(runDir, outDir) {
  const run = await fs.realpath(runDir).catch(() => null);
  if (run === null) return;
  const rel = path.relative(run, await realTarget(outDir));
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return;
  throw new UsageError(`--out must be outside the run folder, got ${outDir}`);
}

// All files go to a folder beside --out first and are moved in one by one; a failure removes what was moved.
async function writeAll(outDir, all) {
  const outExisted = existsSync(outDir);
  const parent = path.dirname(outDir);
  await fs.mkdir(parent, { recursive: true });
  const stage = path.join(parent, `.snaptrail-tmp-${randomUUID()}`);
  await fs.mkdir(stage);
  const moved = [];
  try {
    for (const [name, text] of Object.entries(all)) await fs.writeFile(path.join(stage, name), text, { encoding: 'utf8', flag: 'wx' });
    await fs.mkdir(outDir, { recursive: true });
    for (const name of Object.keys(all)) {
      const dest = path.join(outDir, name);
      if (existsFile(dest)) throw new UsageError(`refusing to overwrite ${dest}; choose another --out`);
      await fs.rename(path.join(stage, name), dest);
      moved.push(dest);
    }
  } catch (err) {
    for (const f of moved) await fs.rm(f, { force: true });
    if (!outExisted) await fs.rmdir(outDir).catch(() => {});
    throw err;
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

// Read-only views over a folder of snaptrail.json records: history, compare, changes, export.
const MAX_RECORDS = 5000;
const MAX_RECORD_BYTES = 5 * 1024 * 1024;
const SCAN_DEPTH = 3;
const SKIP_DIRS = /^(?:\.git|node_modules|\.snaptrail-tmp-.*)$/;
const EXPORT_FORMATS = ['csv', 'json', 'md'];
const EXPORT_COLUMNS = ['path', 'recorded', 'ticket', 'component', 'type', 'review_status', 'base', 'head_commit', 'fixed', 'fixed_ids', 'files', 'tests'];

export function parseViewArgs(command, argv) {
  const own = { history: ['--dir', '--oldest-first', '--limit', '--ticket', '--component'], changes: ['--dir', '--top'], export: ['--dir', '--format', '--out'], compare: ['--a', '--b'] }[command];
  const args = { help: false, dir: null, oldestFirst: false, limit: null, ticket: null, component: null, top: null, format: 'csv', out: null, a: null, b: null };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '-h' || flag === '--help') { args.help = true; continue; }
    if (!own.includes(flag)) throw new UsageError(`unknown argument "${flag}" for ${command}`);
    if (flag === '--oldest-first') { args.oldestFirst = true; continue; }
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${flag} needs a value`);
    args[flag.slice(2)] = value;
  }
  if (args.help) return args;
  for (const num of ['limit', 'top']) {
    if (args[num] !== null && !/^[1-9]\d{0,5}$/.test(args[num])) throw new UsageError(`--${num} must be a positive whole number, got "${args[num]}"`);
    if (args[num] !== null) args[num] = Number(args[num]);
  }
  if (command === 'compare') { if (!args.a || !args.b) throw new UsageError('compare needs --a <record or folder> and --b <record or folder>'); return args; }
  if (!args.dir) throw new UsageError('--dir <folder of snaptrail records> is required');
  if (command === 'export') {
    if (!EXPORT_FORMATS.includes(args.format)) throw new UsageError(`--format must be one of ${EXPORT_FORMATS.join(', ')}, got "${args.format}"`);
    if (!args.out) throw new UsageError('--out <file> is required');
  }
  return args;
}

async function loadRecordFile(file) {
  const st = await fs.stat(file);
  if (st.size > MAX_RECORD_BYTES) throw new Error(`larger than ${MAX_RECORD_BYTES} bytes`);
  let text = await fs.readFile(file, 'utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let doc;
  try { doc = JSON.parse(text); } catch { throw new Error('not valid JSON'); }
  if (!doc || doc.schema !== SCHEMA) throw new Error(`not a ${SCHEMA} record`);
  return { doc, mtime: st.mtime };
}

// A fs error shows its code (the message holds the full path); other errors show their message.
export const errText = (err) => err.code ?? oneLine(err.message);

// Records under dir and SCAN_DEPTH levels below it (links never followed), each with a path relative to dir; a bad record is skipped with a warning.
export async function loadRecords(dir, warn) {
  const root = path.resolve(dir);
  let st;
  try { st = await fs.stat(root); } catch (err) { throw new UsageError(`--dir ${oneLine(root)} is not readable: ${errText(err)}`); }
  if (!st.isDirectory()) throw new UsageError(`--dir ${oneLine(root)} is not a folder`);
  const records = [];
  let capped = false;
  let deeper = false;
  const walk = async (d, depth) => {
    let entries;
    try { entries = await fs.readdir(d, { withFileTypes: true }); } catch (err) { warn(`${oneLine(path.relative(root, d) || '.')}: ${errText(err)}`); return; }
    entries.sort((x, y) => (x.name < y.name ? -1 : 1));
    for (const e of entries) {
      if (capped) return;
      const full = path.join(d, e.name);
      if (e.isFile() && e.name === RECORD) {
        const rel = (path.relative(root, full) || RECORD).replace(/\\/g, '/');
        if (records.length >= MAX_RECORDS) { capped = true; return; }
        try { records.push({ ...(await loadRecordFile(full)), rel: path.posix.dirname(rel) }); } catch (err) { warn(`${oneLine(rel)}: ${errText(err)}`); }
      } else if (e.isDirectory() && !SKIP_DIRS.test(e.name)) {
        if (depth < SCAN_DEPTH) await walk(full, depth + 1);
        else deeper = true;
      }
    }
  };
  await walk(root, 0);
  if (capped) warn(`more than ${MAX_RECORDS} records: the rest are not read`);
  if (deeper) warn(`folders deeper than ${SCAN_DEPTH} levels under --dir are not read`);
  return records;
}

const arr = (v) => (Array.isArray(v) ? v : []);
const recFiles = (doc) => (Array.isArray(doc.fields?.files?.value) ? doc.fields.files.value.filter((x) => x && typeof x.file === 'string') : null);
const recTests = (doc) => arr(doc.fields?.tests?.value).filter((x) => typeof x === 'string');
const minutes = (d) => d.toISOString().slice(0, 16).replace('T', ' ');
const seconds = (d) => `${d.toISOString().slice(0, 19)}Z`;
const isText = (v) => typeof v === 'string' || typeof v === 'number';
const txt = (v, fallback = '') => (isText(v) ? oneLine(v) : fallback);
const fixedIds = (doc) => arr(doc.fixed).filter(isText);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// One printable row per record; every string is flattened, masked and path-scrubbed again.
function summarize(r) {
  const files = recFiles(r.doc);
  return {
    path: oneLine(r.rel),
    recorded: seconds(r.mtime),
    ticket: txt(r.doc.ticket),
    component: txt(r.doc.component),
    type: txt(r.doc.type),
    review_status: txt(r.doc.reviewStatus),
    base: txt(r.doc.base),
    head_commit: txt(r.doc.headCommit),
    fixed: fixedIds(r.doc).length,
    fixed_ids: fixedIds(r.doc).map((x) => oneLine(x)).join(' '),
    files: files ? files.length : null,
    tests: recTests(r.doc).map((x) => oneLine(x)).join('; '),
    when: r.mtime,
  };
}

export function historyText(records, { oldestFirst = false, limit = null, ticket = null, component = null } = {}) {
  let rows = records.map(summarize).filter((s) => (!ticket || s.ticket === oneLine(ticket)) && (!component || s.component === oneLine(component)));
  rows.sort((x, y) => (oldestFirst ? x.when - y.when : y.when - x.when) || (x.path < y.path ? -1 : 1));
  if (limit) rows = rows.slice(0, limit);
  return rows.map((s) => [minutes(s.when), s.ticket || '-', s.component || '-', s.type || '-', s.review_status || '-', `fixed ${s.fixed}`, `files ${s.files ?? '?'}`, s.path].join('  '));
}

const count = (n) => (Number.isFinite(n) ? n : '?');
const lineRange = (x) => `+${count(x.added)}/-${count(x.deleted)}`;
// Findings by id; ok is false when an id is missing or repeated, so ids cannot be trusted.
function indexFindings(list) {
  const items = arr(list).filter((f) => f && typeof f === 'object');
  const map = new Map();
  let missing = 0;
  let repeated = 0;
  for (const f of items) {
    if (!isText(f.id) || String(f.id) === '') { missing++; continue; }
    if (map.has(String(f.id))) repeated++;
    map.set(String(f.id), f);
  }
  return { map, count: items.length, missing, repeated, ok: missing + repeated === 0 };
}
export function compareRecords(a, b) {
  const lines = [];
  const scalar = (label, x, y) => { const p = txt(x, '-'); const q = txt(y, '-'); if (p !== q) lines.push(`${label}: ${p} -> ${q}`); else if (label === 'base') lines.push(`${label}: ${p} (same)`); };
  scalar('review status', a.reviewStatus, b.reviewStatus);
  scalar('base', a.base, b.base);
  scalar('head commit', a.headCommit, b.headCommit);
  scalar('ticket', a.ticket, b.ticket);
  scalar('component', a.component, b.component);
  const fa = new Set(fixedIds(a).map(String));
  const fb = new Set(fixedIds(b).map(String));
  const added = [...fb].filter((x) => !fa.has(x));
  const gone = [...fa].filter((x) => !fb.has(x));
  if (added.length + gone.length > 0) lines.push(`fixed: ${[...added.map((x) => `+${oneLine(x)}`), ...gone.map((x) => `-${oneLine(x)}`)].join(' ')}`);
  const ia = indexFindings(a.findings);
  const ib = indexFindings(b.findings);
  if (!ia.ok || !ib.ok) {
    for (const [name, i] of [['first', ia], ['second', ib]]) {
      if (i.missing > 0) lines.push(`warning: ${name} record has ${plural(i.missing, 'finding')} without an id`);
      if (i.repeated > 0) lines.push(`warning: ${name} record has ${plural(i.repeated, 'duplicate finding id')}`);
    }
    lines.push(`findings: ${ia.count} -> ${ib.count} (not matched one by one)`);
  } else {
    const none = 'no outcome recorded';
    for (const [id, f] of ib.map) {
      const old = ia.map.get(id);
      if (!old) { lines.push(`${oneLine(id)}: added (${txt(f.outcome, none)})`); continue; }
      if (old.title !== f.title) { lines.push(`${oneLine(id)}: probably a different finding (title changed: "${txt(old.title)}" -> "${txt(f.title)}")`); continue; }
      const parts = [];
      if ((old.outcome ?? null) !== (f.outcome ?? null)) parts.push(`${txt(old.outcome, none)} -> ${txt(f.outcome, none)}`);
      if (old.severity !== f.severity) parts.push(`severity ${txt(old.severity, '-')} -> ${txt(f.severity, '-')}`);
      if (parts.length > 0) lines.push(`${oneLine(id)}: ${parts.join('; ')}`);
    }
    for (const id of ia.map.keys()) if (!ib.map.has(id)) lines.push(`${oneLine(id)}: removed`);
  }
  const xa = recFiles(a);
  const xb = recFiles(b);
  if (xa && xb) {
    const na = new Map(xa.map((x) => [x.file, x]));
    const nb = new Map(xb.map((x) => [x.file, x]));
    const plus = [...nb.keys()].filter((k) => !na.has(k));
    const minus = [...na.keys()].filter((k) => !nb.has(k));
    if (plus.length + minus.length > 0) lines.push(`files: ${[...plus.map((k) => `+${oneLine(k)}`), ...minus.map((k) => `-${oneLine(k)}`)].join(' ')}`);
    for (const [k, x] of nb) { const o = na.get(k); if (o && lineRange(o) !== lineRange(x)) lines.push(`${oneLine(k)}: ${lineRange(o)} -> ${lineRange(x)}`); }
  } else if (Boolean(xa) !== Boolean(xb)) lines.push('files: only one record has a file list');
  const ta = recTests(a).map(oneLine).join('; ');
  const tb = recTests(b).map(oneLine).join('; ');
  if (ta !== tb) lines.push(`tests: ${ta || '-'} -> ${tb || '-'}`);
  return lines.every((l) => /^base: .* \(same\)$/.test(l)) ? [...lines, 'no differences'] : lines;
}

const sumText = (sign, sum, known, unknown) => (known === 0 ? `${sign}?` : `${sign}${sum}${unknown > 0 ? `(${sign}?)` : ''}`);
export function changeStats(records) {
  const byFile = new Map();
  let without = 0;
  for (const r of records) {
    const files = recFiles(r.doc);
    if (!files) { without++; continue; }
    for (const name of new Set(files.map((x) => x.file))) {
      const own = files.filter((x) => x.file === name);
      const s = byFile.get(name) ?? { file: name, records: 0, added: 0, deleted: 0, addedKnown: 0, deletedKnown: 0, addedUnknown: 0, deletedUnknown: 0 };
      s.records++;
      for (const x of own) {
        if (Number.isFinite(x.added)) { s.added += x.added; s.addedKnown++; } else s.addedUnknown++;
        if (Number.isFinite(x.deleted)) { s.deleted += x.deleted; s.deletedKnown++; } else s.deletedUnknown++;
      }
      byFile.set(name, s);
    }
  }
  const rows = [...byFile.values()].sort((x, y) => y.records - x.records || y.added + y.deleted - (x.added + x.deleted) || (x.file < y.file ? -1 : 1));
  return { rows, without, total: records.length };
}

export const csvCell = (v) => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export function exportText(records, format) {
  const rows = records.map(summarize).sort((x, y) => (x.path < y.path ? -1 : 1)).map(({ when, ...row }) => row);
  if (format === 'json') return `${JSON.stringify(rows, null, 2)}\n`;
  if (format === 'md') return `${mdOut(`| ${EXPORT_COLUMNS.join(' | ')} |\n|${EXPORT_COLUMNS.map(() => '---').join('|')}|\n${rows.map((r) => `| ${EXPORT_COLUMNS.map((c) => cell(r[c] ?? '')).join(' | ')} |`).join('\n')}`)}\n`;
  return `${EXPORT_COLUMNS.join(',')}\n${rows.map((r) => EXPORT_COLUMNS.map((c) => csvCell(r[c])).join(',')).join('\n')}\n`;
}

async function loadCompareSide(p) {
  const abs = path.resolve(p);
  let file = abs;
  try { if ((await fs.stat(abs)).isDirectory()) file = path.join(abs, RECORD); } catch (err) { throw new UsageError(`cannot read ${oneLine(p)}: ${errText(err)}`); }
  try { return (await loadRecordFile(file)).doc; } catch (err) { throw new UsageError(`${oneLine(p)}: ${errText(err)}`); }
}

const VIEW_LINES = {
  history: 'node snaptrail.mjs history --dir <folder> [--oldest-first] [--limit N] [--ticket <id>] [--component <name>]',
  compare: 'node snaptrail.mjs compare --a <record or folder> --b <record or folder>',
  changes: 'node snaptrail.mjs changes --dir <folder> [--top N]',
  export: `node snaptrail.mjs export --dir <folder> --format ${EXPORT_FORMATS.join('|')} --out <file>`,
};
const VIEW_USAGE = `Usage: ${Object.values(VIEW_LINES).join('\n       ')}
These read snaptrail.json records under --dir (and 3 levels below it) and never change them. export never overwrites --out.`;

// Writes text to dest through a staging file; an existing dest is never replaced, and only a fixed-text error leaves.
export async function writeNoOverwrite(dest, text, ops = { link: fs.link, copyFile: fs.copyFile }) {
  const refuse = () => new UsageError(`refusing to overwrite ${oneLine(homeRel(dest))}; choose another --out`);
  const stage = `${dest}.snaptrail-tmp-${randomUUID()}`;
  try {
    await fs.writeFile(stage, text, { encoding: 'utf8', flag: 'wx' });
    try {
      await ops.link(stage, dest);
    } catch (err) {
      if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV'].includes(err.code)) throw err;
      await ops.copyFile(stage, dest, fs.constants.COPYFILE_EXCL);
    }
  } catch (err) {
    if (err.code === 'EEXIST') throw refuse();
    throw new Error(`cannot write the output file: ${errText(err)}`);
  } finally {
    await fs.rm(stage, { force: true });
  }
}

async function viewMain(command, rest, io) {
  const args = parseViewArgs(command, rest);
  if (args.help) { io.out(`${USAGE}\n${VIEW_USAGE}\n`); return 0; }
  scrubRoots = [];
  const warn = (m) => io.err(`snaptrail: warning: ${m}\n`);
  if (command === 'compare') {
    const lines = compareRecords(await loadCompareSide(args.a), await loadCompareSide(args.b));
    io.out(`${lines.join('\n')}\n`);
    return 0;
  }
  const records = await loadRecords(args.dir, warn);
  if (command === 'history') {
    const lines = historyText(records, args);
    io.out(lines.length > 0 ? `${lines.join('\n')}\n` : `no snaptrail records under ${oneLine(homeRel(args.dir))}\n`);
  } else if (command === 'changes') {
    const { rows, without, total } = changeStats(records);
    const shown = (args.top ? rows.slice(0, args.top) : rows).map((s) => `${plural(s.records, 'record')}  ${sumText('+', s.added, s.addedKnown, s.addedUnknown)}/${sumText('-', s.deleted, s.deletedKnown, s.deletedUnknown)}  ${oneLine(s.file)}`);
    io.out(`${[...shown, `${plural(total, 'record')} scanned, ${without} without a file list`].join('\n')}\n`);
  } else {
    const dest = path.resolve(args.out);
    if (existsSync(dest)) throw new UsageError(`refusing to overwrite ${oneLine(homeRel(dest))}; choose another --out`);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await writeNoOverwrite(dest, exportText(records, args.format));
    io.out(`snaptrail: wrote ${plural(records.length, 'record')} as ${args.format} to ${homeRel(dest)}\n`);
  }
  return 0;
}

export async function main(argv, io = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) }) {
  try {
    const [first, ...rest] = argv;
    if (SNAPSHOT_COMMANDS.includes(first)) return await runSnapshotCommand(first, rest, io);
    if (VIEW_COMMANDS.includes(first)) return await viewMain(first, rest, io);
    if (argv.some((a) => a === '-h' || a === '--help')) { io.out(`${USAGE}\n${VIEW_USAGE}\n${SNAPSHOT_USAGE}\n`); return 0; }
    const command = first;
    if (!SUBCOMMANDS.includes(command)) {
      throw new UsageError(first === undefined ? `a subcommand is required: ${ALL_COMMANDS.join(', ').replace(/, ([^,]*)$/, ' or $1')}` : `unknown subcommand "${first}": use ${ALL_COMMANDS.join(', ').replace(/, ([^,]*)$/, ' or $1')}`);
    }
    const args = parseArgs(rest);
    if (args.help) { io.out(`${USAGE}\n`); return 0; }
    const outDir = path.resolve(args.out);
    await refuseOutInRun(path.resolve(args.runDir), outDir);
    const names = OUTPUTS[command];
    const existing = names.filter((n) => existsFile(path.join(outDir, n)));
    if (existing.length > 0) throw new UsageError(`refusing to overwrite ${existing.map((n) => path.join(outDir, n)).join(', ')}; choose another --out`);
    const warn = (m) => io.err(`snaptrail: warning: ${m}\n`);
    const { files, record } = await buildSnapTrail(args, warn);
    await writeAll(outDir, { ...(command === 'report' ? files : {}), [RECORD]: `${JSON.stringify(record, null, 2)}\n` });
    io.out(`snaptrail: wrote ${names.join(', ')} in ${outDir}\n`);
    return 0;
  } catch (err) {
    const usage = VIEW_COMMANDS.includes(argv[0]) ? `Usage: ${VIEW_LINES[argv[0]]}` : USAGE;
    io.err(`snaptrail: ${err instanceof UsageError ? '' : 'unexpected error: '}${err.message}\n${err instanceof UsageError ? `${usage}\n` : ''}`);
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
