// Preflight two-call auditor: neutral staging, leak scan, sealed stage 1, stage 2 validation and the machine-readable result.
import { promises as fs, constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { FINDING_EFFECTS, STATES } from './preflight-readiness.mjs';
import { modelIdentity } from './model-identity.mjs';

export const LEAK_RE = /CONCEDE|DISPUTE|Peer response|(?:[Ss]eat|[Rr]eviewer)[\s:()[\]_*'"-]*[AB]\b/;
// The scan reads normalized text: case, markdown marks and line breaks do not hide a word.
// A seat label is an uppercase A or B (or a lowercase b); a lowercase "a" is the article ("the seat a copy").
const LEAK_WORDS = /\bconcede\b|\bdispute\b|\bpeer\s+response\b/i;
const LEAK_LABEL = /\b(?:[Ss][Ee][Aa][Tt]|[Rr][Ee][Vv][Ii][Ee][Ww][Ee][Rr])[\s:()[\]'"-]*(?:[AB]|b)\b/;
const LEAK_NORMALIZED = { exec: (s) => LEAK_WORDS.exec(s) ?? LEAK_LABEL.exec(s) };
const RAW_CLAIM_ID = /\b[AB]\d+\b/;
const FORBIDDEN_NAME = /(?:^|[\\/])(?:phase2|phase1|phase3-private)(?:[\\/]|$)|\.refused\.md$|(?:^|[\\/])run\.json$|\.log$|(?:^|[\\/])result(?:\.[^\\/]*)?\.json$|seat-to-audit|(?:^|[\\/])[AB]-(?:findings|rebuttals)/i;
export const STAGE1_SECTIONS = ['Missing obligations', 'Narrowed requirements', 'Unmapped requirements', 'Unjustified exclusions', 'Missing recovery steps', 'Material evidence gaps', 'Unexamined areas'];
const KINDS = ['plan', 'basis', 'ticket', 'requirements', 'evidence', 'policy'];
const CLAIM_DISPOSITIONS = ['confirmed', 'refuted', 'unverified'];
const GAP_DISPOSITIONS = ['confirmed', 'explained', 'refuted'];
const HEX64 = /^[0-9a-f]{64}$/;
const NONE_LINE = /^(?:[-*][ \t]*)?None\.?$/i;
const FINDING_LINE = /^[-*][ \t]*S1-\d+[ \t]*:[ \t]*\S.*\|[ \t]*source:[ \t]*\S+:\d+/i;

export class AuditorStageError extends Error {}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
export const sealText = (text) => ({ sha256: sha256(text), bytes: Buffer.byteLength(text, 'utf8') });
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

async function isDir(p) {
  return fs.stat(p).then((s) => s.isDirectory(), () => false);
}

async function copyDir(from, to) {
  await fs.mkdir(to, { recursive: true });
  for (const entry of await fs.readdir(from, { withFileTypes: true })) {
    if (entry.isDirectory()) await copyDir(path.join(from, entry.name), path.join(to, entry.name));
    else if (entry.isFile()) await fs.copyFile(path.join(from, entry.name), path.join(to, entry.name), fsConstants.COPYFILE_EXCL);
    else throw new AuditorStageError(`${path.join(from, entry.name)} is not a regular file`);
  }
}

// The auditor's inputs: the staged plan, basis, ticket, requirements, evidence and policy under their neutral names; nothing else.
export async function stageSources({ fromDir, dest }) {
  await fs.rm(dest, { recursive: true, force: true });
  await fs.mkdir(dest, { recursive: true });
  for (const kind of KINDS) if (await isDir(path.join(fromDir, kind))) await copyDir(path.join(fromDir, kind), path.join(dest, kind));
  return dest;
}

async function walk(dir, prefix = '') {
  const out = [];
  for (const entry of await fs.readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...await walk(dir, rel));
    else out.push(rel);
  }
  return out.sort();
}

export const listFiles = (dir) => walk(dir);

const normalizeText = (text) => String(text).normalize('NFKC').replace(/[*_`>#|~]/g, ' ').replace(/\s+/g, ' ');

// Names and text that would show the auditor a seat, the exchange or the run: hits stop the dispatch (INCOMPLETE).
export async function leakScan(dir, { extraTokens = [], rawClaimIdFiles = [] } = {}) {
  const hits = [];
  const tokens = extraTokens.filter((t) => typeof t === 'string' && t !== '').map((t) => t.toLowerCase());
  for (const rel of await walk(dir)) {
    if (FORBIDDEN_NAME.test(rel)) hits.push({ file: rel, line: 0, why: 'name' });
    const text = await fs.readFile(path.join(dir, rel), 'utf8').catch(() => '');
    const rawIds = rawClaimIdFiles.some((f) => (f.endsWith('/') ? rel.startsWith(f) : rel === f));
    let lineHit = false;
    text.split(/\r?\n/).forEach((line, i) => {
      const m = LEAK_NORMALIZED.exec(normalizeText(line));
      if (m) { hits.push({ file: rel, line: i + 1, why: m[0].replace(/\s+/g, ' ') }); lineHit = true; }
      const raw = rawIds ? RAW_CLAIM_ID.exec(line) : null;
      if (raw) hits.push({ file: rel, line: i + 1, why: `seat claim id ${raw[0]}` });
      const low = line.toLowerCase();
      const t = tokens.find((tok) => low.includes(tok));
      if (t) hits.push({ file: rel, line: i + 1, why: `identity ${t}` });
    });
    const whole = !lineHit ? LEAK_NORMALIZED.exec(normalizeText(text)) : null;
    if (whole) hits.push({ file: rel, line: 0, why: whole[0].replace(/\s+/g, ' ') });
  }
  return hits;
}

export const leakLines = (hits) => hits.slice(0, 5).map((h) => `${h.file}${h.line ? `:${h.line}` : ''} (${h.why})`).join(', ') + (hits.length > 5 ? `, and ${hits.length - 5} more` : '');

// Pass-1 files for stage 2: the seat's own heading goes, claims sit under X/Y ids only (A3 -> X3 by the coin-flip mapping).
export function anonymize(text, mapping) {
  const label = (letter) => mapping?.[letter.toUpperCase()] ?? 'unlabeled';
  return String(text)
    .replace(/^[ \t]*#{1,6}[ \t]*seat[ \t:()[\]_*'"-]*([AB])\b[^\r\n]*$/gim, (all, letter) => `# Reviewer ${label(letter)} findings`)
    .replace(/^[ \t]*#{1,6}[ \t]*(?:(?:findings|review|rebuttals?)[ \t]+(?:from|by|of)[ \t]+(?:seat[ \t]*)?|reviewer[ \t]+)([AB])\b[^\r\n]*$/gim, (all, letter) => `# Reviewer ${label(letter)} findings`)
    .replace(/^[ \t]*#{1,6}[ \t]*([AB])(?:['’]s)?[ \t]+(?:findings|review|rebuttals?)\b[^\r\n]*$/gim, (all, letter) => `# Reviewer ${label(letter)} findings`)
    .replace(/\b(?:[Ss]eat|[Rr]eviewer)[ \t:()[\]_*'"–—-]*([AB])\b/g, (all, letter) => `Reviewer ${label(letter)}`)
    .replace(/\b([AB])(\d+)\b/g, (all, letter, n) => (mapping?.[letter] ? `${mapping[letter]}${n}` : all));
}

const RULES_COMMON = 'You are a fresh-context auditor of a plan review. You read the files in your working folder only, never run anything, never reach the network and write nothing except your one output file.';

const deliveryPart = (outFile, channel, kind) => (channel === 'final-message'
  ? `Your final answer is your output: reply with the complete ${kind} file content and nothing else (no preface, no code fence). It is saved to ${outFile} for you; you cannot write files.`
  : `Write the ${kind} file to ${outFile}. Use your final answer only to say the file is written.`);

export function stage1Brief({ outFile, channel = 'file' }) {
  return [
    'PREFLIGHT AUDITOR STAGE 1',
    RULES_COMMON,
    'You have the basis, ticket, requirements, plan, evidence and policy, and no one else\'s opinion. Find what the plan or evidence leaves out.',
    'The Markdown file has exactly these "## " sections, each holding "- S1-<n>: <finding> | source: <path>:<line>" lines or "None.":',
    STAGE1_SECTIONS.map((s) => `- ${s}`).join('\n'),
    deliveryPart(outFile, channel, 'Markdown'),
  ].join('\n\n');
}

export function stage2Brief({ outFile, stage1Sha256, channel = 'file', repairProblems = [], expected = null }) {
  const inventory = expected === null ? [] : [
    `Every obligation id needs one final state: ${expected.obligations.join(', ') || '(none)'}.`,
    `Every pass-1 claim needs one disposition in "claims": ${expected.claims.join(', ') || '(none)'}.`,
    `Every reconciliation gap needs one disposition in "gaps": ${expected.gaps.join(', ') || '(none)'}.`,
    `Every stage 1 item needs a link: put its id in "stage1" of a candidate (it stays open) or of a finding that cites a seat claim or gap in "claims": ${(expected.stage1 ?? []).join(', ') || '(none)'}.`,
  ];
  return [
    'PREFLIGHT AUDITOR STAGE 2',
    RULES_COMMON,
    `Stage 1 sha256: ${stage1Sha256}`,
    'Your folder holds the sources, the sealed stage 1 file (stage1/stage1.md), the anonymized pass-1 files of the two reviewers (claims/), the reconciliation gaps (gaps.md) and the new-evidence blocks (new-evidence.md). Re-check every claim against the sources, set the final state of every obligation, and give every confirmed finding exactly one readiness effect.',
    ...inventory,
    'If your folder holds earlier-findings.md, it lists findings of an earlier review of this plan: context, not evidence. Treat a decided earlier finding as settled and re-check an earlier finding only if the fix is wrong or incomplete; a line marked "Not verified" is an unconfirmed claim.',
    `The JSON file has this shape: {"version":1,"stage1Sha256":"<the sha256 above>","obligationStates":[{"id":"<policy obligation id>","state":"<${STATES.join('|')}>","exclusion":{...optional}}],"claims":[{"id":"X1","disposition":"${CLAIM_DISPOSITIONS.join('|')}"}],"gaps":[{"id":"R1","disposition":"${GAP_DISPOSITIONS.join('|')}"}],"findings":[{"id":"F1","claims":["X1"],"summary":"...","severity":"HIGH|MEDIUM|LOW","origin":"seat|reconciliation","effect":"<${FINDING_EFFECTS.join('|')}>","obligationId":"(sets-state only)","state":"(sets-state only; equals the obligation's final state)","stage1":["S1-<n>, optional"]}],"candidates":[{"id":"C1","summary":"...","material":true,"status":"open","stage1":["S1-<n>, optional"]}]}.`,
    'Optional: "raisedEffects":[{"effect":"<a policy effect>","reason":"<why>"}] for an effect the plan has that neither its declared word nor an indicator gave. If your folder holds effect-removals.json, those are the operator\'s effect removals: judge each with evidence in your findings.',
    'A finding rests on at least one seat claim or reconciliation gap in "claims". A candidate is an omission only you found. "material" means it would change an obligation state, an effect or a step. A candidate always has status "open": you cannot confirm or refute your own candidate. Every obligation has exactly one entry in obligationStates.',
    ...(repairProblems.length > 0 ? [`Your earlier file was refused for: ${repairProblems.join('; ')}. Write it again, complete.`] : []),
    deliveryPart(outFile, channel, 'JSON'),
  ].join('\n\n');
}

// Problems with a stage 1 output; none means it can be sealed. Every section needs a body: findings or "None.".
export function checkStage1(text) {
  const sections = new Map();
  let current = null;
  for (const line of String(text).split(/\r?\n/)) {
    const h = /^##[ \t]+(.*?)[ \t#]*$/.exec(line);
    if (h) { current = h[1].trim().toLowerCase(); sections.set(current, sections.get(current) ?? []); } else if (current !== null && line.trim() !== '') sections.get(current).push(line.trim());
  }
  const problems = [];
  for (const s of STAGE1_SECTIONS) {
    const body = sections.get(s.toLowerCase());
    if (body === undefined) { problems.push(`stage 1 has no "## ${s}" section`); continue; }
    if (body.length === 0) { problems.push(`stage 1 "## ${s}" section is empty: write findings or "None."`); continue; }
    const none = body.filter((l) => NONE_LINE.test(l)).length;
    const bad = body.filter((l) => !NONE_LINE.test(l) && !FINDING_LINE.test(l));
    if (bad.length > 0) problems.push(`stage 1 "## ${s}" line is not "- S1-<n>: <finding> | source: <path>:<line>": ${bad[0].slice(0, 80)}`);
    else if (none > 0 && body.length > 1) problems.push(`stage 1 "## ${s}" mixes "None." with findings`);
  }
  return problems;
}

// The finding ids of a sealed stage 1 file, in file order.
export function stage1Items(text) {
  const ids = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const m = FINDING_LINE.test(line) ? /^[-*][ \t]*(S1-\d+)/i.exec(line) : null;
    if (m && !ids.includes(m[1].toUpperCase())) ids.push(m[1].toUpperCase());
  }
  return ids;
}

// What the stage 2 file has to cover: the policy obligations for the plan, every pass-1 claim, every reconciliation gap, every stage 1 item.
export const expectedInventory = ({ obligations = [], claims = [], gaps = [], stage1 = [] }) => ({ obligations: [...obligations], claims: [...claims], gaps: [...gaps], stage1: [...stage1] });

// Obligations the result step requires now that the audit never answered: each is a protocol failure, not a state.
export function unansweredObligations(audit, requiredIds) {
  const answered = new Set((Array.isArray(audit?.obligationStates) ? audit.obligationStates : []).filter(isObject).map((o) => o.id));
  return [...requiredIds].filter((id) => !answered.has(id)).map((id) => `obligation ${id} is required now but the auditor never answered it`);
}

const show = (v) => (typeof v === 'string' ? v : String(JSON.stringify(v) ?? typeof v)).slice(0, 60);
const SEVERITIES = ['HIGH', 'MEDIUM', 'LOW'];
const FINDING_ORIGINS = ['seat', 'reconciliation'];
const isText = (v) => typeof v === 'string' && v.trim() !== '';

function checkCoverage(list, expectedIds, allowed, label, problems) {
  if (!Array.isArray(list)) { problems.push(`${label}s must be a list`); return; }
  const seen = new Set();
  for (const e of list) {
    if (!isObject(e) || typeof e.id !== 'string' || e.id === '') { problems.push(`a ${label} entry has no id`); continue; }
    if (seen.has(e.id)) problems.push(`${label} ${e.id} has more than one disposition`);
    seen.add(e.id);
    if (!allowed.includes(e.disposition)) problems.push(`${label} ${e.id}: disposition must be ${allowed.join(', ')}`);
    if (!expectedIds.includes(e.id)) problems.push(`${label} ${e.id} is not in the inventory`);
  }
  for (const id of expectedIds) if (!seen.has(id)) problems.push(`${label} ${id} has no disposition`);
}

// Problems with the stage 2 document: the inventory covered, one final state per obligation, one known effect per finding,
// the stage 1 hash quoted, candidates left open.
export function validateStage2(doc, { stage1Sha256, expected = null } = {}) {
  const problems = [];
  if (!HEX64.test(String(stage1Sha256 ?? ''))) problems.push('the sealed stage 1 hash is missing');
  if (expected === null) problems.push('the expected inventory (obligations, claims, gaps) is missing');
  if (!isObject(doc)) return [...problems, 'the output is not a JSON object'];
  if (doc.version !== 1) problems.push('version must be 1');
  if (typeof doc.stage1Sha256 !== 'string' || !HEX64.test(doc.stage1Sha256) || doc.stage1Sha256 !== stage1Sha256) problems.push('stage1Sha256 does not match the sealed stage 1 output');
  const states = Array.isArray(doc.obligationStates) ? doc.obligationStates : null;
  if (states === null) problems.push('obligationStates must be a list');
  const final = new Map();
  for (const s of states ?? []) {
    if (!isObject(s) || typeof s.id !== 'string' || s.id === '') { problems.push('an obligation state has no id'); continue; }
    if (final.has(s.id)) problems.push(`obligation ${s.id} has more than one final state`);
    final.set(s.id, s.state);
    if (!STATES.includes(s.state)) problems.push(`obligation ${s.id}: "${show(s.state)}" is not a known state`);
    if (expected !== null && !expected.obligations.includes(s.id)) problems.push(`obligation ${s.id} is not a policy obligation for this plan`);
  }
  for (const id of expected?.obligations ?? []) if (!final.has(id)) problems.push(`obligation ${id} has no final state`);
  if (expected !== null) {
    checkCoverage(doc.claims, expected.claims, CLAIM_DISPOSITIONS, 'claim', problems);
    checkCoverage(doc.gaps, expected.gaps, GAP_DISPOSITIONS, 'gap', problems);
  }
  const ids = new Set();
  const findings = Array.isArray(doc.findings) ? doc.findings : [];
  if (!Array.isArray(doc.findings)) problems.push('findings must be a list');
  for (const f of findings) {
    if (!isObject(f) || typeof f.id !== 'string' || f.id === '') { problems.push('a finding has no id'); continue; }
    if (ids.has(f.id)) problems.push(`${f.id} is used twice`);
    ids.add(f.id);
    if (!FINDING_EFFECTS.includes(f.effect)) problems.push(`${f.id}: effect "${show(f.effect)}" is not one of ${FINDING_EFFECTS.join(', ')}`);
    if (f.claims !== undefined && (!Array.isArray(f.claims) || f.claims.some((c) => typeof c !== 'string'))) problems.push(`${f.id}: claims must be a list of ids`);
    if (f.effect === 'sets-state' && (!final.has(f.obligationId) || final.get(f.obligationId) !== f.state)) problems.push(`${f.id}: sets-state does not match the final state of ${show(f.obligationId)}`);
    if (!isText(f.summary)) problems.push(`${f.id}: summary must be non-empty text`);
    if (!SEVERITIES.includes(f.severity)) problems.push(`${f.id}: severity must be ${SEVERITIES.slice(0, -1).join(', ')} or ${SEVERITIES.at(-1)}`);
    if (!FINDING_ORIGINS.includes(f.origin)) problems.push(`${f.id}: origin must be ${FINDING_ORIGINS.join(' or ')} (an omission only the auditor found is a candidate)`);
    if (expected !== null) {
      const cited = Array.isArray(f.claims) ? f.claims.filter((c) => typeof c === 'string') : [];
      const known = cited.filter((c) => expected.claims.includes(c) || expected.gaps.includes(c));
      if (known.length === 0) problems.push(`${f.id} cites no seat claim or gap: an omission only the auditor found is a candidate, not a finding`);
      for (const c of cited) if (!known.includes(c)) problems.push(`${f.id} cites ${show(c)}, which is not a claim or gap in the inventory`);
    }
  }
  if (expected !== null) {
    const cited = new Set(findings.flatMap((f) => (isObject(f) && Array.isArray(f.claims) ? f.claims : [])));
    for (const list of [doc.claims, doc.gaps]) {
      for (const e of Array.isArray(list) ? list : []) if (isObject(e) && e.disposition === 'confirmed' && !cited.has(e.id)) problems.push(`${e.id} is confirmed but no finding cites it in "claims"`);
    }
  }
  if (!Array.isArray(doc.candidates)) problems.push('candidates must be a list');
  for (const c of Array.isArray(doc.candidates) ? doc.candidates : []) {
    if (!isObject(c) || typeof c.id !== 'string' || c.id === '') { problems.push('a candidate has no id'); continue; }
    if (ids.has(c.id)) problems.push(`${c.id} is used twice`);
    ids.add(c.id);
    if (!isText(c.summary)) problems.push(`${c.id}: summary must be non-empty text`);
    if (typeof c.material !== 'boolean') problems.push(`${c.id}: material must be true or false`);
    if (c.status !== 'open') problems.push(`${c.id}: an auditor candidate stays open (status "open"); a verifier or a named human settles it`);
  }
  if (expected !== null) {
    const items = expected.stage1 ?? [];
    const linked = new Set();
    const link = (list, why) => {
      for (const id of Array.isArray(list) ? list : []) {
        if (typeof id !== 'string' || !items.includes(id)) problems.push(`stage 1 item ${show(id)} is not in the sealed stage 1 output`);
        else if (why) linked.add(id);
      }
    };
    for (const f of findings) {
      if (!isObject(f)) continue;
      const cites = Array.isArray(f.claims) && f.claims.some((c) => typeof c === 'string' && (expected.claims.includes(c) || expected.gaps.includes(c)));
      link(f.stage1, cites && FINDING_ORIGINS.includes(f.origin));
    }
    for (const c of Array.isArray(doc.candidates) ? doc.candidates : []) if (isObject(c)) link(c.stage1, c.status === 'open');
    for (const id of items) if (!linked.has(id)) problems.push(`stage 1 item ${id} is not linked: put it in "stage1" of a candidate or of a finding that cites a seat claim or gap`);
  }
  return problems;
}

// Two calls, not one: both recorded, with their own result files and sessions, stage 2 after stage 1, and stage 2 quoting stage 1's hash.
export function checkTwoCalls(calls, { stage1Sha256, doc }) {
  const one = calls.find((c) => c.stage === 1);
  const two = calls.filter((c) => c.stage === 2).at(-1);
  const failures = [];
  if (!one || !two) return ['the auditor did not make both calls (stage 1 and stage 2)'];
  if (one.resultPath === two.resultPath) failures.push('the two auditor calls share one result file');
  const idOf = (c) => c.sessionId ?? c.threadId ?? null;
  if (idOf(one) === null || idOf(two) === null) failures.push('a call has no session or thread id: two separate calls cannot be shown');
  else if (idOf(one) === idOf(two)) failures.push('the two auditor calls ran in one session: a combined call does not count as two');
  if (!(Date.parse(two.startedAt) >= Date.parse(one.finishedAt))) failures.push('stage 2 started before stage 1 finished, or a call has no valid time');
  if (!HEX64.test(String(stage1Sha256 ?? '')) || doc?.stage1Sha256 !== stage1Sha256) failures.push('stage 2 does not quote the sealed stage 1 hash');
  return failures;
}

// A call's resolved model against the seats, the writer and the model the first call resolved to; null when it is fine.
export function checkCallModel({ resolved, first = null, seats = [], writer = [] }) {
  if (typeof resolved !== 'string' || resolved.trim() === '') return null;
  const id = modelIdentity(resolved).id;
  if (first !== null && modelIdentity(first).id !== id) return `the auditor resolved to ${id} here but to ${modelIdentity(first).id} on an earlier call`;
  const clash = [...seats.map((s) => ({ ...s, what: `seat ${s.role}` })), ...writer.map((w) => ({ ...w, what: "the plan's writer" }))].find((s) => modelIdentity(s.model, s.provider ?? null).id === id);
  return clash ? `the auditor resolved to ${id}, the same model as ${clash.what}` : null;
}

const validDecision = (d) => isObject(d) && (d.status === 'confirmed' || d.status === 'refuted') && (d.kind === 'human' || d.kind === 'verifier')
  && typeof d.by === 'string' && d.by.trim() !== '' && typeof d.evidence === 'string' && d.evidence.trim() !== '';

// What a finished doc leaves uncovered: protocol failures that no readiness state can stand in for.
function coverageFailures({ doc, calls, stage1, expected }) {
  if (doc === null) return [];
  const out = [];
  if (expected === null) out.push('the expected inventory (obligations, claims, gaps) is missing');
  else out.push(...validateStage2(doc, { stage1Sha256: stage1?.sha256, expected }).filter((p) => /no final state|no disposition|not in the inventory|not a policy obligation|more than one|disposition must be|must be a list|has no id|confirmed but|stage 1 item|cites no seat claim/.test(p)));
  if (!Array.isArray(calls) || calls.length < 2) out.push('fewer than two auditor calls are recorded');
  return out;
}

// The record the readiness step reads: states, findings, candidates, the proof the protocol ran, and what could not be verified.
export function buildAuditResult({ stage1 = null, doc = null, calls = [], protocolFailures = [], gaps = [], expected = null, decisions = [], payloads = [], seals = {}, now = () => new Date().toISOString() }) {
  const decided = new Map((decisions ?? []).filter(validDecision).map((d) => [d.id, d]));
  const candidates = (Array.isArray(doc?.candidates) ? doc.candidates : []).filter(isObject).map((c) => {
    const d = decided.get(c.id);
    return d ? { ...c, status: d.status, decidedBy: d.by, decisionKind: d.kind, decisionEvidence: d.evidence, ...(d.status === 'confirmed' ? { effect: d.effect, obligationId: d.obligationId, state: d.state } : {}), origin: 'auditor' } : { ...c, status: 'open', origin: 'auditor' };
  });
  const findings = [...(Array.isArray(doc?.findings) ? doc.findings : []), ...candidates.filter((c) => c.status === 'confirmed').map((c) => ({ id: c.id, effect: c.effect, obligationId: c.obligationId, state: c.state, summary: c.summary, origin: 'candidate' }))];
  const failures = [...protocolFailures, ...coverageFailures({ doc, calls, stage1, expected }).filter((f) => !protocolFailures.includes(f))];
  return {
    version: 1, at: now(), complete: failures.length === 0,
    stage1, calls, gaps, expected, payloads, seals,
    obligationStates: Array.isArray(doc?.obligationStates) ? doc.obligationStates : [],
    claims: Array.isArray(doc?.claims) ? doc.claims : [],
    gapDispositions: Array.isArray(doc?.gaps) ? doc.gaps : [],
    findings,
    candidates,
    decisions: [...decided.values()],
    openCandidates: candidates.filter((c) => c.status === 'open' && c.material === true).map((c) => c.id),
    protocolFailures: failures,
  };
}

// Gaps and claims the auditor left unverified or unresolved never count as confirmed: they are listed for the reducer.
export const toReadinessInput = (result) => ({
  obligationStates: result.obligationStates, findings: result.findings, openCandidates: result.openCandidates, protocolFailures: result.protocolFailures,
  gaps: result.gaps, calls: result.calls, seals: result.seals, complete: result.complete,
  unverifiedClaims: result.claims.filter((c) => c.disposition === 'unverified').map((c) => c.id),
  unresolvedGaps: result.gapDispositions.filter((g) => g.disposition === 'confirmed').map((g) => g.id),
});

// Verifier confirmation of material candidates is opt-in and paid: this lists what could be confirmed and the most calls it may cost.
export function candidatePlan(result) {
  const material = result.candidates.filter((c) => c.material === true && c.status === 'open');
  return { material, cap: material.length };
}

// A distinct verifier or a named human settles a candidate, with evidence; the auditor never does. A confirmation carries its effect.
export function recordCandidateDecision(result, id, { status, kind, by, evidence, effect, obligationId, state, verifierModel = null, auditorModels = [], seats = null, writer = null }) {
  const c = result.candidates.find((x) => x.id === id);
  if (!c) throw new AuditorStageError(`no candidate ${id}`);
  if (status !== 'confirmed' && status !== 'refuted') throw new AuditorStageError('status must be confirmed or refuted');
  if (kind !== 'human' && kind !== 'verifier') throw new AuditorStageError('a decision comes from a named human or a distinct verifier (kind human or verifier)');
  if (typeof by !== 'string' || by.trim() === '' || typeof evidence !== 'string' || evidence.trim() === '') throw new AuditorStageError('a decision names who decided it and the evidence');
  if (kind === 'verifier') {
    if (typeof verifierModel !== 'string' || verifierModel.trim() === '') throw new AuditorStageError('a verifier decision names the verifier model');
    if (auditorModels.some((m) => modelIdentity(m).id === modelIdentity(verifierModel).id)) throw new AuditorStageError('the verifier must be a different model than the auditor that proposed the candidate');
    if (!Array.isArray(seats) || !Array.isArray(writer)) throw new AuditorStageError('a verifier decision needs the seat and writer models to check the verifier against: they were not supplied');
    const clash = checkCallModel({ resolved: verifierModel, seats, writer });
    if (clash !== null) throw new AuditorStageError(`the verifier is not eligible: ${clash.replace(/^the auditor resolved to/, 'it resolved to')}`);
  }
  if (status === 'confirmed') {
    if (!FINDING_EFFECTS.includes(effect)) throw new AuditorStageError(`a confirmation needs an effect: ${FINDING_EFFECTS.join(', ')}`);
    if (effect === 'sets-state' && !result.obligationStates.some((o) => o.id === obligationId && o.state === state)) throw new AuditorStageError('sets-state must match the final state of the obligation');
  }
  const decisions = [...(result.decisions ?? []).filter((d) => d.id !== id), { id, status, kind, by, evidence, effect, obligationId, state, ...(verifierModel ? { verifierModel } : {}) }];
  const doc = {
    obligationStates: result.obligationStates, claims: result.claims, gaps: result.gapDispositions,
    findings: result.findings.filter((f) => f.origin !== 'candidate'),
    candidates: result.candidates.map(({ id: cid, summary, material, stage1 }) => ({ id: cid, summary, material, status: 'open', ...(stage1 === undefined ? {} : { stage1 }) })),
  };
  const rebuilt = buildAuditResult({ stage1: result.stage1, doc, calls: result.calls, protocolFailures: result.protocolFailures, gaps: result.gaps, expected: result.expected, decisions, payloads: result.payloads, seals: result.seals });
  // A decision never turns an audit that was not complete into a complete one.
  return result.complete === true ? rebuilt : { ...rebuilt, complete: false };
}
