import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { run } from '../review-run.mjs';
import { exchangeOf } from '../run-stats.mjs';

async function cli(...argv) {
  let out = '';
  let err = '';
  const code = await run(argv, { stdout: { write: (c) => { out += c; } }, stderr: { write: (c) => { err += c; } } });
  return { code, out, err };
}

const usage = (output, calls = 1) => ({ source: 'summed-per-call', input_tokens: 100, cached_input_tokens: 5000, cache_write_input_tokens: 400, output_tokens: output, calls });

// One synthetic run folder: findings by seat, author outcomes in report-notes.md, a manifest with seat usage and an exchange record.
async function makeRun(root, rel, { skill = 'cross-review', target, findings, notes, exchange, models = ['claude-a', 'gpt-b'], outputs = [1000, 2000], manifest = true, auditor }) {
  const dir = path.join(root, rel);
  await fs.mkdir(path.join(dir, 'phase3'), { recursive: true });
  await fs.writeFile(path.join(dir, 'run.json'), JSON.stringify({ skill, targetDir: target, seatA: { provider: 'anthropic', model: models[0] }, seatB: { provider: 'openai', model: models[1] }, ...(auditor ? { auditor: { provider: auditor.provider ?? 'anthropic', model: auditor.model } } : {}) }));
  await fs.writeFile(path.join(dir, 'phase3', 'findings.json'), JSON.stringify({ findings }));
  if (notes !== undefined) await fs.writeFile(path.join(dir, 'phase3', 'report-notes.md'), notes);
  if (manifest) {
    const m = {
      reviewers: [
        { role: 'A', provider: 'anthropic', model_requested: models[0], model_resolved: models[0], usage: usage(outputs[0]) },
        { role: 'B', provider: 'anthropic', model_requested: models[1], model_resolved: models[1], usage: usage(outputs[1]) },
      ],
    };
    if (exchange !== undefined) m.exchange = exchange;
    await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(m));
  }
  return dir;
}

const finding = (id, origins, result, extra = {}) => ({ id, origins, severity: 'HIGH', final_state: result === 'REFUTED' ? 'settled-refuted' : 'settled-agree', summary: `SUMMARY-TEXT-${id}`, evidence: [`CODE-SNIPPET-${id} x.mjs:1`], auditor_check: { result }, ...extra });

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rstats-'));
  const runs = path.join(root, 'runs');
  const repoX = path.join(root, 'repoX');
  const repoY = path.join(root, 'repoY');
  await makeRun(runs, 'one', {
    target: repoX,
    findings: [finding('F1', ['A1'], 'CONFIRMED'), finding('F2', ['B1'], 'CONFIRMED'), finding('F3', ['A2', 'B2'], 'CONFIRMED'), finding('F4', ['B3'], 'REFUTED'), finding('F5', ['A3'], 'CONFIRMED')],
    notes: '## Finding status\n- F1: fixed\n- F2: wrong: not a bug\n- F3: decided: accepted risk\n',
    exchange: { blinded: true, flips: { concede: 4, without_new_evidence: ['A1'] } },
  });
  await makeRun(runs, 'sub/two', { skill: 'pair-review', target: repoY, findings: [finding('F1', ['A1'], 'CONFIRMED')], exchange: { blinded: false } });
  return { root, runs, repoX, repoY };
}

const tree = async (dir) => (await fs.readdir(dir, { recursive: true })).sort().join('|');

