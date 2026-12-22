#!/usr/bin/env node
// Blueprint requirement-to-step trace (no model). Checks structure only: every requirement has a step, every step serves a requirement.
// With a design it also checks each numbered "Proposed change" item is cited; whether a requirement keeps its meaning is the reviewers' job.
import { readFileSync, writeFileSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { readLines, readTables, readSections } from './plan-check.mjs';
import { isMainModule } from './path-utils.mjs';

export const TRACE_VERSION = 1;
// writeFileSync follows a link planted at the output name, so refuse one; a missing file is fine.
const refuseLink = (file) => { if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${file} is a link; refusing to write through it`); };
const ID_RE = /^R\d+$/;
const PLACEHOLDER_RE = /^(?:<[^>]*>|tbd|todo|\.\.\.|\?+|none|n\/a|-)?$/i;
const lower = (s) => String(s ?? '').toLowerCase().replace(/[*_`]/g, '').trim();
const sha = (text) => createHash('sha256').update(text).digest('hex');
const err = (problems, code, message, extra = {}) => problems.push({ severity: 'error', code, message, ...extra });
const note = (problems, code, message, extra = {}) => problems.push({ severity: 'note', code, message, ...extra });
const column = (header, re) => header.findIndex((h) => re.test(lower(h)));
const cellAt = (row, i) => (i < 0 ? '' : (row.cells[i] ?? '').trim());
const sectionTable = (sections, tables, name) => {
  const sec = sections.find((s) => s.key === name || s.key.startsWith(`${name} `));
  if (!sec) return { sec: null, table: null };
  return { sec, table: tables.find((t) => t.line > sec.line && t.line <= sec.end) ?? null };
};

const baseName = (p) => String(p).split(/[\\/]/).pop();

// Source spans look like "file.md:12" or "file.md:12-14".
const SPAN_RE = /:(\d+)(?:\s*-\s*(\d+))?\s*$/;

// The numbered list under the design's "Proposed change" heading (null when there is none): one obligation per item.
export function designObligations(designText) {
  return scanDesign(designText).obligations;
}

// Fence state runs from the top of the document: it opens on 3+ backticks or tildes (0-3 spaces in) and closes on the same character, at least as long.
function scanDesign(designText) {
  const lines = String(designText).replace(/^\uFEFF/, '').split(/\r?\n/);
  const errors = [];
  const live = [];
  let fence = null;
  let hiddenHeading = false;
  for (let i = 0; i < lines.length; i++) {
    let run = null;
    if (fence === null) {
      run = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i]);
      if (run) { fence = { ch: run[1][0], len: run[1].length, line: i + 1 }; hiddenHeading = false; }
      live.push(run === null);
      continue;
    }
    live.push(false);
    run = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[i]);
    if (run && run[1][0] === fence.ch && run[1].length >= fence.len) fence = null;
    else if (PROPOSED_RE.test(lines[i].trim())) hiddenHeading = true;
  }
  const heads = lines.flatMap((l, i) => (live[i] && PROPOSED_RE.test(l.trim()) ? [i] : []));
  if (fence !== null && (heads.length > 0 || hiddenHeading)) errors.push({ code: 'design-fence-unclosed', line: fence.line, message: `the design has a code fence opened at line ${fence.line} that is never closed: close it, so the "Proposed change" list is read correctly` });
  if (heads.length > 1) {
    errors.push({ code: 'design-obligations-ambiguous', line: heads[1] + 1, message: `the design has ${heads.length} "Proposed change" headings (lines ${heads.map((i) => i + 1).join(', ')}): keep one, so the list that must be covered is clear` });
    return { obligations: null, errors };
  }
  if (heads.length === 0) return { obligations: null, errors };
  const start = heads[0];
  const level = /^#+/.exec(lines[start].trim())[0].length;
  const out = [];
  let highest = 0;
  for (let i = start + 1; i < lines.length; i++) {
    if (!live[i]) continue;
    const head = /^(#{1,6})\s/.exec(lines[i]);
    if (head && head[1].length <= level) break;
    const m = /^(\d+)\.\s+\S/.exec(lines[i]);
    if (m) { out.push({ n: Number(m[1]), line: i + 1, requirements: [] }); highest = Math.max(highest, Number(m[1])); continue; }
    const indented = /^ {1,3}(\d+)\.\s+\S/.exec(lines[i]);
    if (indented && Number(indented[1]) === highest + 1) errors.push({ code: 'design-obligation-indented', line: i + 1, message: `design line ${i + 1}: item ${indented[1]} is indented; it may be a top-level obligation. Remove the indent, or indent a sub-item under its parent` });
  }
  return { obligations: out.length > 0 ? out : null, errors };
}
const PROPOSED_RE = /^#{1,6}\s+proposed changes?\s*$/i;

