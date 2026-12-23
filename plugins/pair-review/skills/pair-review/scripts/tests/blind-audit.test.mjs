import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BLIND_ANSWER, BLIND_BRIEF, BLIND_FILE, WINDOW_LINES, blindAudit, drawSample, readBlindAudit, recordBlindLaunch, sampleCounts, sampleDigest, summarizeBlind } from '../blind-audit.mjs';
import { memoryFiles } from '../coverage-ledger.mjs';
import { writeAuthorization } from '../dispatch-gate.mjs';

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
  return { base, targetDir, runDir, desc: { runDir, targetDir, recipients: ['anthropic'], seatA: { role: 'A', provider: 'anthropic' }, seatB: { role: 'B', provider: 'anthropic' }, auditor: { role: 'auditor', provider: 'anthropic' }, fingerprint: { snapshotHash: 'snap-1' } }, auth: { id: 'auth-1', roles: ['A', 'B'], blindAuditSeed: seed } };
}

// Records the gated launch of the blind auditor and returns the fields its answer file must carry.
async function launched(f, doc, model = 'aud-model') {
  await writeAuthorization(f.desc, {});
  const l = await recordBlindLaunch(f.desc, { model, provider: 'anthropic' });
  return { launch: l.key, model, sample: sampleDigest(doc.samples) };
}

test('the launch takes the vendor from the model id, the gate still refuses an unknown or unapproved vendor', async (t) => {
  const f = await run(t);
  const doc = await blindAudit(f.desc, { auth: f.auth });
  f.desc.recipients = ['anthropic'];
  await writeAuthorization(f.desc, {});
  await assert.rejects(recordBlindLaunch(f.desc, { model: 'aud-model' }), /provider cannot be told from its name/);
  await assert.rejects(recordBlindLaunch(f.desc, { model: 'gpt-5' }), /provider "openai", which this run was not approved for/);
  assert.equal((await recordBlindLaunch(f.desc, { model: 'claude-sonnet-5' })).model, 'claude-sonnet-5');
  assert.equal(sampleDigest(doc.samples).length, 64);
});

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
  const bind = await launched(f, doc);
  await fs.writeFile(answer, JSON.stringify({ ...bind, answers: all('clean') }));
  const clean = await blindAudit(f.desc, { auth: f.auth });
  assert.equal(clean.status, 'DONE');
  assert.deepEqual(clean.flagged, []);
  assert.equal(clean.checked, 3);
  assert.equal(clean.launch, bind.launch);
  assert.equal(clean.model, 'aud-model');
  await fs.writeFile(answer, JSON.stringify({ ...bind, answers: [...all('clean').slice(0, 2), { id: 'S3', verdict: 'issue', note: 'x'.repeat(500) }] }));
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
  const bind = await launched(f, doc);
  const cases = [
    [JSON.stringify({ ...bind, answers: [{ id: 'S1', verdict: 'clean' }] }), /no answer for S2, S3/],
    [JSON.stringify({ ...bind, answers: [...doc.samples.map((s) => ({ id: s.id, verdict: 'clean' })), { id: 'S9', verdict: 'clean' }] }), /unknown span S9/],
    [JSON.stringify({ ...bind, answers: doc.samples.map((s) => ({ id: s.id, verdict: 'fine' })) }), /verdict "fine"/],
    ['{not json', /not valid JSON/],
  ];
  for (const [text, problem] of cases) {
    await fs.writeFile(answer, text);
    const got = await blindAudit(f.desc, { auth: f.auth });
    assert.equal(got.status, 'ANSWER_INVALID');
    assert.match(got.problems.join('\n'), problem);
  }
});

test('an answer file that no gated launch is recorded for is refused as an unbound answer, however complete it is', async (t) => {
  const f = await run(t);
  const doc = await blindAudit(f.desc, { auth: f.auth });
  const answer = path.join(f.runDir, 'phase3', BLIND_ANSWER);
  const clean = doc.samples.map((s) => ({ id: s.id, verdict: 'clean' }));
  await fs.writeFile(answer, JSON.stringify({ launch: 'x:blind-audit:blind-audit:1', model: 'aud-model', sample: sampleDigest(doc.samples), answers: clean }));
  const none = await blindAudit(f.desc, { auth: f.auth });
  assert.equal(none.status, 'ANSWER_INVALID');
  assert.match(none.problems[0], /^unbound answer: attempts\.jsonl records no launch/);
  assert.equal(none.checked, undefined);
  assert.match(summarizeBlind(none).line, /^ANSWER_INVALID: unbound answer/);
  const bind = await launched(f, doc);
  const cases = [
    [{ ...bind, launch: 'other-key' }, /unbound answer: it names launch "other-key"/],
    [{ ...bind, model: 'another-model' }, /unbound answer: it names model "another-model", the recorded launch used aud-model/],
    [{ launch: bind.launch, model: bind.model }, /unbound answer: its sample digest/],
    [{ ...bind, sample: 'f'.repeat(64) }, /unbound answer: its sample digest/],
  ];
  for (const [fields, problem] of cases) {
    await fs.writeFile(answer, JSON.stringify({ ...fields, answers: clean }));
    const got = await blindAudit(f.desc, { auth: f.auth });
    assert.equal(got.status, 'ANSWER_INVALID', JSON.stringify(fields));
    assert.match(got.problems[0], problem);
  }
  await fs.writeFile(answer, JSON.stringify({ ...bind, answers: clean }));
  assert.equal((await blindAudit(f.desc, { auth: f.auth })).status, 'DONE');
});