test('stats counts findings, auditor results and author outcomes per skill and per seat model', async () => {
  const s = await fixture();
  const before = await tree(s.runs);
  const r = await cli('stats', '--runs-root', s.runs, '--json');
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.runs, 2);
  const cr = j.skills['cross-review'];
  assert.deepEqual([cr.findings, cr.confirmed, cr.refuted, cr.withOutcome, cr.awaitingOutcome], [5, 4, 1, 3, 1]);
  assert.deepEqual([cr.outcomes.fixed, cr.outcomes.wrong, cr.outcomes.decided], [1, 1, 1]);
  assert.equal(cr.precision, 0.667, 'precision = (fixed + decided) / findings with an outcome = 2 of 3');
  assert.equal(cr.fixRate, 0.2, 'fix rate = fixed / findings raised = 1 of 5');
  assert.equal(cr.runsWithoutOutcome, 0);
  assert.equal(j.skills['pair-review'].runsWithoutOutcome, 1);
  assert.equal(j.skills['pair-review'].precision, null);
  // Seat A raised F1, F3, F5; seat B raised F2, F3, F4.
  const a = j.seatModels['anthropic/claude-a'];
  assert.deepEqual([a.findings, a.confirmed, a.withOutcome], [4, 4, 2]);
  assert.deepEqual([a.outcomes.fixed, a.outcomes.decided], [1, 1]);
  const b = j.seatModels['anthropic/gpt-b'];
  assert.deepEqual([b.findings, b.confirmed, b.refuted, b.withOutcome], [3, 2, 1, 2]);
  // Seat A of run one: new input 100 + 400 write + output 1000 = 1500 tokens, plus 1500 for run two; per confirmed over both runs.
  assert.equal(a.tokens, 3000);
  assert.equal(a.tokensPerConfirmed, 750);
  assert.equal(a.tokensPerFixed, 3000);
  assert.equal(await tree(s.runs), before, 'stats writes nothing under the runs root');
});

test('stats says when the sample is too small and when it is not', async () => {
  const s = await fixture();
  const small = await cli('stats', '--runs-root', s.runs);
  assert.match(small.out, /SAMPLE TOO SMALL to mean anything: 2 run\(s\), fewer than 5; 3 finding\(s\) with an author outcome, fewer than 20/);
  assert.equal(JSON.parse((await cli('stats', '--runs-root', s.runs, '--json')).out).sample.tooSmall, true);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rstats-big-'));
  const many = Array.from({ length: 22 }, (_, i) => finding(`F${i + 1}`, ['A1'], 'CONFIRMED'));
  const notes = `## Finding status\n${many.map((f) => `- ${f.id}: fixed`).join('\n')}\n`;
  for (let i = 0; i < 5; i++) await makeRun(root, `r${i}`, { target: s.repoX, findings: i === 0 ? many : [finding('F1', ['A1'], 'CONFIRMED')], notes: i === 0 ? notes : '## Finding status\n- F1: fixed\n' });
  const big = await cli('stats', '--runs-root', root);
  assert.doesNotMatch(big.out, /SAMPLE TOO SMALL/);
  assert.equal(JSON.parse((await cli('stats', '--runs-root', root, '--json')).out).sample.tooSmall, false);
});

test('stats prints counts and ids only, never finding text or code', async () => {
  const s = await fixture();
  for (const argv of [['stats', '--runs-root', s.runs], ['stats', '--runs-root', s.runs, '--json']]) {
    const r = await cli(...argv);
    assert.doesNotMatch(r.out + r.err, /SUMMARY-TEXT|CODE-SNIPPET|x\.mjs/);
  }
});

test('stats filters by repository and skips an unreadable run folder by name', async () => {
  const s = await fixture();
  const dir = path.join(s.runs, 'broken');
  await fs.mkdir(path.join(dir, 'phase3'), { recursive: true });
  await fs.writeFile(path.join(dir, 'run.json'), '{nope');
  await fs.writeFile(path.join(dir, 'phase3', 'findings.json'), '{}');
  const r = await cli('stats', '--runs-root', s.runs, '--repo', s.repoY, '--json');
  const j = JSON.parse(r.out);
  assert.equal(j.runs, 1);
  assert.deepEqual(Object.keys(j.skills), ['pair-review']);
  assert.deepEqual(j.skipped, ['broken']);
  assert.match(r.err, /skipping broken/);
});

