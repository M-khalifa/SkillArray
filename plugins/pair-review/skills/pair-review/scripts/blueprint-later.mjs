// Blueprint later commands (no model call): discover, diagram, compare, freeze. Called from blueprint.mjs.
// freeze only records a human's approval of an exact plan digest; it never approves anything itself.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readLines, readTables, readSections } from './plan-check.mjs';
import { traceBlueprint } from './blueprint-trace.mjs';

export class LaterUsageError extends Error {}

const sha = (data) => createHash('sha256').update(data).digest('hex');
const lower = (s) => String(s ?? '').toLowerCase().replace(/[*_`]/g, '').trim();
const MAX_FILE_BYTES = 1024 * 1024;
const PATH_EXT = /\.(?:m?js|cjs|jsx|tsx?|py|md|json|ya?ml|txt|cs|java|go|rs|sh|ps1|html?|css|toml|cfg|ini|sql|xml|csv|lock)$/i;

async function readText(file, label) {
  try { return await fs.readFile(path.resolve(file), 'utf8'); } catch (e) { throw new LaterUsageError(`cannot read ${label} ${file}: ${e.message}`); }
}

// writeFile and appendFile follow a link planted at the output name, so refuse one; a missing file is fine.
export async function refuseLink(file) {
  const st = await fs.lstat(file).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
  if (st?.isSymbolicLink()) throw new LaterUsageError(`${file} is a link; refusing to write through it`);
}

// Writes each file once; an existing file is never replaced.
async function writeOnce(files) {
  for (const [file] of files) {
    if (await fs.stat(file).then(() => true, () => false)) throw new LaterUsageError(`refusing to overwrite ${file}; choose another --out`);
  }
  for (const [file, text] of files) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    try { await fs.writeFile(file, text, { encoding: 'utf8', flag: 'wx' }); } catch (e) {
      if (e.code === 'EEXIST') throw new LaterUsageError(`refusing to overwrite ${file}; choose another --out`);
      throw e;
    }
  }
}
const jsonSibling = (file) => (/\.md$/i.test(file) ? file.replace(/\.md$/i, '.json') : `${file}.json`);

// ---- discover ----
async function listRepoFiles(repo) {
  try {
    const raw = execFileSync('git', ['-C', repo, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024, windowsHide: true });
    const names = raw.toString('utf8').split('\0').filter(Boolean);
    const present = [];
    for (const n of names) if (await fs.stat(path.join(repo, n)).then((s) => s.isFile(), () => false)) present.push(n);
    return { files: present.sort(), source: 'git ls-files' };
  } catch { /* not a git repository: walk */ }
  const files = [];
  const walk = async (dir, rel) => {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path.join(dir, e.name), r);
      else if (e.isFile()) files.push(r);
    }
  };
  await walk(repo, '');
  return { files: files.sort(), source: 'folder walk' };
}

function designNames(text) {
  const paths = new Map();
  const symbols = new Map();
  const fresh = new Map();
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    let s = m[1].trim();
    if (s === '' || /\s/.test(s) || s.startsWith('-')) continue;
    const isNew = /^NEW:/i.test(s) || /^\s*\(new\)/i.test(text.slice(m.index + m[0].length));
    s = s.replace(/^NEW:/i, '').replace(/:\d+(?:-\d+)?$/, '').replace(/\(\)$/, '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (s === '') continue;
    if (s.includes('/') || PATH_EXT.test(s)) (isNew ? fresh : paths).set(s, true);
    else if (!isNew && /^[A-Za-z_$][\w$.:-]{2,}$/.test(s)) symbols.set(s, true);
  }
  return { paths: [...paths.keys()], symbols: [...symbols.keys()], fresh: [...fresh.keys()] };
}

export async function discover(opts) {
  const repo = path.resolve(opts.repo);
  if (!(await fs.stat(repo).then((s) => s.isDirectory(), () => false))) throw new LaterUsageError(`--repo ${opts.repo} is not a folder`);
  const designText = await readText(opts.design, '--design');
  const out = path.resolve(opts.out);
  const { files, source } = await listRepoFiles(repo);
  const set = new Set(files);
  const names = designNames(designText);
  const pathRows = names.paths.map((p) => {
    if (/<[^<>]+>/.test(p)) return { name: p, kind: 'path', status: 'placeholder (not checked)' };
    const dir = p.replace(/\/$/, '');
    if (set.has(dir) || files.some((f) => f.startsWith(`${dir}/`))) return { name: p, kind: 'path', status: 'found' };
    const matches = files.filter((f) => f.endsWith(`/${dir}`));
    if (matches.length === 1) return { name: p, kind: 'path', status: 'found', file: matches[0] };
    if (matches.length > 1) return { name: p, kind: 'path', status: 'ambiguous', file: matches.join(', '), matches };
    return { name: p, kind: 'path', status: 'MISSING' };
  });
  const hits = new Map(names.symbols.map((s) => [s, []]));
  const symRe = new Map(names.symbols.map((s) => [s, new RegExp(`(?<![\\w$])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])`)]));
  for (const f of files) {
    if (symRe.size === 0) break;
    const buf = await fs.readFile(path.join(repo, f)).catch(() => null);
    if (buf === null || buf.length > MAX_FILE_BYTES || buf.includes(0)) continue;
    const text = buf.toString('utf8');
    for (const [sym, re] of symRe) if (re.test(text)) hits.get(sym).push(f);
  }
  const isDoc = (f) => /\.(?:md|txt|rst)$/i.test(f);
  const symRows = names.symbols.map((s) => {
    const all = hits.get(s);
    const ordered = [...all.filter((f) => !isDoc(f)), ...all.filter(isDoc)];
    return { name: s, kind: 'symbol', status: ordered.length ? 'found' : 'MISSING', file: ordered.length ? ordered.slice(0, 4).join(', ') + (ordered.length > 4 ? ` and ${ordered.length - 4} more` : '') : null, first: ordered[0] ?? null };
  });
  const newRows = names.fresh.map((p) => ({ name: p, kind: 'path', status: set.has(p) ? 'new path already exists' : 'new', }));
  const rows = [...pathRows, ...symRows, ...newRows];
  const missing = rows.filter((r) => r.status === 'MISSING');
  const ambiguous = rows.filter((r) => r.status === 'ambiguous');
  const doc = { tool: 'blueprint-discover', version: 1, modelCall: false, repo, design: path.resolve(opts.design), designSha256: sha(designText), source, fileCount: files.length, found: rows.filter((r) => r.status === 'found').map((r) => ({ name: r.name, kind: r.kind, file: r.first ?? r.file ?? null })), missing: missing.map((r) => ({ name: r.name, kind: r.kind })), ambiguous: ambiguous.map((r) => ({ name: r.name, matches: r.matches })), placeholders: rows.filter((r) => r.status.startsWith('placeholder')).map((r) => r.name), new: newRows.map((r) => r.name) };
  const md = [
    '# Grounding report', '',
    `Design: ${doc.design} (sha256 ${doc.designSha256})`, `Repository: ${repo} (${files.length} files, listed with ${source})`,
    'Exact string and path match only, no model. A name in the design that is not in backticks is not checked. "found" means the text exists, not that it means what the design says. A file name that exists in several folders is "ambiguous" with every match listed; a symbol lists code files before docs. Mark a file the design will create as `NEW:path` or `path` followed by (new); a name with <...> is a placeholder and is not checked.', '',
    `Found ${doc.found.length}, ambiguous ${ambiguous.length}, missing ${missing.length}, new ${newRows.length}.`, '',
    '| Name | Kind | Status | Where |', '|---|---|---|---|',
    ...rows.map((r) => `| \`${r.name}\` | ${r.kind} | ${r.status} | ${r.file ?? ''} |`), '',
  ].join('\n');
  await writeOnce([[out, md], [jsonSibling(out), `${JSON.stringify(doc, null, 2)}\n`]]);
  return { summary: `blueprint discover: found ${doc.found.length}, ambiguous ${ambiguous.length}, missing ${missing.length}, new ${newRows.length}; report ${out}\n` };
}