test('an answer file older than the recorded launch is refused, and the launch is written to the brief', async (t) => {
  const f = await run(t);
  const doc = await blindAudit(f.desc, { auth: f.auth });
  const answer = path.join(f.runDir, 'phase3', BLIND_ANSWER);
  await fs.writeFile(answer, JSON.stringify({ answers: [] }));
  const old = new Date(Date.now() - 60000);
  await fs.utimes(answer, old, old);
  const bind = await launched(f, doc);
  await fs.writeFile(answer, JSON.stringify({ ...bind, answers: doc.samples.map((s) => ({ id: s.id, verdict: 'clean' })) }));
  await fs.utimes(answer, old, old);
  const got = await blindAudit(f.desc, { auth: f.auth });
  assert.equal(got.status, 'ANSWER_INVALID');
  assert.match(got.problems[0], /older than the recorded launch/);
  const brief = await fs.readFile(path.join(f.runDir, 'phase3', BLIND_BRIEF), 'utf8');
  assert.ok(brief.includes(`"launch":"${bind.launch}"`) && brief.includes('"model":"aud-model"') && brief.includes(bind.sample), brief);
});

test('an empty sample is CANNOT_ASSESS: not DONE, not none flagged, even with an empty answer file', async (t) => {
  const f = await run(t);
  await fs.rm(path.join(f.targetDir, 'a.js'));
  await fs.rm(path.join(f.targetDir, 'b.js'));
  await fs.rm(path.join(f.targetDir, 'c.js'));
  await fs.writeFile(path.join(f.targetDir, 'empty.txt'), '');
  const doc = await blindAudit(f.desc, { auth: f.auth });
  assert.equal(doc.samples.length, 0);
  assert.equal(doc.status, 'CANNOT_ASSESS');
  await fs.writeFile(path.join(f.runDir, 'phase3', BLIND_ANSWER), JSON.stringify({ answers: [] }));
  const again = await blindAudit(f.desc, { auth: f.auth });
  assert.equal(again.status, 'CANNOT_ASSESS');
  const line = summarizeBlind(again).line;
  assert.match(line, /^CANNOT_ASSESS: no file of the target could be sampled/);
  assert.doesNotMatch(line, /DONE|none flagged checked/);
  await assert.rejects(recordBlindLaunch(f.desc, { model: 'claude-sonnet-5' }), /no blind audit sample/);
});

test('summarizeBlind gives one line per status', async (t) => {
  const f = await run(t);
  const doc = await blindAudit(f.desc, { auth: f.auth });
  assert.match(summarizeBlind(doc).line, /^PENDING: 3 spans sampled \(3 uniform, 0 risk\) from 3 files; no auditor has checked them yet \(brief [^;]+; first record the launch: node blind-audit\.mjs launch --run-dir <run-dir> --model <model id>\)/);
  const done = summarizeBlind({ ...doc, status: 'DONE', checked: 3, launch: 'k:blind-audit:blind-audit:1', model: 'm1', flagged: [{ id: 'S2', file: 'a.js', startLine: 1, endLine: 5, note: 'n' }] });
  assert.match(done.line, /^DONE: 3 of 3 sampled spans checked blind \(launch k:blind-audit:blind-audit:1, model m1\); 1 flagged \(S2 a\.js:1-5\)/);
  assert.match(summarizeBlind({ ...doc, status: 'DONE', checked: 3, flagged: [] }).line, /older run: the answer is not bound to a launch/);
  assert.equal(done.flagged.length, 1);
  assert.match(summarizeBlind({ ...doc, status: 'ANSWER_INVALID', problems: ['no answer for S2'] }).line, /^ANSWER_INVALID: no answer for S2/);
  assert.equal(summarizeBlind(null), null);
});

