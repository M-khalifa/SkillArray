import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BLIND_ANSWER, BLIND_BRIEF, BLIND_FILE, WINDOW_LINES, blindAudit, drawSample, readBlindAudit, sampleCounts, summarizeBlind } from '../blind-audit.mjs';
import { memoryFiles } from '../coverage-ledger.mjs';

const lines = (n, width = 10) => `${Array.from({ length: n }, (_, i) => `l${i + 1}`.padEnd(width, '.')).join('\n')}\n`;
const sha = (data) => createHash('sha256').update(data).digest('hex');

test('sample sizes: a uniform stratum of about the square root of the files (at least 3), and a risk stratum of half of it', () => {
  assert.deepEqual(sampleCounts(0), { eligible: 0, uniform: 0, risk: 0 });
  assert.deepEqual(sampleCounts(1), { eligible: 1, uniform: 1, risk: 0 });
  assert.deepEqual(sampleCounts(4), { eligible: 4, uniform: 3, risk: 1 });
  assert.deepEqual(sampleCounts(9), { eligible: 9, uniform: 3, risk: 2 });
  assert.deepEqual(sampleCounts(100), { eligible: 100, uniform: 10, risk: 5 });
});

test('the same seed draws the same sample, another seed draws another one', async () => {
  const files = memoryFiles(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${String(i).padStart(2, '0')}.js`, lines(80)])));
  const one = await drawSample({ seed: 'seed-one', files });
  assert.deepEqual(await drawSample({ seed: 'seed-one', files }), one);
  const two = await drawSample({ seed: 'seed-two', files });
  assert.notDeepEqual(two.samples.map((s) => [s.file, s.startLine]), one.samples.map((s) => [s.file, s.startLine]));
});

test('two strata, counts published, spans inside their files and at most one window long, with the sha256 of the bytes', async () => {
  const content = { 'big.js': lines(400, 20), 'auth/login.js': lines(30, 10) };
  for (let i = 1; i <= 10; i += 1) content[`f${String(i).padStart(2, '0')}.js`] = lines(10, 10);
  const files = memoryFiles(content);
  const drawn = await drawSample({ seed: 'abc', files });
  assert.deepEqual(drawn.counts, { files: 12, eligible: 12, uniform: 4, risk: 2 });
  assert.equal(drawn.samples.length, 6);
  assert.deepEqual(drawn.samples.map((s) => s.id), ['S1', 'S2', 'S3', 'S4', 'S5', 'S6']);
  assert.equal(new Set(drawn.samples.map((s) => s.file)).size, 6, 'a file is sampled once');
  for (const s of drawn.samples) {
    const buf = Buffer.from(content[s.file], 'utf8');
    assert.ok(s.endLine - s.startLine + 1 <= WINDOW_LINES);
    assert.equal(sha(buf.subarray(s.byteStart, s.byteEnd)), s.sha256);
  }
  const uniform = new Set(drawn.samples.filter((s) => s.stratum === 'uniform').map((s) => s.file));
  assert.equal(uniform.size, 4);
  const rest = Object.keys(content).filter((f) => !uniform.has(f)).map((f) => [f, Buffer.byteLength(content[f]) * (/auth/.test(f) ? 2 : 1)]).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  assert.deepEqual(drawn.samples.filter((s) => s.stratum === 'risk').map((s) => s.file).sort(), rest.slice(0, 2).map(([f]) => f).sort(), 'the risk stratum takes the most uncovered bytes, a risky path counting double');
});

test('a risk window starts at the first line no seat cited', async () => {
  const files = memoryFiles(Object.fromEntries(['a.js', 'b.js', 'c.js', 'd.js'].map((n) => [n, lines(100)])));
  const covered = { A: ['a.js', 'b.js', 'c.js', 'd.js'].map((file) => ({ file, startLine: 1, endLine: 5, byteStart: 0, byteEnd: 54 })), B: [] };
  const drawn = await drawSample({ seed: 's', files, coverage: { spans: covered, bytes: { total: 0, covered: 0 } } });
  assert.deepEqual(drawn.counts, { files: 4, eligible: 4, uniform: 3, risk: 1 });
  const risk = drawn.samples.find((s) => s.stratum === 'risk');
  assert.equal(risk.startLine, 6);
  assert.equal(risk.endLine, 6 + WINDOW_LINES - 1);
});

test('an empty file and a binary file are never sampled, and no eligible file draws nothing', async () => {
  const files = memoryFiles({ 'empty.txt': '', 'bin.dat': Buffer.from([1, 2, 0, 3, 4, 10, 5]), 'ok.txt': 'one\ntwo\n' });
  const drawn = await drawSample({ seed: 's', files });
  assert.deepEqual(drawn.samples.map((s) => s.file), ['ok.txt']);
  assert.deepEqual(drawn.counts, { files: 3, eligible: 1, uniform: 1, risk: 0 });
  const none = await drawSample({ seed: 's', files: memoryFiles({}) });
  assert.deepEqual(none.samples, []);
});

async function run(t, { seed = 'f00dbeef' } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'blind run '));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const targetDir = path.join(base, 'target');
  const runDir = path.join(base, 'run');
  await fs.mkdir(targetDir, { recursive: true });
  await fs.mkdir(path.join(runDir, 'phase3'), { recursive: true });
  await fs.writeFile(path.join(targetDir, 'a.js'), lines(70));
  await fs.writeFile(path.join(targetDir, 'b.js'), lines(20));
  await fs.writeFile(path.join(targetDir, 'c.js'), lines(5));
  return { base, targetDir, runDir, desc: { runDir, targetDir, fingerprint: { snapshotHash: 'snap-1' } }, auth: { id: 'auth-1', roles: ['A', 'B'], blindAuditSeed: seed } };
}

test('fixture 10 zero-findings-run: blindAudit draws the sample, stores the seed and writes a brief with the span text and no seat identity', async (t) => {
  const f = await run(t);
  const doc = await blindAudit(f.desc, { auth: f.auth });
  assert.equal(doc.status, 'PENDING');
  assert.equal(doc.seed, 'f00dbeef');
  assert.equal(doc.seedSource, 'auth.json');
  assert.equal(doc.snapshotHash, 'snap-1');
  assert.deepEqual(doc.counts, { files: 3, eligible: 3, uniform: 3, risk: 0 });
  assert.equal(doc.samples.length, 3);
  assert.deepEqual(await readBlindAudit(f.runDir), doc);
  const brief = await fs.readFile(path.join(f.runDir, 'phase3', BLIND_BRIEF), 'utf8');
  for (const s of doc.samples) assert.ok(brief.includes(`## ${s.id} - ${s.file}:${s.startLine}-${s.endLine}`), s.id);
  assert.ok(brief.includes('l1'), 'the span text is in the brief');
  assert.ok(brief.includes(path.join(f.runDir, 'phase3', BLIND_ANSWER)));
  assert.doesNotMatch(brief, /seat [AB]|findings\.md|no findings|COMPLETE|PARTIAL/i);
});

test('the sample is drawn once: a second call keeps it even if the target changed since', async (t) => {
  const f = await run(t);
  const first = await blindAudit(f.desc, { auth: f.auth });
  await fs.writeFile(path.join(f.targetDir, 'z.js'), lines(50));
  const second = await blindAudit(f.desc, { auth: f.auth });
  assert.deepEqual(second, first);
});

test('without a seed in auth.json the seed comes from the authorization id, and says so', async (t) => {
  const f = await run(t);
  const doc = await blindAudit(f.desc, { auth: { id: 'auth-1', roles: ['A', 'B'] } });
  assert.equal(doc.seedSource, 'auth-id');
  assert.equal(doc.seed, sha('auth-1').slice(0, 32));
});

test('the auditor answer is ingested: all clean, or some flagged', async (t) => {
  const f = await run(t);
  const doc = await blindAudit(f.desc, { auth: f.auth });
  const answer = path.join(f.runDir, 'phase3', BLIND_ANSWER);
  assert.equal((await blindAudit(f.desc, { auth: f.auth })).status, 'PENDING', 'no answer yet');
  const all = (verdict) => doc.samples.map((s) => ({ id: s.id, verdict, ...(verdict === 'issue' ? { note: 'unchecked input' } : {}) }));
  await fs.writeFile(answer, JSON.stringify({ answers: all('clean') }));
  const clean = await blindAudit(f.desc, { auth: f.auth });
  assert.equal(clean.status, 'DONE');
  assert.deepEqual(clean.flagged, []);
  assert.equal(clean.checked, 3);
  await fs.writeFile(answer, JSON.stringify({ answers: [...all('clean').slice(0, 2), { id: 'S3', verdict: 'issue', note: 'x'.repeat(500) }] }));
  const flagged = await blindAudit(f.desc, { auth: f.auth });
  assert.equal(flagged.status, 'DONE');
  assert.deepEqual(flagged.flagged.map((x) => x.id), ['S3']);
  assert.equal(flagged.flagged[0].note.length, 200, 'a note is cut to 200 characters');
  assert.equal(flagged.flagged[0].file, doc.samples[2].file);
});

test('an answer that does not cover the sample, names an unknown span or is not JSON is ANSWER_INVALID, not a pass', async (t) => {
  const f = await run(t);
  const doc = await blindAudit(f.desc, { auth: f.auth });
  const answer = path.join(f.runDir, 'phase3', BLIND_ANSWER);
  const cases = [
    [JSON.stringify({ answers: [{ id: 'S1', verdict: 'clean' }] }), /no answer for S2, S3/],
    [JSON.stringify({ answers: [...doc.samples.map((s) => ({ id: s.id, verdict: 'clean' })), { id: 'S9', verdict: 'clean' }] }), /unknown span S9/],
    [JSON.stringify({ answers: doc.samples.map((s) => ({ id: s.id, verdict: 'fine' })) }), /verdict "fine"/],
    ['{not json', /not valid JSON/],
  ];
  for (const [text, problem] of cases) {
    await fs.writeFile(answer, text);
    const got = await blindAudit(f.desc, { auth: f.auth });
    assert.equal(got.status, 'ANSWER_INVALID');
    assert.match(got.problems.join('\n'), problem);
  }
});

test('summarizeBlind gives one line per status', async (t) => {
  const f = await run(t);
  const doc = await blindAudit(f.desc, { auth: f.auth });
  assert.match(summarizeBlind(doc).line, /^PENDING: 3 spans sampled \(3 uniform, 0 risk\) from 3 files; no auditor has checked them yet/);
  const done = summarizeBlind({ ...doc, status: 'DONE', checked: 3, flagged: [{ id: 'S2', file: 'a.js', startLine: 1, endLine: 5, note: 'n' }] });
  assert.match(done.line, /^DONE: 3 of 3 sampled spans checked blind; 1 flagged \(S2 a\.js:1-5\)/);
  assert.equal(done.flagged.length, 1);
  assert.match(summarizeBlind({ ...doc, status: 'ANSWER_INVALID', problems: ['no answer for S2'] }).line, /^ANSWER_INVALID: no answer for S2/);
  assert.equal(summarizeBlind(null), null);
});