// ---- plan tables ----
function planTables(text) {
  const lines = readLines(text);
  const tables = readTables(lines);
  const sections = readSections(lines);
  const find = (name) => {
    const sec = sections.find((s) => s.key === name || s.key.startsWith(`${name} `));
    return sec ? tables.find((t) => t.line > sec.line && t.line <= sec.end) ?? null : null;
  };
  return { steps: find('steps'), reqs: find('requirements') };
}
const col = (header, re) => header.findIndex((h) => re.test(lower(h)));

function readSteps(text) {
  const { steps } = planTables(text);
  if (!steps) return [];
  const idC = col(steps.header, /^(?:step )?id$/);
  const nameC = col(steps.header, /^(?:step|title|action|description|name)$/);
  const depC = col(steps.header, /^(?:depends on|depends|dependencies)$/);
  const servesC = col(steps.header, /^serves$/);
  if (idC < 0) return [];
  return steps.rows.map((r) => {
    const id = (r.cells[idC] ?? '').trim();
    const deps = depC < 0 ? [] : String(r.cells[depC] ?? '').split(/[,;]|\band\b/i).map((d) => d.trim()).filter((d) => d !== '' && !/^(?:none|n\/a|-|<.*>)$/i.test(d));
    const serves = servesC < 0 ? [] : String(r.cells[servesC] ?? '').split(/[,;\s]+/).map((t) => t.trim().toUpperCase()).filter((t) => /^R\d+$/.test(t));
    const fields = steps.header.map((h, i) => [h.replace(/[*_`]/g, '').trim(), String(r.cells[i] ?? '').replace(/\s+/g, ' ').trim()]);
    return { id, title: nameC < 0 ? '' : (r.cells[nameC] ?? '').trim(), deps, serves, fields, rowSha256: sha(r.cells.map((c) => c.replace(/\s+/g, ' ').trim()).join('\u0000')) };
  }).filter((s) => s.id !== '' && !/^(?:<.*>|-|\.\.\.)$/.test(s.id));
}

// ---- diagram ----
const nodeId = (id) => `S_${String(id).replace(/[^A-Za-z0-9]/g, '_')}`;
const label = (s) => String(s).replace(/["`<>|\\[\]{}()]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);

export async function diagram(opts) {
  const text = await readText(opts.plan, '--plan');
  const steps = readSteps(text);
  if (steps.length === 0) throw new LaterUsageError(`${opts.plan} has no Steps table with ids; nothing to draw`);
  const ids = new Set(steps.map((s) => s.id));
  const unknown = [];
  const lines = ['flowchart TD'];
  for (const s of steps) lines.push(`  ${nodeId(s.id)}["${label(`${s.id}: ${s.title}`)}"]`);
  for (const s of steps) {
    for (const d of s.deps) {
      if (ids.has(d)) lines.push(`  ${nodeId(d)} --> ${nodeId(s.id)}`);
      else unknown.push(`${s.id} depends on ${d}`);
    }
  }
  const reqs = [...new Set(steps.flatMap((s) => s.serves))].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  for (const r of reqs) lines.push(`  ${r}(["${r}"])`);
  for (const s of steps) for (const r of s.serves) lines.push(`  ${r} -.-> ${nodeId(s.id)}`);
  const md = ['# Plan diagram', '', `Plan: ${path.resolve(opts.plan)} (sha256 ${sha(text)})`, 'Generated from the plan tables; solid arrows are "depends on", dotted arrows are "serves". It is not a review.', '', '```mermaid', ...lines, '```', '',
    ...(unknown.length ? ['Dependencies that name no step id (not drawn):', ...unknown.map((u) => `- ${u}`), ''] : [])].join('\n');
  await writeOnce([[path.resolve(opts.out), md]]);
  return { summary: `blueprint diagram: ${steps.length} step(s), written to ${path.resolve(opts.out)}\n` };
}

// ---- compare ----
const changedFields = (x, y) => x.fields.flatMap(([name, from], i) => (from !== (y.fields[i]?.[1] ?? '') ? [{ name, from, to: y.fields[i]?.[1] ?? '' }] : []));

export function comparePlanTexts(textA, textB, labels = ['plan A', 'plan B']) {
  const a = traceBlueprint(textA);
  const b = traceBlueprint(textB);
  for (const [t, p, label] of [[textA, a, labels[0]], [textB, b, labels[1]]]) {
    if (p.requirements.length === 0 && readSteps(t).length === 0) throw new LaterUsageError(`${label} has no Requirements or Steps table; compare needs two plans, not a design or another file`);
  }
  const squash = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const reqA = new Map(a.requirements.map((q) => [q.id, q]));
  const reqB = new Map(b.requirements.map((q) => [q.id, q]));
  const requirements = {
    added: [...reqB.keys()].filter((k) => !reqA.has(k)),
    removed: [...reqA.keys()].filter((k) => !reqB.has(k)),
    changed: [...reqB.keys()].filter((k) => reqA.has(k) && (squash(reqA.get(k).text) !== squash(reqB.get(k).text) || squash(reqA.get(k).source) !== squash(reqB.get(k).source))).map((id) => ({ id, from: reqA.get(id).text, to: reqB.get(id).text })),
  };
  const stA = new Map(readSteps(textA).map((s) => [s.id, s]));
  const stB = new Map(readSteps(textB).map((s) => [s.id, s]));
  const steps = {
    added: [...stB.keys()].filter((k) => !stA.has(k)),
    removed: [...stA.keys()].filter((k) => !stB.has(k)),
    changed: [...stB.keys()].filter((k) => stA.has(k) && stA.get(k).rowSha256 !== stB.get(k).rowSha256).map((id) => ({ id, servesFrom: stA.get(id).serves, servesTo: stB.get(id).serves, dependsFrom: stA.get(id).deps, dependsTo: stB.get(id).deps, fields: changedFields(stA.get(id), stB.get(id)) })),
  };
  const same = [requirements.added, requirements.removed, requirements.changed, steps.added, steps.removed, steps.changed].every((l) => l.length === 0);
  return { tool: 'blueprint-compare', version: 1, planA: a.planDigest, planB: b.planDigest, requirements, steps, identical: same };
}

function compareMarkdown(doc, fileA, fileB) {
  const list = (l) => (l.length ? l.map((x) => (typeof x === 'string' ? x : x.id)).join(', ') : 'none');
  const out = ['# Plan comparison', '', `A: ${fileA} (sha256 ${doc.planA})`, `B: ${fileB} (sha256 ${doc.planB})`, ''];
  if (doc.identical) out.push('no differences (by requirement table and step rows)');
  else {
    out.push(`Requirements added: ${list(doc.requirements.added)}`, `Requirements removed: ${list(doc.requirements.removed)}`, `Requirements changed: ${list(doc.requirements.changed)}`);
    out.push(`Steps added: ${list(doc.steps.added)}`, `Steps removed: ${list(doc.steps.removed)}`, `Steps changed: ${list(doc.steps.changed)}`);
    for (const c of doc.steps.changed) out.push(...(c.fields.length ? c.fields.map((f) => `- step ${c.id}: ${f.name}: "${f.from}" -> "${f.to}"`) : [`- step ${c.id}: row changed (columns differ)`]));
  }
  return `${out.join('\n')}\n`;
}

export async function comparePlans(opts) {
  const [fa, fb] = opts.plans;
  const doc = comparePlanTexts(await readText(fa, '--plan'), await readText(fb, '--plan'), [fa, fb]);
  const md = compareMarkdown(doc, path.resolve(fa), path.resolve(fb));
  if (opts.out) await writeOnce([[path.resolve(opts.out), md], [jsonSibling(path.resolve(opts.out)), `${JSON.stringify(doc, null, 2)}\n`]]);
  return { summary: opts.json ? `${JSON.stringify(doc, null, 2)}\n` : md };
}

// ---- freeze ----
const approvalsPath = (plan) => `${path.resolve(plan)}.approvals.jsonl`;
const recordHash = (rec) => { const { recordSha256, ...rest } = rec; return sha(JSON.stringify(rest)); };

async function readApprovals(plan) {
  const text = await fs.readFile(approvalsPath(plan), 'utf8').catch(() => null);
  if (text === null) return { records: [], damaged: null };
  const records = [];
  let previous = null;
  for (const [i, line] of text.split('\n').filter((l) => l.trim() !== '').entries()) {
    let rec;
    try { rec = JSON.parse(line); } catch { return { records, damaged: `record ${i + 1} is not valid JSON` }; }
    if (rec.recordSha256 !== recordHash(rec)) return { records, damaged: `record ${i + 1} does not match its own hash (edited after it was written)` };
    if ((rec.previousRecordSha256 ?? null) !== previous) return { records, damaged: `record ${i + 1} does not follow record ${i} (a record was removed or reordered)` };
    previous = rec.recordSha256;
    records.push(rec);
  }
  return { records, damaged: null };
}

function writerModelsOf(planText, flag) {
  const found = [];
  if (flag) found.push(flag);
  for (const m of planText.matchAll(/^\s*(?:\*\*)?writer(?: model)?(?:\*\*)?\s*:\s*(.+)$/gim)) found.push(...m[1].split(/[,;]/).map((x) => x.replace(/^.*\bmodel\s+/i, '').trim()));
  return found.map((m) => m.toLowerCase()).filter(Boolean);
}

export async function freeze(opts, { stdin }) {
  const planFile = path.resolve(opts.plan);
  const planBytes = await fs.readFile(planFile).catch((e) => { throw new LaterUsageError(`cannot read --plan ${opts.plan}: ${e.message}`); });
  const planSha = sha(planBytes);
  const current = await readApprovals(planFile);
  if (opts.check) {
    if (current.damaged) return { code: 1, summary: `freeze: approvals file damaged: ${current.damaged}\n` };
    if (current.records.length === 0) return { code: 1, summary: `freeze: stale: no approval is recorded for ${planFile}\n` };
    const last = current.records.at(-1);
    if (last.planSha256 === planSha) return { code: 0, summary: `freeze: fresh: ${last.approver} approved this exact plan (sha256 ${planSha}) at ${last.approvedAt}\n` };
    const ever = current.records.some((r) => r.planSha256 === planSha);
    return { code: 1, summary: `freeze: stale: the plan changed since ${last.approver} approved it at ${last.approvedAt} (approved ${last.planSha256}, now ${planSha})${ever ? '; an earlier approval matches this text' : ''}\n` };
  }
  if (!opts.approver || opts.approver.trim() === '') throw new LaterUsageError('--approver "<name>" is required: freeze records the human owner\'s approval and never approves by itself');
  if (!opts.note) throw new LaterUsageError('--approval-note <file> is required: the owner\'s own words for the approval');
  const approver = opts.approver.trim().replace(/\s+/g, ' ');
  const writers = writerModelsOf(planBytes.toString('utf8'), opts.writerModel);
  if (writers.includes(approver.toLowerCase())) throw new LaterUsageError(`--approver "${approver}" is the plan's writer model; the writer cannot approve its own plan`);
  if (!opts.iAmTheApprover && !stdin?.isTTY) throw new LaterUsageError('freeze must run in an interactive terminal by the approver; without a terminal pass --i-am-the-approver to state that you are the person approving');
  if (current.damaged) throw new LaterUsageError(`the approvals file ${approvalsPath(planFile)} is damaged (${current.damaged}); fix or move it first`);
  const note = await fs.readFile(path.resolve(opts.note)).catch((e) => { throw new LaterUsageError(`cannot read --approval-note ${opts.note}: ${e.message}`); });
  if (note.toString('utf8').trim() === '') throw new LaterUsageError('--approval-note is empty');
  const rec = {
    version: 1, plan: path.basename(planFile), planSha256: planSha, approver, approvedAt: new Date().toISOString(),
    noteFile: path.basename(opts.note), noteSha256: sha(note), method: stdin?.isTTY ? 'terminal' : 'declared-by-flag',
    writerModels: writers, previousRecordSha256: current.records.at(-1)?.recordSha256 ?? null,
  };
  rec.recordSha256 = recordHash(rec);
  await refuseLink(approvalsPath(planFile));
  await fs.appendFile(approvalsPath(planFile), `${JSON.stringify(rec)}\n`, 'utf8');
  return { code: 0, summary: `freeze: recorded ${approver}'s approval of plan sha256 ${planSha} in ${approvalsPath(planFile)}. Blueprint did not approve anything; this is the owner's recorded act.\n` };
}