test('stats shows the exchange per run, and "not recorded" when the manifest has no record', async () => {
  const s = await fixture();
  await makeRun(s.runs, 'three', { target: s.repoX, findings: [finding('F1', ['A1'], 'CONFIRMED')], manifest: false });
  await makeRun(s.runs, 'four', { target: s.repoX, findings: [finding('F1', ['A1'], 'CONFIRMED')], exchange: { ran: true, changed: 2, flips: { concede: 9, without_new_evidence: [] } } });
  const j = JSON.parse((await cli('stats', '--runs-root', s.runs, '--json')).out);
  const text = Object.fromEntries(j.perRun.map((r) => [r.run, r.exchange.text]));
  assert.equal(text.one, 'ran; 4 concession(s), 1 without new evidence');
  assert.equal(text['sub/two'], 'not run');
  assert.equal(text.three, 'not recorded');
  assert.equal(text.four, 'ran; 2 concession(s), 0 without new evidence');
  assert.match((await cli('stats', '--runs-root', s.runs)).out, /three: cross-review, 1 finding\(s\).*exchange not recorded/);
  assert.deepEqual(exchangeOf({ exchange: { auditor: 'none' } }), { recorded: false, text: 'not recorded' });
  assert.equal(exchangeOf({ exchange: { ran: true } }).text, 'ran; what it changed is not recorded');
});

test('stats takes --runs-root and refuses anything else', async () => {
  assert.equal((await cli('stats')).code, 2);
  assert.equal((await cli('stats', '--runs-root')).code, 2);
  assert.equal((await cli('stats', '--runs-root', os.tmpdir(), '--bogus')).code, 2);
  const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'rstats-empty-'));
  const r = await cli('stats', '--runs-root', empty);
  assert.equal(r.code, 0);
  assert.match(r.out, /0 finished run\(s\)/);
  assert.match(r.out, /SAMPLE TOO SMALL/);
});

test('stats classifies the auditor model against the seats and splits confirm rates by single-seat findings', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rstats-aud-'));
  const repo = path.join(root, 'repo');
  const fs3 = [finding('F1', ['A1'], 'CONFIRMED'), finding('F2', ['A2'], 'REFUTED'), finding('F3', ['B1'], 'CONFIRMED'), finding('F4', ['A3', 'B2'], 'CONFIRMED')];
  await makeRun(root, 'same-a', { target: repo, findings: fs3, auditor: { model: 'claude-a' } });
  await makeRun(root, 'same-b', { target: repo, findings: [finding('F1', ['B1'], 'CONFIRMED')], auditor: { provider: 'openai', model: 'gpt-b' } });
  await makeRun(root, 'other', { target: repo, findings: [finding('F1', ['A1'], 'CONFIRMED')], auditor: { model: 'claude-z' } });
  await makeRun(root, 'missing', { target: repo, findings: [finding('F1', ['B1'], 'REFUTED')] });
  const j = JSON.parse((await cli('stats', '--runs-root', root, '--json')).out);
  const c = j.auditorSameAs;
  assert.deepEqual(['A', 'B', 'none', 'unknown'].map((k) => c[k].runs), [1, 1, 1, 1]);
  assert.deepEqual(c.A.onlyA, { findings: 2, confirmed: 1, confirmRate: 0.5 });
  assert.deepEqual(c.A.onlyB, { findings: 1, confirmed: 1, confirmRate: 1 });
  assert.deepEqual(c.B.onlyB, { findings: 1, confirmed: 1, confirmRate: 1 });
  assert.equal(c.B.onlyA.confirmRate, null);
  assert.deepEqual(c.none.onlyA, { findings: 1, confirmed: 1, confirmRate: 1 });
  assert.deepEqual(c.unknown.onlyB, { findings: 1, confirmed: 0, confirmRate: 0 });
  const text = (await cli('stats', '--runs-root', root)).out;
  assert.match(text, /auditor same as seat A: 1 run\(s\); only seat A 1 of 2 \(50%\), only seat B 1 of 1 \(100%\)/);
  assert.match(text, /auditor same as unknown: 1 run\(s\)/);
});

