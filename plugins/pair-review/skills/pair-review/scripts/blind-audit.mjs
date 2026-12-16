// Blind audit of a run in which both seats reported no findings: a seeded sample of spans (one stratum uniform over the files,
// one weighted to what no seat cited) goes to an auditor that knows nothing of the earlier review. This module draws the
// sample, writes the brief and records the auditor's answer; it starts no model call.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { byteRange, lineIndex, snapshotFiles, unionLength } from './coverage-ledger.mjs';

export const BLIND_FILE = 'blind-audit.json';
export const BLIND_BRIEF = 'blind-audit-brief.md';
export const BLIND_ANSWER = 'blind-audit-answer.json';
export const WINDOW_LINES = 40;
const NOTE_MAX = 200;
const PROBLEMS_KEPT = 10;
const RISK_PATH_RE = /auth|secret|token|crypt|passw|cred|exec|shell|sql|sudo|permission|session/i;
const sha = (data) => createHash('sha256').update(data).digest('hex');

export function sampleCounts(eligible) {
  if (eligible <= 0) return { eligible: 0, uniform: 0, risk: 0 };
  const uniform = Math.min(eligible, Math.max(3, Math.ceil(Math.sqrt(eligible))));
  return { eligible, uniform, risk: Math.min(eligible - uniform, Math.ceil(uniform / 2)) };
}

// Draws the sample from a file table ({ name: { size, read() } }). coverage (a coverage ledger) tells which bytes and lines a seat already cited.
export async function drawSample({ seed, files, coverage = null }) {
  const names = Object.keys(files).sort();
  const eligible = [];
  for (const name of names) {
    if (files[name].size === 0) continue;
    const buf = await files[name].read();
    if (buf.subarray(0, 8000).includes(0)) continue;
    eligible.push({ name, size: files[name].size, lines: lineIndex(buf).length });
  }
  const cited = new Map();
  for (const list of Object.values(coverage?.spans ?? {})) for (const s of list) cited.set(s.file, [...(cited.get(s.file) ?? []), s]);
  const counts = sampleCounts(eligible.length);
  const byHash = (kind) => [...eligible].sort((a, b) => { const x = sha(`${seed}|${kind}|${a.name}`); const y = sha(`${seed}|${kind}|${b.name}`); return x < y ? -1 : x > y ? 1 : 0; });
  const uniform = byHash('uniform').slice(0, counts.uniform);
  const taken = new Set(uniform.map((f) => f.name));
  const score = (f) => (f.size - unionLength((cited.get(f.name) ?? []).map((s) => [s.byteStart, s.byteEnd]))) * (RISK_PATH_RE.test(f.name) ? 2 : 1);
  const risk = eligible.filter((f) => !taken.has(f.name)).sort((a, b) => score(b) - score(a) || (a.name < b.name ? -1 : 1)).slice(0, counts.risk);
  const samples = [];
  for (const [stratum, list] of [['uniform', uniform], ['risk', risk]]) {
    for (const f of list) {
      let startLine;
      if (stratum === 'uniform') {
        startLine = 1 + (parseInt(sha(`${seed}|window|${f.name}`).slice(0, 8), 16) % Math.max(1, f.lines - WINDOW_LINES + 1));
      } else {
        const seen = new Set();
        for (const s of cited.get(f.name) ?? []) for (let n = s.startLine; n <= s.endLine; n += 1) seen.add(n);
        startLine = 1;
        while (seen.has(startLine) && startLine < f.lines) startLine += 1;
      }
      const endLine = Math.min(f.lines, startLine + WINDOW_LINES - 1);
      const buf = await files[f.name].read();
      const { byteStart, byteEnd } = byteRange(buf, lineIndex(buf), startLine, endLine);
      samples.push({ id: `S${samples.length + 1}`, file: f.name, startLine, endLine, byteStart, byteEnd, stratum, sha256: sha(buf.subarray(byteStart, byteEnd)) });
    }
  }
  return { counts: { files: names.length, eligible: counts.eligible, uniform: counts.uniform, risk: counts.risk }, samples };
}

function briefText(doc, spanTexts, answerPath, targetDir) {
  const blocks = doc.samples.map((s) => {
    const text = spanTexts.get(s.id);
    const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    return `## ${s.id} - ${s.file}:${s.startLine}-${s.endLine}\n\n${fence}\n${text}\n${fence}\n`;
  });
  return [
    '# Blind audit of sampled spans', '',
    'You are checking code you have not seen before, with no knowledge of any earlier review. Each span below is an excerpt of one file of the target.', '',
    `For every span, decide from the span (and, if you need more, the file it names under ${targetDir}) whether it holds a defect: a bug, a security problem, or behavior that contradicts what the code says it does. Being chosen for this check says nothing about whether a span is good or bad.`, '',
    `Answer every span. Write exactly one JSON file at ${answerPath} in this shape, then reply with only the word written:`, '',
    '{"answers":[{"id":"S1","verdict":"clean"},{"id":"S2","verdict":"issue","note":"one sentence: what is wrong and where"}]}', '',
    `verdict is "clean" or "issue". A note is for an issue only, at most ${NOTE_MAX} characters.`, '',
    ...blocks,
  ].join('\n');
}

