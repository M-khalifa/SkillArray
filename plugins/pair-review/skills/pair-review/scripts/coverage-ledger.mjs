// Coverage ledger of one run: files and byte spans only, no parser. Each seat's file:line citations become byte spans of the
// snapshot; a quoted passage (at most 200 characters) must match the bytes at its span. Roles come from auth.json.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { hashInventory } from './snapshot-utils.mjs';

export const COVERAGE_FILE = 'coverage.json';
export const QUOTE_MAX = 200;
const DEFAULT_ROLES = ['A', 'B'];
const REBUTTALS_RE = /^## Rebuttals \(from [A-Z]\) of [A-Z] claims\s*$/m;
const KEEP = { spans: 500, rejected: 200, uncovered: 50 };
// A path with an extension, then :line or :start-end.
const CITE_RE = /([\w.\-/\\]+\.\w+):(\d+)(?:[-–—](\d+))?/g;
const QUOTE_RE = /`([^`]+)`|"([^"]+)"|“([^”]+)”/;
const squash = (text) => String(text).replace(/\s+/g, ' ').trim();

// Every file:line citation of a seat text, with the quote that follows it on the same line (null when none).
export function parseCitations(text) {
  const found = [];
  String(text ?? '').split(/\r?\n/).forEach((line, index) => {
    const hits = [...line.matchAll(CITE_RE)].filter((m) => !m[0].startsWith('//') && line[m.index - 1] !== '@');
    hits.forEach((m, i) => {
      const end = m.index + m[0].length;
      let rest = line.slice(end, i + 1 < hits.length ? hits[i + 1].index : undefined);
      // A citation written inside its own quote marks: the closing mark is not the start of a quote.
      const before = line[m.index - 1];
      if ((before === '`' || before === '"') && rest[0] === before) rest = rest.slice(1);
      const q = QUOTE_RE.exec(rest);
      const quote = q ? squash(q[1] ?? q[2] ?? q[3]) : '';
      const start = Number(m[2]);
      found.push({ file: m[1].replace(/\\/g, '/').replace(/^\.\//, ''), startLine: start, endLine: m[3] === undefined ? start : Number(m[3]), quote: quote === '' ? null : quote, line: index + 1 });
    });
  });
  return found;
}

// A file table for buildCoverage from in-memory content: { name: { size, read } }.
export function memoryFiles(map) {
  return Object.fromEntries(Object.entries(map).map(([name, value]) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
    return [name, { size: bytes.length, read: async () => bytes }];
  }));
}

export function lineIndex(buf) {
  const starts = buf.length === 0 ? [] : [0];
  for (let i = 0; i < buf.length - 1; i += 1) if (buf[i] === 10) starts.push(i + 1);
  return starts;
}

// The byte range of lines start..end (1-based, inclusive) without the final line break.
export function byteRange(buf, starts, startLine, endLine) {
  const byteStart = starts[startLine - 1];
  let byteEnd = endLine < starts.length ? starts[endLine] - 1 : buf[buf.length - 1] === 10 ? buf.length - 1 : buf.length;
  if (byteEnd > byteStart && buf[byteEnd - 1] === 13) byteEnd -= 1;
  return { byteStart, byteEnd };
}

export function unionLength(ranges) {
  let total = 0;
  let edge = -1;
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    const from = Math.max(a, edge);
    if (b > from) total += b - from;
    edge = Math.max(edge, b);
  }
  return total;
}