test('stats reports unknown, not a crash, when the auditor or a seat model is missing', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rstats-aud2-'));
  const dir = await makeRun(root, 'nomodel', { target: path.join(root, 'repo'), findings: [finding('F1', ['A1'], 'CONFIRMED')], auditor: { model: 'claude-a' }, manifest: false });
  const desc = JSON.parse(await fs.readFile(path.join(dir, 'run.json'), 'utf8'));
  desc.seatB = { provider: 'openai' };
  desc.auditor = { provider: 'openai', model: 'gpt-q' };
  await fs.writeFile(path.join(dir, 'run.json'), JSON.stringify(desc));
  const j = JSON.parse((await cli('stats', '--runs-root', root, '--json')).out);
  assert.equal(j.auditorSameAs.unknown.runs, 1);
  assert.equal(j.runs, 1);
});

test('stats splits outcomes by review stage with a fixed precedence, counts deciders, step 0 and interventions', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rstats-stage-'));
  const disputed = { peer_responses: [{ claim: 'A1', response: 'disputed-with-counter-fact', counter_fact: 'COUNTER-TEXT' }] };
  const conceded = { peer_responses: [{ claim: 'A1', response: 'conceded' }] };
  const both = { independently_discovered: true };
  const findings = [
    finding('F1', ['A1'], 'REFUTED', { ...disputed, ...both }),
    finding('F2', ['A2'], 'CONFIRMED', { ...disputed, ...both }),
    finding('F3', ['A3', 'B1'], 'CONFIRMED', { ...conceded, ...both }),
    finding('F4', ['B2'], 'CONFIRMED', conceded),
    finding('F5', ['B3'], 'CONFIRMED'),
    finding('F6', ['B4'], 'REFUTED', both),
  ];
  const dir = await makeRun(root, 'one', { target: path.join(root, 'repo'), findings, notes: '## Finding status\n- F1: wrong: no (by owner)\n- F2: fixed (by agent)\n- F3: fixed\n- F4: decided: keep (by owner)\n| F6 | intentional (by agent) |\n' });
  const manifest = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'));
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ ...manifest, step0: { ran: true, findings: 3, fixed_before_review: 2 }, interventions: 2 }));
  const two = await makeRun(root, 'two', { target: path.join(root, 'repo'), findings: [] });
  const m2 = JSON.parse(await fs.readFile(path.join(two, 'manifest.json'), 'utf8'));
  await fs.writeFile(path.join(two, 'manifest.json'), JSON.stringify({ ...m2, step0: { ran: false, findings: null, fixed_before_review: null }, interventions: 1 }));
  await makeRun(root, 'three', { target: path.join(root, 'repo'), findings: [], manifest: false });

  const j = JSON.parse((await cli('stats', '--runs-root', root, '--json')).out);
  const s = j.stages;
  assert.deepEqual(Object.keys(s), ['auditor-refuted', 'peer-disputed', 'both seats', 'one seat only']);
  assert.deepEqual(Object.values(s).map((v) => v.findings), [2, 1, 1, 2]);
  const words = (v) => Object.fromEntries(Object.entries(v.outcomes).filter(([, n]) => n > 0));
  assert.deepEqual(words(s['auditor-refuted']), { wrong: 1, intentional: 1 });
  assert.deepEqual(words(s['peer-disputed']), { fixed: 1 });
  assert.deepEqual(words(s['both seats']), { fixed: 1 });
  assert.deepEqual(words(s['one seat only']), { decided: 1 });
  assert.deepEqual(j.decidedBy, { owner: 2, agent: 2, unrecorded: 1 });
  assert.deepEqual(j.step0, { recorded: 2, ran: 1 });
  assert.deepEqual(j.interventions, { recorded: 2, total: 3 });

  const text = (await cli('stats', '--runs-root', root)).out;
  assert.match(text, /by review stage .*\(only 5 outcome\(s\): too few to read\):/);
  assert.match(text, /^ {2}auditor-refuted: 2 finding\(s\); wrong 1, intentional 1$/m);
  assert.match(text, /^ {2}one seat only: 2 finding\(s\); decided 1$/m);
  assert.match(text, /^outcomes decided by: owner 2, agent 2, unrecorded 1$/m);
  assert.match(text, /ran in 1 of 2 run\(s\) that recorded it; manual interventions: 3 in 2 run\(s\)/);
  assert.doesNotMatch(text, /COUNTER-TEXT/);
});