// "obligations 1, 2 and 3" in a requirement's text names the obligations one broad source span may cover.
const namedObligations = (text) => [...String(text).matchAll(/\bobligations?\s+(\d+(?:\s*(?:,|&|\band\b)\s*\d+)*)/gi)].flatMap((m) => m[1].match(/\d+/g).map(Number));

// Every numbered design obligation needs a requirement citing it alone, or naming it; a broad span alone covers nothing.
function traceObligations(result, designText, problems) {
  const { obligations, errors } = scanDesign(designText);
  for (const e of errors) err(problems, e.code, e.message, { line: e.line });
  if (obligations === null) {
    if (errors.length === 0) note(problems, 'design-obligations-unchecked', 'the design has no numbered list under a "Proposed change" heading: requirement completeness was not checked');
    return;
  }
  if (new Set(obligations.map((o) => o.n)).size !== obligations.length) {
    note(problems, 'design-obligations-unchecked', 'the numbers of the design\'s "Proposed change" list repeat (number them 1, 2, 3, ... once): requirement completeness was not checked', { reason: 'repeat' });
    return;
  }
  result.obligations = obligations;
  const known = new Set(obligations.map((o) => o.n));
  for (const q of result.requirements) {
    const unknown = [...new Set(namedObligations(q.text))].filter((n) => !known.has(n));
    if (unknown.length > 0) err(problems, 'req-names-unknown-obligation', `requirement ${q.id}: names obligation ${unknown.join(', ')}, which the design's "Proposed change" list does not have (it has ${obligations.map((o) => o.n).join(', ')})`, { requirement: q.id, line: q.line });
  }
  for (const q of result.requirements) {
    const m = SPAN_RE.exec(q.source);
    if (!m) continue;
    const inside = obligations.filter((o) => o.line >= Number(m[1]) && o.line <= Number(m[2] ?? m[1]));
    if (inside.length === 1) { inside[0].requirements.push(q.id); continue; }
    if (inside.length === 0) continue;
    const named = new Set(namedObligations(q.text));
    if (inside.every((o) => named.has(o.n))) for (const o of inside) o.requirements.push(q.id);
    else err(problems, 'req-span-several-obligations', `requirement ${q.id}: source "${q.source}" spans obligations ${inside.map((o) => o.n).join(', ')}; cite one obligation, or name each one it covers in the requirement ("obligations ${inside.map((o) => o.n).join(', ')}")`, { requirement: q.id, line: q.line });
  }
  for (const o of obligations) {
    if (o.requirements.length === 0) err(problems, 'design-obligation-uncovered', `design obligation ${o.n} (design line ${o.line}) is cited by no requirement`, { obligation: o.n, line: o.line });
  }
}