// files: { name: { size, read() } } (the snapshot), roles: the authorized role set, seatTexts: { role: Phase 1 text }.
// snapshotOk false: the bytes read no longer match the Phase 1 snapshot, so nothing is certified.
export async function buildCoverage({ files, roles, seatTexts = {}, snapshotOk = true }) {
  const names = Object.keys(files).sort();
  const loaded = new Map();
  const load = async (name) => {
    if (!loaded.has(name)) {
      const buf = await files[name].read();
      loaded.set(name, { buf, starts: lineIndex(buf) });
    }
    return loaded.get(name);
  };
  const perRole = {};
  const spans = {};
  const rejected = [];
  let rejectedTotal = 0;
  const covered = new Map(roles.map((role) => [role, new Set()]));
  const byFile = new Map();
  for (const role of roles) {
    perRole[role] = { cited: 0, accepted: 0, rejected: 0, unchecked: 0, files: 0 };
    spans[role] = [];
    for (const c of parseCitations(seatTexts[role] ?? '')) {
      perRole[role].cited += 1;
      const reject = (reason) => {
        perRole[role].rejected += 1;
        rejectedTotal += 1;
        if (rejected.length < KEEP.rejected) rejected.push({ role, file: c.file, startLine: c.startLine, endLine: c.endLine, reason, ...(c.quote ? { quote: c.quote.slice(0, QUOTE_MAX) } : {}) });
      };
      if (!Object.hasOwn(files, c.file)) { reject('file is not in the snapshot'); continue; }
      if (c.startLine < 1 || c.endLine < c.startLine) { reject('line range is not valid'); continue; }
      const { buf, starts } = await load(c.file);
      if (c.endLine > starts.length) { reject(`line range is past the end of the file (${starts.length} lines)`); continue; }
      const { byteStart, byteEnd } = byteRange(buf, starts, c.startLine, c.endLine);
      let quoteChecked = null;
      if (c.quote !== null && c.quote.length <= QUOTE_MAX) {
        if (!squash(buf.subarray(byteStart, byteEnd).toString('utf8')).includes(c.quote)) { reject(`quote does not match the bytes at ${c.file}:${c.startLine}${c.endLine === c.startLine ? '' : `-${c.endLine}`}`); continue; }
        quoteChecked = true;
      } else if (c.quote !== null) {
        quoteChecked = false;
        perRole[role].unchecked += 1;
      }
      perRole[role].accepted += 1;
      covered.get(role).add(c.file);
      if (!byFile.has(c.file)) byFile.set(c.file, []);
      byFile.get(c.file).push([byteStart, byteEnd]);
      if (spans[role].length < KEEP.spans) spans[role].push({ file: c.file, startLine: c.startLine, endLine: c.endLine, byteStart, byteEnd, quoteChecked });
    }
    perRole[role].files = covered.get(role).size;
  }
  const requiredCells = names.length * roles.length;
  const coveredCells = [...covered.values()].reduce((n, set) => n + set.size, 0);
  const uncovered = [];
  for (const role of roles) for (const file of names) if (!covered.get(role).has(file) && uncovered.length < KEEP.uncovered) uncovered.push({ role, file });
  const reasons = [];
  let failure = null;
  const plannerFailure = roles.filter((role) => perRole[role].accepted === 0);
  if (requiredCells === 0) {
    failure = 'VACUITY_FLOOR';
    reasons.push(`vacuity floor: ${names.length} file(s) x ${roles.length} role(s) leaves nothing to cover, so coverage cannot be certified`);
  } else if (plannerFailure.length > 0) {
    failure = 'PLANNER_FAILURE';
    reasons.push(`${plannerFailure.length === 1 ? 'seat' : 'seats'} ${plannerFailure.join(', ')} cited no span`);
  }
  if (!snapshotOk) reasons.push('the target changed after Phase 1 (accepted with --accept-drift), so the spans were read from changed bytes and nothing is certified');
  if (rejectedTotal > 0) reasons.push(`${rejectedTotal} citation(s) rejected (file, range or quote does not match the snapshot); they give no coverage`);
  let verdict = 'PARTIAL';
  if (requiredCells === 0 || coveredCells === 0) verdict = 'UNKNOWN';
  else if (coveredCells === requiredCells && snapshotOk) verdict = 'COMPLETE';
  return {
    version: 1, verdict, failure, reasons, roles, files: names.length, requiredCells, coveredCells, floor: requiredCells,
    bytes: { total: names.reduce((n, name) => n + files[name].size, 0), covered: [...byFile.values()].reduce((n, ranges) => n + unionLength(ranges), 0) },
    perRole, plannerFailure: failure === 'PLANNER_FAILURE' ? plannerFailure : [], rejected, rejectedTotal, spans, uncovered, snapshotMatches: snapshotOk,
  };
}

