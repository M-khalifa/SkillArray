// Coverage ledger of one run: files and byte spans only, no parser. Each seat's file:line citations become byte spans of the
// snapshot; a quoted passage (at most 200 characters) must match the text at its span. Roles come from auth.json.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { hashInventory } from './snapshot-utils.mjs';
import { renameRetry } from './path-utils.mjs';

export const COVERAGE_FILE = 'coverage.json';
export const QUOTE_MAX = 200;
const DEFAULT_ROLES = ['A', 'B'];
const REBUTTALS_RE = /^## Rebuttals \(from [A-Z]\) of [A-Z] claims\s*$/m;
const KEEP = { spans: 500, rejected: 200, uncovered: 50 };
// A path with an extension, then :line or :start-end; "~" counts only inside a name (RUNNER~1).
const CITE_RE = /((?:[\w.\-/\\]|(?<=[\w.-])~)+\.\w+):(\d+)(?:[-–—](\d+))?/g;
const QUOTE_RE = /`([^`]+)`|"([^"]+)"|“([^”]+)”/;
const squash = (text) => String(text).replace(/\s+/g, ' ').trim();

// Backticks are markdown markup, not text: a quote that drops or adds them still matches.
const quoteFound = (span, quote) => span.replace(/`/g, '').includes(quote.replace(/`/g, ''));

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
      let quote = q ? squash(q[1] ?? q[2] ?? q[3]) : '';
      // Nothing left without backticks would match any span, so it counts as no quote.
      if (squash(quote.replace(/`/g, '')) === '') quote = '';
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

// The share of a total, as a percentage with one decimal ("0.0%" when the total is 0).
const pct = (part, total) => `${total > 0 ? ((part / total) * 100).toFixed(1) : '0.0'}%`;

// "kind count" pairs, the most frequent first.
const kindCounts = (byKind) => Object.entries(byKind).sort((a, b) => b[1] - a[1]).map(([kind, n]) => `${kind}: ${n}`).join(', ');