export function traceBlueprint(text, opts = {}) {
  const problems = [];
  const lines = readLines(text);
  const tables = readTables(lines);
  const sections = readSections(lines);
  const design = typeof opts.designText === 'string'
    ? { file: opts.designFile ?? null, sha256: sha(opts.designText), lines: opts.designText.replace(/\r?\n$/, '').split(/\r?\n/).length }
    : null;
  const result = { tool: 'blueprint-trace', version: TRACE_VERSION, file: opts.file ?? null, planDigest: sha(String(text)), structureOnly: true, design, obligations: null, requirements: [], steps: [], problems, ok: false };

  const req = sectionTable(sections, tables, 'requirements');
  if (!req.sec) err(problems, 'requirements-section-missing', 'the plan has no "Requirements" section');
  else if (!req.table) err(problems, 'requirements-table-missing', 'the Requirements section has no table (Id, Requirement, Source)', { line: req.sec.line });
  const reqIds = new Set();
  if (req.sec) {
    const inSec = tables.filter((t) => t.line > req.sec.line && t.line <= req.sec.end);
    if (inSec.length > 1) err(problems, 'requirements-table-multiple', 'the Requirements section holds more than one table; put every requirement in one table', { line: inSec[1].line });
    const tableLines = new Set(inSec.flatMap((t) => [t.line, t.sepLine, ...t.rows.map((r) => r.line)]));
    const prose = req.sec.body.filter((l) => !l.inFence && !tableLines.has(l.n)).map((l) => l.text).join('\n').replace(/<!--[\s\S]*?-->/g, '');
    const stray = [...new Set(prose.match(/\bR\d+\b/gi) ?? [])];
    if (stray.length > 0) err(problems, 'requirements-id-outside-table', `the Requirements section mentions ${stray.join(', ')} outside its table; every requirement id belongs in the table`, { line: req.sec.line });
  }
  if (req.table && req.table.rows.length === 0) err(problems, 'requirements-empty', 'the Requirements table has no rows', { line: req.table.line });
  if (req.table) {
    const ci = { id: column(req.table.header, /^(?:requirement )?id$/), text: column(req.table.header, /^requirement$|^text$|^description$/), source: column(req.table.header, /^source/) };
    for (const [k, v] of Object.entries(ci)) if (v < 0) err(problems, 'requirements-column-missing', `Requirements table has no "${k === 'id' ? 'Id' : k === 'text' ? 'Requirement' : 'Source'}" column`, { line: req.table.line });
    for (const row of req.table.rows) {
      const id = cellAt(row, ci.id).toUpperCase();
      const entry = { id, text: cellAt(row, ci.text), source: cellAt(row, ci.source), steps: [], line: row.line };
      if (!ID_RE.test(id)) { err(problems, 'req-id-invalid', `requirement id "${cellAt(row, ci.id)}" must look like R1, R2, ...`, { line: row.line }); continue; }
      if (reqIds.has(id)) { err(problems, 'req-id-duplicate', `requirement id ${id} appears twice`, { requirement: id, line: row.line }); continue; }
      reqIds.add(id);
      if (PLACEHOLDER_RE.test(entry.text)) err(problems, 'req-text-missing', `requirement ${id} has no text`, { requirement: id, line: row.line });
      if (PLACEHOLDER_RE.test(entry.source)) err(problems, 'req-source-missing', `requirement ${id} has no source span in the design`, { requirement: id, line: row.line });
      else if (design) {
        const m = SPAN_RE.exec(entry.source);
        const spanFile = m ? entry.source.slice(0, m.index).trim() : '';
        if (!m) err(problems, 'req-source-span', `requirement ${id}: source "${entry.source}" must end in :line or :start-end of the design`, { requirement: id, line: row.line });
        else if (design.file && baseName(spanFile).toLowerCase() !== baseName(design.file).toLowerCase()) err(problems, 'req-source-file', `requirement ${id}: source "${entry.source}" names "${spanFile}", not the design file ${baseName(design.file)}`, { requirement: id, line: row.line });
        else if (Number(m[1]) < 1 || Number(m[2] ?? m[1]) < Number(m[1]) || Number(m[2] ?? m[1]) > design.lines) err(problems, 'req-source-range', `requirement ${id}: source "${entry.source}" is outside the design (${design.lines} lines)`, { requirement: id, line: row.line });
      }
      result.requirements.push(entry);
    }
  }

  const stepsSec = sections.find((s) => s.key === 'steps' || s.key.startsWith('steps '));
  const stepsTable = stepsSec ? tables.find((t) => t.line > stepsSec.line && t.line <= stepsSec.end) : null;
  const stepsInSec = stepsSec ? tables.filter((t) => t.line > stepsSec.line && t.line <= stepsSec.end) : [];
  if (stepsInSec.length > 1) err(problems, 'steps-table-multiple', 'the Steps section holds more than one table; put every step in one table', { line: stepsInSec[1].line });
  if (!stepsTable) err(problems, 'steps-table-missing', 'the plan has no table under "Steps"; nothing can be traced');
  else {
    const idCol = column(stepsTable.header, /^(?:step )?id$/);
    const servesCol = column(stepsTable.header, /^serves$/);
    if (idCol < 0) err(problems, 'steps-column-missing', 'Steps table has no "Id" column', { line: stepsTable.line });
    if (servesCol < 0) err(problems, 'serves-column-missing', 'Steps table has no "Serves" column (the requirement ids each step serves)', { line: stepsTable.line });
    const seen = new Set();
    if (idCol >= 0 && servesCol >= 0) {
      for (const row of stepsTable.rows) {
        const id = cellAt(row, idCol);
        if (PLACEHOLDER_RE.test(id)) continue;
        if (seen.has(id.toLowerCase())) { err(problems, 'step-id-duplicate', `step id "${id}" appears twice (ids are not case-sensitive)`, { step: id, line: row.line }); continue; }
        seen.add(id.toLowerCase());
        const raw = cellAt(row, servesCol);
        const serves = PLACEHOLDER_RE.test(raw) || /^<.*>$/.test(raw) ? [] : raw.split(/[,;/]|\band\b|\s+/i).map((t) => t.trim().toUpperCase()).filter(Boolean);
        result.steps.push({ id, serves: [...new Set(serves.filter((t) => reqIds.has(t)))], line: row.line });
        if (serves.length === 0) err(problems, 'step-serves-empty', `step ${id} serves no requirement`, { step: id, line: row.line });
        for (const token of serves) if (!reqIds.has(token)) err(problems, 'serves-unknown-id', `step ${id}: "${token}" is not a requirement id in the Requirements table`, { step: id, token, line: row.line });
      }
    }
  }

  for (const q of result.requirements) {
    q.steps = result.steps.filter((s) => s.serves.includes(q.id)).map((s) => s.id);
    if (stepsTable && q.steps.length === 0) err(problems, 'req-uncovered', `requirement ${q.id} has no step`, { requirement: q.id, line: q.line });
  }
  if (design) traceObligations(result, opts.designText, problems);
  result.ok = !problems.some((p) => p.severity === 'error');
  return result;
}

