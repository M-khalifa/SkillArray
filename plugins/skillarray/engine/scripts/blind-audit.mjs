// Blind audit of a run in which both seats reported no findings: a seeded sample of spans (one stratum uniform over the files,
// one weighted to what no seat cited) goes to an auditor that knows nothing of the earlier review. This module draws the
// sample, writes the brief and records the auditor's answer; it starts no model call. An answer counts only when it names a launch
// recorded in attempts.jsonl for the blind-audit role (node blind-audit.mjs launch) and the model id of that record.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { byteRange, lineIndex, snapshotFiles, unionLength } from './coverage-ledger.mjs';
import { beginLaunch, endLaunch, readAttempts } from './dispatch-gate.mjs';
import { readRunDescriptor } from './run-descriptor.mjs';
import { inferProvider } from './review-config.mjs';
import { inferProviderByPrefix } from './model-identity.mjs';
import { isMainModule, renameRetry } from './path-utils.mjs';

export const BLIND_FILE = 'blind-audit.json';
export const BLIND_BRIEF = 'blind-audit-brief.md';
export const BLIND_ANSWER = 'blind-audit-answer.json';
export const BLIND_PHASE = 'blind-audit';
export const BLIND_ROLE = 'blind-audit';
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

export const sampleDigest = (samples) => sha(JSON.stringify((samples ?? []).map((s) => [s.id, s.file, s.startLine, s.endLine, s.sha256])));

function briefText(doc, spanTexts, answerPath, targetDir, launch = null) {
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
    `{"launch":"${launch?.key ?? '<launch id>'}","model":"${launch?.model ?? '<model id>'}","sample":"${sampleDigest(doc.samples)}","answers":[{"id":"S1","verdict":"clean"},{"id":"S2","verdict":"issue","note":"one sentence: what is wrong and where"}]}`, '',
    `verdict is "clean" or "issue". A note is for an issue only, at most ${NOTE_MAX} characters. Copy launch, model and sample exactly as shown above.`,
    ...(launch ? [] : ['The launch id and the model id are filled in once the host has recorded this launch (node blind-audit.mjs launch --run-dir <run> --model <model id>); an answer that names no recorded launch is refused.']), '',
    ...blocks,
  ].join('\n');
}

// The last launch of the blind auditor that attempts.jsonl records as begun and launched (not failed): { key, model, sample, at }, or null.
export async function blindLaunchOf(runDir) {
  let events;
  try {
    events = await readAttempts(runDir);
  } catch {
    return null;
  }
  const failed = new Set(events.filter((e) => e.event === 'failed').map((e) => e.key));
  const launched = new Set(events.filter((e) => e.event === 'launched').map((e) => e.key));
  const begun = events.filter((e) => e.event === 'begin' && e.phase === BLIND_PHASE && e.role === BLIND_ROLE && launched.has(e.key) && !failed.has(e.key));
  const last = begun.at(-1);
  if (!last) return null;
  let payload = null;
  try {
    payload = JSON.parse(last.payload);
  } catch {
    payload = null;
  }
  const model = payload?.model ?? null;
  return typeof model === 'string' ? { key: last.key, model, sample: typeof payload.sample === 'string' ? payload.sample : null, at: last.at } : null;
}

// The stored sample with the auditor's answer applied: PENDING without a file, ANSWER_INVALID with the reasons (an answer not bound to a
// recorded launch is refused as "unbound answer"), CANNOT_ASSESS when there is no sample, DONE when every span has a verdict.
async function applyAnswer(runDir, stored) {
  const { checked, flagged, problems, launch: _launch, model: _model, sampleAtLaunch: _sampleAtLaunch, ...base } = stored;
  if (base.samples.length === 0) return { ...base, status: 'CANNOT_ASSESS' };
  let raw;
  try {
    raw = await fs.readFile(path.join(runDir, 'phase3', BLIND_ANSWER), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { ...base, status: 'PENDING' };
    return { ...base, status: 'ANSWER_INVALID', problems: [`${BLIND_ANSWER} cannot be read (${err.code ?? err.message})`] };
  }
  const bad = (list) => ({ ...base, status: 'ANSWER_INVALID', problems: list.slice(0, PROBLEMS_KEPT) });
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), ''));
  } catch (err) {
    return bad([`${BLIND_ANSWER} is not valid JSON (${err.message})`]);
  }
  const answers = parsed?.answers;
  if (!Array.isArray(answers)) return bad([`${BLIND_ANSWER} has no "answers" list`]);
  const record = await blindLaunchOf(runDir);
  if (record === null) return bad(['unbound answer: attempts.jsonl records no launch of the blind auditor (run: node blind-audit.mjs launch --run-dir <run> --model <model id>)']);
  const unbound = [];
  if (parsed.launch !== record.key) unbound.push(`unbound answer: it names launch ${JSON.stringify(String(parsed.launch ?? '').slice(0, 80))}, the recorded launch is ${record.key}`);
  else if (parsed.model !== record.model) unbound.push(`unbound answer: it names model ${JSON.stringify(String(parsed.model ?? '').slice(0, 60))}, the recorded launch used ${record.model}`);
  else if (parsed.sample !== sampleDigest(base.samples)) unbound.push('unbound answer: its sample digest is not the digest of the sampled spans');
  else if (record.sample !== null && record.sample !== parsed.sample) unbound.push('unbound answer: the sample changed since the recorded launch');
  else if ((await fs.stat(path.join(runDir, 'phase3', BLIND_ANSWER)).catch(() => null))?.mtimeMs < Date.parse(record.at) - 2000) unbound.push('unbound answer: the answer file is older than the recorded launch');
  if (unbound.length > 0) return bad(unbound);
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
    ...base, status: 'DONE', checked: given.size, launch: record.key, model: record.model, ...(record.sample === null ? { sampleAtLaunch: false } : {}),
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
  await renameRetry(temp, file);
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