// files: { name: { size, read() } } (the snapshot), roles: the role set of the run, seatTexts: { role: Phase 1 text }.
// snapshotOk: true when the bytes read match the Phase 1 snapshot, false when they changed, null when the run recorded no hash (unknown).
// changed: the changed files of the run (a diff base), or null when the run has none: then the numbers are over the whole target only.
// The result is numbers only. It says which files and bytes seats cited; it never says that anything was reviewed.
export async function buildCoverage({ files, roles, seatTexts = {}, snapshotOk = null, changed = null }) {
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
  const rejectedByKind = {};
  const covered = new Map(roles.map((role) => [role, new Set()]));
  const byFile = new Map();
  const checkedByFile = new Map();
  const roleRanges = {};
  const roleChecked = {};
  const addRange = (map, file, range) => map.set(file, [...(map.get(file) ?? []), range]);
  for (const role of roles) {
    roleRanges[role] = new Map();
    roleChecked[role] = new Map();
    // quotesMatched, quotesMismatched, quoteTooLong and unquoted count only citations that resolve to a span.
    perRole[role] = { cited: 0, accepted: 0, rejected: 0, unchecked: 0, files: 0, quoteChecked: 0, quotesMatched: 0, quotesMismatched: 0, unquoted: 0, quoteTooLong: 0 };
    spans[role] = [];
    for (const c of parseCitations(seatTexts[role] ?? '')) {
      perRole[role].cited += 1;
      const reject = (kind, reason = kind) => {
        perRole[role].rejected += 1;
        rejectedTotal += 1;
        rejectedByKind[kind] = (rejectedByKind[kind] ?? 0) + 1;
        if (rejected.length < KEEP.rejected) rejected.push({ role, file: c.file, startLine: c.startLine, endLine: c.endLine, reason, ...(c.quote ? { quote: c.quote.slice(0, QUOTE_MAX) } : {}) });
      };
      // A seat may cite a path relative to a subfolder: it counts when exactly one snapshot name ends with it.
      const matches = Object.hasOwn(files, c.file) ? [c.file] : names.filter((n) => n.endsWith(`/${c.file}`));
      if (matches.length === 0) { reject('file is not in the snapshot'); continue; }
      if (matches.length > 1) { reject('file name matches several files in the snapshot', `file name matches ${matches.length} files in the snapshot`); continue; }
      const [name] = matches;
      if (c.startLine < 1 || c.endLine < c.startLine) { reject('line range is not valid'); continue; }
      const { buf, starts } = await load(name);
      if (c.endLine > starts.length) { reject('line range is past the end of the file', `line range is past the end of the file (${starts.length} lines)`); continue; }
      const { byteStart, byteEnd } = byteRange(buf, starts, c.startLine, c.endLine);
      let quoteChecked = null;
      if (c.quote !== null && c.quote.length <= QUOTE_MAX) {
        if (!quoteFound(squash(buf.subarray(byteStart, byteEnd).toString('utf8')), c.quote)) { perRole[role].quotesMismatched += 1; reject('quote does not match', `quote does not match the bytes at ${name}:${c.startLine}${c.endLine === c.startLine ? '' : `-${c.endLine}`}`); continue; }
        quoteChecked = true;
        perRole[role].quotesMatched += 1;
      } else if (c.quote !== null) {
        quoteChecked = false;
        perRole[role].unchecked += 1;
        perRole[role].quoteTooLong += 1;
      } else {
        perRole[role].unquoted += 1;
      }
      perRole[role].accepted += 1;
      covered.get(role).add(name);
      addRange(byFile, name, [byteStart, byteEnd]);
      addRange(roleRanges[role], name, [byteStart, byteEnd]);
      if (quoteChecked === true) {
        perRole[role].quoteChecked += 1;
        addRange(checkedByFile, name, [byteStart, byteEnd]);
        addRange(roleChecked[role], name, [byteStart, byteEnd]);
      }
      if (spans[role].length < KEEP.spans) spans[role].push({ file: name, startLine: c.startLine, endLine: c.endLine, byteStart, byteEnd, quoteChecked });
    }
    perRole[role].files = covered.get(role).size;
  }
  const requiredCells = names.length * roles.length;
  const coveredCells = [...covered.values()].reduce((n, set) => n + set.size, 0);
  const uncovered = [];
  for (const role of roles) for (const file of names) if (!covered.get(role).has(file) && uncovered.length < KEEP.uncovered) uncovered.push({ role, file });
  const reasons = [];
  let failure = null;
  const rolesWithoutCitation = roles.filter((role) => perRole[role].accepted === 0);
  if (requiredCells === 0) {
    failure = 'VACUITY_FLOOR';
    reasons.push(`${names.length} file(s) x ${roles.length} role(s) leaves nothing to count, so there are no coverage numbers`);
  } else if (rolesWithoutCitation.length > 0) {
    failure = 'ROLE_NO_CITATION';
    reasons.push(`${rolesWithoutCitation.length === 1 ? 'seat' : 'seats'} ${rolesWithoutCitation.join(', ')} cited no span`);
  }
  if (snapshotOk === false) reasons.push('the target changed after Phase 1 (accepted with --accept-drift), so the spans were read from changed bytes');
  if (snapshotOk === null) reasons.push('the run recorded no snapshot hash, so it is unknown whether the bytes read are the bytes the seats saw');
  if (rejectedTotal > 0) reasons.push(`${rejectedTotal} citation(s) rejected (${kindCounts(rejectedByKind)}); they give no coverage`);
  const bytesOf = (set) => (map) => [...map.entries()].filter(([file]) => set.has(file)).reduce((n, [, ranges]) => n + unionLength(ranges), 0);
  const total = (set) => [...set].reduce((n, name) => n + files[name].size, 0);
  const all = new Set(names);
  const measure = (set) => {
    const sum = bytesOf(set);
    return {
      files: set.size, bytes: { total: total(set), covered: sum(byFile), quoteChecked: sum(checkedByFile) },
      perRole: Object.fromEntries(roles.map((role) => [role, {
        filesCited: [...covered.get(role)].filter((f) => set.has(f)).length,
        bytesCited: sum(roleRanges[role]), bytesQuoteChecked: sum(roleChecked[role]),
      }])),
    };
  };
  const whole = measure(all);
  let diff = null;
  if (Array.isArray(changed)) {
    const inSnapshot = new Set(changed.filter((name) => Object.hasOwn(files, name)));
    diff = { ...measure(inSnapshot), listed: new Set(changed).size, notInSnapshot: [...new Set(changed)].filter((name) => !Object.hasOwn(files, name)).slice(0, KEEP.uncovered) };
  }
  const quotes = Object.fromEntries(['quotesMatched', 'quotesMismatched', 'unquoted', 'quoteTooLong'].map((k) => [k, roles.reduce((n, role) => n + perRole[role][k], 0)]));
  const status = requiredCells === 0 || coveredCells === 0 ? 'UNKNOWN' : 'NUMBERS';
  return {
    version: 2, status, verdict: status, failure, reasons, roles, files: names.length, requiredCells, coveredCells, floor: requiredCells,
    scope: diff ? 'changed files and whole target' : 'whole target', diff,
    bytes: whole.bytes, quotes, filesCitedByRole: Object.fromEntries(roles.map((role) => [role, whole.perRole[role].filesCited])),
    perRole: Object.fromEntries(roles.map((role) => [role, { ...perRole[role], bytesCited: whole.perRole[role].bytesCited, bytesQuoteChecked: whole.perRole[role].bytesQuoteChecked }])),
    rolesWithoutCitation, plannerFailure: rolesWithoutCitation, rejected, rejectedTotal, rejectedByKind, spans, uncovered, snapshotMatches: snapshotOk,
  };
}

// The numbers of one scope as text: files cited per role (x/y), bytes cited, quote counts if given, bytes of citations whose quote matched.
function numbersText(roles, filesTotal, byRole, bytes, counts = '') {
  const cited = roles.map((role) => `${role} ${byRole[role]?.filesCited ?? 0}/${filesTotal}`).join(', ');
  return `files cited ${cited}; bytes cited ${bytes.covered} of ${bytes.total} (${pct(bytes.covered, bytes.total)}); ${counts}bytes in citations whose quote matched ${bytes.quoteChecked ?? 0} (${pct(bytes.quoteChecked ?? 0, bytes.total)})`;
}