const REASON_RE = /^\s*(?:[-*+]\s*)?(R\d+)\s*:\s*(\S.*)$/i;
const squash = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// Earlier and later trace of the same plan: ids stay stable; a removed or changed requirement needs a reason line "R3: <reason>".
export function compareToPrevious(before, after, reasonsText = '') {
  const reasons = new Set(readLines(reasonsText).filter((l) => !l.inFence).map((l) => REASON_RE.exec(l.text)).filter(Boolean).map((m) => m[1].toUpperCase()));
  const out = [];
  const now = new Map(after.requirements.map((q) => [q.id, q]));
  for (const old of before.requirements) {
    const cur = now.get(old.id);
    if (!cur) { if (!reasons.has(old.id)) err(out, 'req-removed', `requirement ${old.id} was removed and questions.md gives no reason ("${old.id}: <reason>")`, { requirement: old.id }); continue; }
    if (squash(cur.text) !== squash(old.text) && !reasons.has(old.id)) err(out, 'req-changed', `requirement ${old.id} changed its text and questions.md gives no reason ("${old.id}: <reason>")`, { requirement: old.id });
  }
  const had = new Set(before.requirements.map((q) => q.id));
  for (const q of after.requirements) if (!had.has(q.id)) note(out, 'req-added', `requirement ${q.id} is new`, { requirement: q.id });
  return out;
}