// Records the launch of the blind auditor in attempts.jsonl (the same gate as every other launch) and rewrites the brief with the launch id and model the
// answer must carry. The host calls it before it starts the auditor. Returns { key, model }, plus reused: true when that model and sample are already recorded.
export async function recordBlindLaunch(desc, { model, provider = undefined, redispatch = false }) {
  const vendor = inferProvider(model, provider) ?? inferProviderByPrefix(model);
  if (vendor === undefined || vendor === null) throw new Error(`model ${model} is not in the catalog and its provider cannot be told from its name: give --provider (anthropic or openai)`);
  const stored = await readBlindAudit(desc.runDir);
  if (stored === null || stored.samples.length === 0) throw new Error('there is no blind audit sample to launch an auditor for (run review-run audit on a no-findings run first)');
  const p3 = path.join(desc.runDir, 'phase3');
  const files = await snapshotFiles(desc);
  const texts = new Map();
  for (const s of stored.samples) {
    const bytes = (await files[s.file]?.read())?.subarray(s.byteStart, s.byteEnd);
    if (!bytes || sha(bytes) !== s.sha256) throw new Error(`the target changed since the sample was drawn (${s.file}:${s.startLine}-${s.endLine}); the brief was not rewritten and no launch was recorded`);
    texts.set(s.id, bytes.toString('utf8'));
  }
  const sample = sampleDigest(stored.samples);
  const writeBrief = (key) => fs.writeFile(path.join(p3, BLIND_BRIEF), briefText(stored, texts, path.join(p3, BLIND_ANSWER), desc.targetDir, { key, model }), 'utf8');
  const recorded = redispatch ? null : await blindLaunchOf(desc.runDir);
  if (recorded !== null && recorded.model === model && recorded.sample === sample) {
    await writeBrief(recorded.key);
    return { key: recorded.key, model, reused: true };
  }
  const begun = await beginLaunch(desc, { phase: BLIND_PHASE, role: BLIND_ROLE, dir: p3, payload: JSON.stringify({ model, sample }), kind: BLIND_PHASE, redispatch, provider: vendor });
  if (!begun.attached) await endLaunch(desc, begun.key, 'launched');
  await writeBrief(begun.key);
  return { key: begun.key, model };
}

export function summarizeBlind(doc) {
  if (doc === null || typeof doc !== 'object') return null;
  const c = doc.counts ?? {};
  let line;
  if (doc.status === 'DONE') {
    const flagged = Array.isArray(doc.flagged) ? doc.flagged : [];
    const bound = typeof doc.launch === 'string' ? `launch ${doc.launch}, model ${doc.model}${doc.sampleAtLaunch === false ? '; sample not recorded at launch' : ''}` : 'older run: the answer is not bound to a launch';
    line = `DONE: ${doc.checked} of ${doc.samples?.length ?? doc.checked} sampled spans checked blind (${bound}); ${flagged.length === 0 ? 'none flagged' : `${flagged.length} flagged (${flagged.map((f) => `${f.id} ${f.file}:${f.startLine}-${f.endLine}`).join(', ')})`}`;
  } else if (doc.status === 'CANNOT_ASSESS') {
    line = `CANNOT_ASSESS: no file of the target could be sampled (${c.files ?? 0} files, ${c.eligible ?? 0} eligible), so nothing was checked blind and "none flagged" does not apply`;
  } else if (doc.status === 'ANSWER_INVALID') {
    line = `ANSWER_INVALID: ${(doc.problems ?? [])[0] ?? 'the answer file was refused'}${(doc.problems ?? []).length > 1 ? ` (and ${doc.problems.length - 1} more)` : ''}`;
  } else {
    line = `PENDING: ${doc.samples?.length ?? 0} spans sampled (${c.uniform ?? 0} uniform, ${c.risk ?? 0} risk) from ${c.eligible ?? 0} files; no auditor has checked them yet (brief ${doc.brief ?? `phase3/${BLIND_BRIEF}`}; first record the launch: node blind-audit.mjs launch --run-dir <run-dir> --model <model id>)`;
  }
  return {
    status: doc.status, sampled: doc.samples?.length ?? 0, uniform: c.uniform ?? 0, risk: c.risk ?? 0, files: c.eligible ?? 0, checked: doc.checked ?? 0,
    flagged: Array.isArray(doc.flagged) ? doc.flagged : [], problems: doc.problems ?? [], brief: doc.brief ?? null, answer: doc.answer ?? null, line,
    launch: typeof doc.launch === 'string' ? doc.launch : null, model: typeof doc.model === 'string' ? doc.model : null,
  };
}

async function main(argv) {
  const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  if (argv[0] !== 'launch' || !flag('--run-dir') || !flag('--model') || !/^[A-Za-z0-9][A-Za-z0-9._:+/-]*$/.test(flag('--model'))) {
    process.stderr.write('usage: node blind-audit.mjs launch --run-dir <run folder> --model <model id of the blind auditor> [--provider anthropic|openai] [--redispatch]\n');
    return 2;
  }
  try {
    const desc = await readRunDescriptor(path.resolve(flag('--run-dir')));
    const r = await recordBlindLaunch(desc, { model: flag('--model'), provider: flag('--provider'), redispatch: argv.includes('--redispatch') });
    process.stdout.write(r.reused
      ? `launch ${r.key} (model ${r.model}) was already recorded for this sample: do not start a second auditor (if the first one never started, rerun with --redispatch)\n`
      : `recorded launch ${r.key} (model ${r.model}); the brief phase3/${BLIND_BRIEF} now names them; the answer file must carry both\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`blind-audit: ${err.message}\n`);
    return 1;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