const attempts = async (f) => (await fs.readFile(path.join(f.runDir, 'attempts.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));

test('recording the same model and sample again returns the recorded launch; another model, sample or --redispatch opens a new one', async (t) => {
  const f = await run(t);
  const doc = await blindAudit(f.desc, { auth: f.auth });
  await writeAuthorization(f.desc, {});
  const launch = (model = 'aud-model', redispatch = false) => recordBlindLaunch(f.desc, { model, provider: 'anthropic', redispatch });
  const first = await launch();
  const again = await launch();
  assert.equal(again.key, first.key);
  assert.equal(again.reused, true);
  assert.equal(first.reused, undefined);
  assert.equal((await attempts(f)).filter((e) => e.event === 'begin').length, 1);
  const brief = await fs.readFile(path.join(f.runDir, 'phase3', BLIND_BRIEF), 'utf8');
  assert.ok(brief.includes(`"launch":"${first.key}"`), brief);
  const other = await launch('aud-model-2');
  assert.notEqual(other.key, first.key);
  const redone = await launch('aud-model-2', true);
  assert.notEqual(redone.key, other.key);
  doc.samples.reverse();
  await fs.writeFile(path.join(f.runDir, 'phase3', BLIND_FILE), JSON.stringify(doc));
  const resampled = await launch('aud-model-2');
  assert.notEqual(resampled.key, redone.key);
  assert.equal(resampled.reused, undefined);
});

test('a second launch command says the launch is already recorded and that no second auditor is to be started', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const f = await run(t);
  await blindAudit(f.desc, { auth: f.auth });
  await writeAuthorization(f.desc, {});
  await recordBlindLaunch(f.desc, { model: 'claude-sonnet-5' });
  const actor = (role) => ({ role, provider: 'anthropic', runtime: 'claude', model: 'claude-sonnet-5', transport: 'cli', outputDir: path.join(f.runDir, role), effort: null, sessionId: null, resultPath: null, worktreePath: null });
  await fs.writeFile(path.join(f.runDir, 'run.json'), JSON.stringify({
    skill: 'fixture', skillDir: f.base, targetDir: f.targetDir, host: 'claude-code', flags: { falsification: false, mode: 'adversarial' }, fingerprint: null, recipients: ['anthropic'],
    seatA: actor('A'), seatB: actor('B'), auditor: actor('auditor'), verifiers: [],
  }));
  const script = fileURLToPath(new URL('../blind-audit.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [script, 'launch', '--run-dir', f.runDir, '--model', 'claude-sonnet-5'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /already recorded.*do not start a second auditor/i);
});

test('an answer is bound to the sample of the recorded launch: a sample changed after the launch is refused', async (t) => {
  const f = await run(t);
  const doc = await blindAudit(f.desc, { auth: f.auth });
  const answer = path.join(f.runDir, 'phase3', BLIND_ANSWER);
  const bind = await launched(f, doc);
  doc.samples.reverse();
  await fs.writeFile(path.join(f.runDir, 'phase3', BLIND_FILE), JSON.stringify(doc));
  const answers = doc.samples.map((s) => ({ id: s.id, verdict: 'clean' }));
  await fs.writeFile(answer, JSON.stringify({ ...bind, sample: sampleDigest(doc.samples), answers }));
  const got = await blindAudit(f.desc, { auth: f.auth });
  assert.equal(got.status, 'ANSWER_INVALID');
  assert.match(got.problems[0], /^unbound answer: the sample changed since the recorded launch/);
});

test('a launch record without a sample digest is accepted and the line says the sample was not recorded at launch', async (t) => {
  const f = await run(t);
  const doc = await blindAudit(f.desc, { auth: f.auth });
  const bind = await launched(f, doc);
  const events = (await attempts(f)).map((e) => (e.event === 'begin' ? { ...e, payload: JSON.stringify({ model: bind.model }) } : e));
  await fs.writeFile(path.join(f.runDir, 'attempts.jsonl'), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`);
  await fs.writeFile(path.join(f.runDir, 'phase3', BLIND_ANSWER), JSON.stringify({ ...bind, answers: doc.samples.map((s) => ({ id: s.id, verdict: 'clean' })) }));
  const got = await blindAudit(f.desc, { auth: f.auth });
  assert.equal(got.status, 'DONE');
  assert.equal(got.sampleAtLaunch, false);
  assert.match(summarizeBlind(got).line, /sample not recorded at launch/);
});

test('node blind-audit.mjs launch refuses a missing model or run folder and says why', async () => {
  const { spawnSync } = await import('node:child_process');
  const script = new URL('../blind-audit.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const usage = spawnSync(process.execPath, [script, 'launch', '--run-dir', os.tmpdir()], { encoding: 'utf8' });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /usage: node blind-audit\.mjs launch --run-dir/);
  const missing = spawnSync(process.execPath, [script, 'launch', '--run-dir', path.join(os.tmpdir(), 'no-such-run-folder'), '--model', 'm1'], { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /^blind-audit: /);
});