export function formatText(r) {
  const errors = r.problems.filter((p) => p.severity === 'error');
  const out = [`blueprint-trace: ${r.file ?? '(stdin)'} requirements=${r.requirements.length} steps=${r.steps.length} errors=${errors.length}`];
  out.push('blueprint-trace checks structure only; it cannot see a requirement the design does not number, never checks that a requirement keeps its meaning, and it gives no headline.');
  if (r.design) out.push(`design: ${r.design.file ?? '(text)'} sha256 ${r.design.sha256} (${r.design.lines} lines)`);
  for (const p of r.problems) out.push(`${p.severity.toUpperCase()} [${p.code}]${p.line ? ` line ${p.line}` : ''}: ${p.message}`);
  for (const q of r.requirements) out.push(`  ${q.id} -> ${q.steps.length ? q.steps.join(', ') : '(no step)'}`);
  return `${out.join('\n')}\n`;
}

export const HELP = `usage: node blueprint-trace.mjs <plan.md> [--design <file>] [--previous <earlier plan.md> [--reasons <questions.md>]] [--json <file|->] [--text <file>] [--quiet]
Traces the plan's Requirements table to the Serves column of its Steps table, both ways. No model call. Structure only.
  --design    the approved design: source spans must fall inside it; its sha256 is recorded
  --previous  the plan before a revision: ids must stay stable (a removed or changed requirement needs "R<n>: <reason>" in --reasons)
exit codes: 0 clean, 1 one or more errors, 2 usage error or unreadable file
`;

export function runCli(argv) {
  const opts = { quiet: false };
  let file;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') return { code: 0, out: HELP, err: '' };
    if (a === '--quiet') opts.quiet = true;
    else if (['--design', '--previous', '--reasons', '--json', '--text'].includes(a)) {
      if (argv[i + 1] === undefined) return { code: 2, out: '', err: `blueprint-trace: ${a} needs a value\n${HELP}` };
      opts[a.slice(2)] = argv[++i];
    } else if (a.startsWith('--')) return { code: 2, out: '', err: `blueprint-trace: unknown option ${a}\n${HELP}` };
    else if (file === undefined) file = a;
    else return { code: 2, out: '', err: `blueprint-trace: only one plan file\n${HELP}` };
  }
  if (!file) return { code: 2, out: '', err: `blueprint-trace: plan file required\n${HELP}` };
  if (opts.reasons && !opts.previous) return { code: 2, out: '', err: `blueprint-trace: --reasons needs --previous\n${HELP}` };
  const read = (f) => { try { return readFileSync(f, 'utf8'); } catch (e) { throw new Error(`cannot read ${f}: ${e.message}`); } };
  let result;
  try {
    const designText = opts.design ? read(opts.design) : undefined;
    result = traceBlueprint(read(file), { file, designText, designFile: opts.design });
    if (opts.previous) {
      const before = traceBlueprint(read(opts.previous), { file: opts.previous });
      result.problems.push(...compareToPrevious(before, result, opts.reasons ? read(opts.reasons) : ''));
      result.ok = !result.problems.some((p) => p.severity === 'error');
    }
  } catch (e) { return { code: 2, out: '', err: `blueprint-trace: ${e.message}\n` }; }
  const json = `${JSON.stringify(result, null, 2)}\n`;
  const textOut = formatText(result);
  let out = opts.quiet ? '' : textOut;
  try {
    if (opts.json === '-') out = json;
    else if (opts.json) { refuseLink(opts.json); writeFileSync(opts.json, json); }
    if (opts.text) { refuseLink(opts.text); writeFileSync(opts.text, textOut); }
  } catch (e) { return { code: 2, out: '', err: `blueprint-trace: cannot write output: ${e.message}\n` }; }
  return { code: result.ok ? 0 : 1, out, err: '' };
}

if (isMainModule(import.meta.url)) {
  const { code, out, err: e } = runCli(process.argv.slice(2));
  process.stdout.write(out);
  process.stderr.write(e);
  process.exitCode = code;
}