function quotesText(q) {
  if (!q) return 'quote counts not recorded; ';
  return `quotes matched ${q.quotesMatched} of ${q.quotesMatched + q.quotesMismatched + q.quoteTooLong} quoted citations (${q.unquoted} unquoted, ${q.quoteTooLong} too long); `;
}

// What the manifest and the report carry: the numbers and one line. A ledger of an older run (version 1) is shown by its numbers only.
export function summarizeCoverage(doc) {
  if (doc === null || typeof doc !== 'object') return null;
  const roles = Array.isArray(doc.roles) ? doc.roles : [];
  const bytes = { total: doc.bytes?.total ?? 0, covered: doc.bytes?.covered ?? 0, quoteChecked: doc.bytes?.quoteChecked ?? null };
  const legacy = doc.version !== 2;
  const byRole = doc.version === 2 ? Object.fromEntries(roles.map((role) => [role, { filesCited: doc.filesCitedByRole?.[role] ?? 0 }])) : Object.fromEntries(roles.map((role) => [role, { filesCited: doc.perRole?.[role]?.files ?? 0 }]));
  const snapshot = doc.snapshotMatches === true ? 'matches' : doc.snapshotMatches === false ? 'changed' : 'unknown';
  const whole = legacy
    ? `files cited ${roles.map((role) => `${role} ${byRole[role].filesCited}/${doc.files ?? 0}`).join(', ')}; bytes cited ${bytes.covered} of ${bytes.total} (${pct(bytes.covered, bytes.total)}); quote-checked not recorded`
    : numbersText(roles, doc.files ?? 0, byRole, bytes, quotesText(doc.quotes));
  const diff = doc.diff && typeof doc.diff === 'object'
    ? `changed files (${doc.diff.files} in snapshot): ${numbersText(roles, doc.diff.files, doc.diff.perRole ?? {}, { total: doc.diff.bytes?.total ?? 0, covered: doc.diff.bytes?.covered ?? 0, quoteChecked: doc.diff.bytes?.quoteChecked ?? 0 })}`
    : 'changed-file scope not available (whole target)';
  const kinds = doc.rejectedByKind ? ` (${kindCounts(doc.rejectedByKind)})` : '';
  const rejected = doc.rejectedTotal > 0 ? `; ${doc.rejectedTotal} citation(s) rejected${kinds}` : '';
  const failureText = doc.failure ? `; ${doc.failure}: ${(doc.reasons ?? [])[0] ?? ''}` : '';
  const status = doc.verdict === 'UNKNOWN' ? 'UNKNOWN' : 'NUMBERS';
  return {
    status, verdict: status, legacy_verdict: legacy ? doc.verdict : null, failure: doc.failure ?? null, files: doc.files, roles, requiredCells: doc.requiredCells, coveredCells: doc.coveredCells,
    bytesTotal: bytes.total, bytesCovered: bytes.covered, bytesQuoteChecked: bytes.quoteChecked, filesCitedByRole: Object.fromEntries(roles.map((role) => [role, byRole[role].filesCited])),
    snapshot, scope: doc.diff ? 'changed files and whole target' : 'whole target', diff: doc.diff ?? null,
    rejected: doc.rejectedTotal ?? 0, plannerFailure: doc.rolesWithoutCitation ?? doc.plannerFailure ?? [], reasons: doc.reasons ?? [],
    line: `coverage numbers, not a review verdict. Whole target: ${whole}; snapshot ${snapshot}; ${diff}${rejected}${failureText}`,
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

// The changed files of a run with a diff base: <run-dir>/changed-files.json (a list of paths, or { files: [...] }) or fingerprint.changedFiles of run.json; null when the run has none.
export async function changedFilesOf(desc) {
  let list = desc.fingerprint?.changedFiles;
  if (!Array.isArray(list)) {
    try {
      const doc = JSON.parse((await fs.readFile(path.join(desc.runDir, 'changed-files.json'), 'utf8')).replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), ''));
      list = Array.isArray(doc) ? doc : doc?.files;
    } catch {
      return null;
    }
  }
  return Array.isArray(list) ? list.filter((n) => typeof n === 'string').map((n) => n.replace(/\\/g, '/').replace(/^\.\//, '')) : null;
}

export const coverageRoles = (auth) => (Array.isArray(auth?.roles) && auth.roles.length > 0 ? auth.roles : DEFAULT_ROLES);

// Computes the ledger of a run and writes phase3/coverage.json (replaced on each call; the result is a pure function of the run folder).
export async function writeCoverage(desc, { auth = null, snapshotOk = null } = {}) {
  const roles = coverageRoles(auth);
  let doc;
  try {
    doc = await buildCoverage({ files: await snapshotFiles(desc), roles, seatTexts: await seatTextsOf(desc.runDir, roles), snapshotOk, changed: await changedFilesOf(desc) });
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
  await renameRetry(temp, file);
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