// What the manifest and the report carry: the verdict, the numbers and one line.
export function summarizeCoverage(doc) {
  if (doc === null || typeof doc !== 'object') return null;
  const failureText = doc.failure ? `; ${doc.failure}: ${(doc.reasons ?? [])[0] ?? ''}` : '';
  const rejected = doc.rejectedTotal > 0 ? `; ${doc.rejectedTotal} citation(s) rejected` : '';
  return {
    verdict: doc.verdict, failure: doc.failure ?? null, files: doc.files, roles: doc.roles, requiredCells: doc.requiredCells, coveredCells: doc.coveredCells,
    bytesTotal: doc.bytes?.total ?? 0, bytesCovered: doc.bytes?.covered ?? 0, rejected: doc.rejectedTotal ?? 0, plannerFailure: doc.plannerFailure ?? [], reasons: doc.reasons ?? [],
    line: `${doc.verdict}: ${doc.coveredCells} of ${doc.requiredCells} role x file cells cited by an accepted span; bytes ${doc.bytes?.covered ?? 0} of ${doc.bytes?.total ?? 0}${rejected}${failureText}`,
  };
}

async function seatText(runDir, role) {
  for (const rel of [path.join('phase1', 'original', `${role}-findings.md`), path.join('phase1', `${role}-findings.md`)]) {
    const text = await fs.readFile(path.join(runDir, rel), 'utf8').catch(() => null);
    if (text !== null) return text.slice(0, text.search(REBUTTALS_RE) < 0 ? undefined : text.search(REBUTTALS_RE));
  }
  return '';
}

export async function snapshotFiles(desc) {
  const inventory = await hashInventory(desc.targetDir, { skipCaches: true });
  const rel = path.relative(desc.targetDir, desc.runDir).split(path.sep).join('/');
  const own = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel) ? [rel, `${rel}-audit-input`] : [];
  const names = Object.keys(inventory.files).filter((name) => !name.includes(' [bytes ') && !own.some((p) => name === p || name.startsWith(`${p}/`)));
  const files = {};
  for (const name of names) {
    const abs = path.join(desc.targetDir, name);
    files[name] = { size: (await fs.stat(abs)).size, read: () => fs.readFile(abs) };
  }
  return files;
}

export async function seatTextsOf(runDir, roles) {
  return Object.fromEntries(await Promise.all(roles.map(async (role) => [role, await seatText(runDir, role)])));
}

export const coverageRoles = (auth) => (Array.isArray(auth?.roles) && auth.roles.length > 0 ? auth.roles : DEFAULT_ROLES);

// Computes the ledger of a run and writes phase3/coverage.json (replaced on each call; the result is a pure function of the run folder).
export async function writeCoverage(desc, { auth = null, snapshotOk = true } = {}) {
  const roles = coverageRoles(auth);
  let doc;
  try {
    doc = await buildCoverage({ files: await snapshotFiles(desc), roles, seatTexts: await seatTextsOf(desc.runDir, roles), snapshotOk });
  } catch (err) {
    doc = await buildCoverage({ files: {}, roles, seatTexts: {}, snapshotOk });
    doc.failure = null;
    doc.reasons = [`snapshot cannot be read: ${err.code ?? err.message}`];
  }
  doc.at = new Date().toISOString();
  const file = path.join(desc.runDir, 'phase3', COVERAGE_FILE);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  await fs.writeFile(temp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  await fs.rename(temp, file);
  return doc;
}

export async function readCoverage(runDir) {
  try {
    const doc = JSON.parse(await fs.readFile(path.join(runDir, 'phase3', COVERAGE_FILE), 'utf8'));
    return doc !== null && typeof doc === 'object' && typeof doc.verdict === 'string' ? doc : null;
  } catch {
    return null;
  }
}