// The stored sample with the auditor's answer applied: PENDING without a file, ANSWER_INVALID with the reasons, DONE when every span has a verdict.
async function applyAnswer(runDir, stored) {
  const { checked, flagged, problems, ...base } = stored;
  let raw;
  try {
    raw = await fs.readFile(path.join(runDir, 'phase3', BLIND_ANSWER), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { ...base, status: 'PENDING' };
    return { ...base, status: 'ANSWER_INVALID', problems: [`${BLIND_ANSWER} cannot be read (${err.code ?? err.message})`] };
  }
  const bad = (list) => ({ ...base, status: 'ANSWER_INVALID', problems: list.slice(0, PROBLEMS_KEPT) });
  let answers;
  try {
    answers = JSON.parse(raw.replace(/^﻿/, '')).answers;
  } catch (err) {
    return bad([`${BLIND_ANSWER} is not valid JSON (${err.message})`]);
  }
  if (!Array.isArray(answers)) return bad([`${BLIND_ANSWER} has no "answers" list`]);
  const known = new Map(base.samples.map((s) => [s.id, s]));
  const given = new Map();
  const list = [];
  for (const a of answers) {
    const id = a?.id;
    if (!known.has(id)) list.push(`unknown span ${String(id).slice(0, 20)}`);
    else if (given.has(id)) list.push(`duplicate answer for ${id}`);
    else if (a.verdict !== 'clean' && a.verdict !== 'issue') list.push(`${id}: verdict "${String(a.verdict).slice(0, 20)}" is not clean or issue`);
    else given.set(id, a);
  }
  const missing = [...known.keys()].filter((id) => !given.has(id));
  if (missing.length > 0) list.push(`no answer for ${missing.join(', ')}`);
  if (list.length > 0) return bad(list);
  const issues = [...given.values()].filter((a) => a.verdict === 'issue');
  return {
    ...base, status: 'DONE', checked: given.size,
    flagged: issues.map((a) => { const s = known.get(a.id); return { id: a.id, file: s.file, startLine: s.startLine, endLine: s.endLine, note: String(a.note ?? '').slice(0, NOTE_MAX) }; }),
  };
}

export async function readBlindAudit(runDir) {
  try {
    const doc = JSON.parse(await fs.readFile(path.join(runDir, 'phase3', BLIND_FILE), 'utf8'));
    return doc !== null && typeof doc === 'object' && Array.isArray(doc.samples) ? doc : null;
  } catch {
    return null;
  }
}

async function writeIfChanged(file, doc, stored) {
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  if (stored !== null && text === `${JSON.stringify(stored, null, 2)}\n`) return;
  const temp = `${file}.tmp-${process.pid}`;
  await fs.writeFile(temp, text, 'utf8');
  await fs.rename(temp, file);
}

// Draws the sample once (kept as drawn on later calls), writes the brief, and applies the auditor's answer file when there is one.
export async function blindAudit(desc, { auth = null, coverage = null } = {}) {
  const p3 = path.join(desc.runDir, 'phase3');
  await fs.mkdir(p3, { recursive: true });
  const file = path.join(p3, BLIND_FILE);
  const stored = await readBlindAudit(desc.runDir);
  let base = stored;
  if (base === null) {
    const [seed, seedSource] = typeof auth?.blindAuditSeed === 'string' ? [auth.blindAuditSeed, 'auth.json'] : typeof auth?.id === 'string' ? [sha(auth.id).slice(0, 32), 'auth-id'] : [sha(desc.runDir).slice(0, 32), 'run-dir'];
    const files = await snapshotFiles(desc);
    const drawn = await drawSample({ seed, files, coverage });
    base = {
      version: 1, status: 'PENDING', seed, seedSource, snapshotHash: desc.fingerprint?.snapshotHash ?? null, at: new Date().toISOString(),
      brief: `phase3/${BLIND_BRIEF}`, answer: `phase3/${BLIND_ANSWER}`, ...drawn,
    };
    const texts = new Map();
    for (const s of base.samples) texts.set(s.id, (await files[s.file].read()).subarray(s.byteStart, s.byteEnd).toString('utf8'));
    await fs.writeFile(path.join(p3, BLIND_BRIEF), briefText(base, texts, path.join(p3, BLIND_ANSWER), desc.targetDir), 'utf8');
  }
  const doc = await applyAnswer(desc.runDir, base);
  await writeIfChanged(file, doc, stored);
  return doc;
}

export function summarizeBlind(doc) {
  if (doc === null || typeof doc !== 'object') return null;
  const c = doc.counts ?? {};
  let line;
  if (doc.status === 'DONE') {
    const flagged = Array.isArray(doc.flagged) ? doc.flagged : [];
    line = `DONE: ${doc.checked} of ${doc.samples?.length ?? doc.checked} sampled spans checked blind; ${flagged.length === 0 ? 'none flagged' : `${flagged.length} flagged (${flagged.map((f) => `${f.id} ${f.file}:${f.startLine}-${f.endLine}`).join(', ')})`}`;
  } else if (doc.status === 'ANSWER_INVALID') {
    line = `ANSWER_INVALID: ${(doc.problems ?? [])[0] ?? 'the answer file was refused'}${(doc.problems ?? []).length > 1 ? ` (and ${doc.problems.length - 1} more)` : ''}`;
  } else {
    line = `PENDING: ${doc.samples?.length ?? 0} spans sampled (${c.uniform ?? 0} uniform, ${c.risk ?? 0} risk) from ${c.eligible ?? 0} files; no auditor has checked them yet (brief ${doc.brief ?? `phase3/${BLIND_BRIEF}`})`;
  }
  return {
    status: doc.status, sampled: doc.samples?.length ?? 0, uniform: c.uniform ?? 0, risk: c.risk ?? 0, files: c.eligible ?? 0, checked: doc.checked ?? 0,
    flagged: Array.isArray(doc.flagged) ? doc.flagged : [], problems: doc.problems ?? [], brief: doc.brief ?? null, answer: doc.answer ?? null, line,
  };
}
