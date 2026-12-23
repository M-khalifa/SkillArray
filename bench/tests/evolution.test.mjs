// Tests for ../evolution.mjs: the synthetic fixture with hand-checked numbers, invalid inputs, determinism, CLI.
// Run: node --test bench/tests/evolution.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildPlan, buildReport, claimEvent, importRuns, renderMarkdown, signTest, writeDemo } from '../evolution.mjs';

const SCRIPT = fileURLToPath(new URL('../evolution.mjs', import.meta.url));
const cli = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

async function tmpRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'bench-evolution-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function demo(t) {
  const root = await tmpRoot(t);
  await writeDemo(root, 17);
  return root;
}
const cellFile = (root, id, name) => path.join(root, 'cases', id, 'trial-1', `${name}.json`);
async function edit(file, change) {
  const value = JSON.parse(await readFile(file, 'utf8'));
  change(value);
  await writeFile(file, JSON.stringify(value));
}
const cellOf = (report, id) => report.cells.find((c) => c.case_id === id);
const row = (s) => [`${s.tp}/${s.fp}/${s.fn}`, s.recall?.fraction ?? null, s.precision?.fraction ?? null, s.f1?.fraction ?? null];
const fractions = (d) => Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v?.fraction ?? null]));

test('accept-1: exact TP/FP/FN, recall, precision, F1, deltas, severe misses and raw burden', async (t) => {
  const c = cellOf(await buildReport(await demo(t)), 'accept-1');
  assert.deepEqual(row(c.paths.U), ['2/1/1', '2/3', '2/3', '2/3']);
  assert.deepEqual(row(c.paths.A), ['2/0/1', '2/3', '1', '4/5']);
  assert.deepEqual(row(c.paths.X), ['1/0/2', '1/3', '1', '1/2']);
  assert.deepEqual(row(c.paths.seat_A), ['2/1/1', '2/3', '2/3', '2/3']);
  assert.deepEqual(row(c.paths.seat_B), ['1/1/2', '1/3', '1/2', '2/5']);
  assert.equal(c.paths.U.surfaced_claims, 5);
  assert.equal(c.paths.U.duplicate_claims, 2);
  assert.deepEqual(fractions(c.deltas['X-A']), { recall: '-1/3', fp: '0', f1: '-3/10', severe_missed: '1' });
  assert.deepEqual(fractions(c.deltas['A-U']), { recall: '0', fp: '-1', f1: '2/15', severe_missed: '0' });
  assert.deepEqual(fractions(c.deltas['X-U']), { recall: '-1/3', fp: '-1', f1: '-1/6', severe_missed: '1' });
  assert.deepEqual([c.paths.U, c.paths.A, c.paths.X].map((p) => p.severe_missed), [0, 0, 1]);
});

test('accept-1: transition events per claim', async (t) => {
  const c = cellOf(await buildReport(await demo(t)), 'accept-1');
  assert.deepEqual(c.transitions.map((x) => [x.claim_id, x.exchange, x.event_A, x.event_X]), [
    ['A:1', 'disputed', 'kept-valid', 'rescued'],
    ['A:2', 'none', 'kept-valid', 'lost-by-audit'],
    ['A:3', 'disputed', 'removed-false-alarm', 'removed-false-alarm'],
    ['B:1', 'none', 'kept-valid', 'lost-by-audit'],
    ['B:2', 'none', 'removed-false-alarm', 'removed-false-alarm'],
  ]);
});

test('claimEvent: disputed and rejected is lost-after-dispute; agreed and rejected is lost-by-audit; false and unresolved claims', () => {
  assert.equal(claimEvent('valid', 'disputed', 'reject'), 'lost-after-dispute');
  assert.equal(claimEvent('valid', 'agreed', 'reject'), 'lost-by-audit');
  assert.equal(claimEvent('extra', 'agreed', 'keep'), 'kept-valid');
  assert.equal(claimEvent('extra', 'disputed', 'keep'), 'rescued');
  assert.equal(claimEvent('false', 'agreed', 'keep'), 'kept-false-alarm');
  assert.equal(claimEvent('unresolved', 'none', 'keep'), 'kept-unresolved');
});

test('clean, silent and same-decision cells; excluded rate_limited cell; unknown cost stays unknown', async (t) => {
  const report = await buildReport(await demo(t));
  assert.equal(report.synthetic, true);
  assert.deepEqual(report.aggregate.clean_false_alarms, [{ case_id: 'clean-1', trial: 1, U: 1, A: 0, X: 0 }]);
  for (const p of ['U', 'A', 'X']) assert.equal(cellOf(report, 'clean-1').paths[p].recall, null);

  const silent = cellOf(report, 'silent-1');
  for (const p of ['U', 'A', 'X']) {
    assert.deepEqual(row(silent.paths[p]), ['0/0/1', '0', null, '0']);
    assert.equal(silent.paths[p].surfaced_claims, 0);
  }
  assert.deepEqual(silent.notes, ['no-finding run: blind-audit branch not simulated']);

  const same = cellOf(report, 'same-1');
  assert.deepEqual(fractions(same.deltas['X-A']), { recall: '0', fp: '0', f1: '0', severe_missed: '0' });
  assert.equal(same.paths.U.extra, 1);
  assert.equal(same.paths.U.precision.fraction, '1');
  assert.equal(same.paths.U.actionable_precision.fraction, '1');

  assert.deepEqual(report.excluded, [{ case_id: 'limited-1', trial: 1, reasons: ['arm-X rate_limited'] }]);
  assert.equal(report.aggregate.completed_cells, 4);
  assert.equal(report.aggregate.planned_cells, 5);
  assert.equal(report.aggregate.mean_deltas['X-A'].recall.mean.fraction, '-1/9');
  assert.equal(report.aggregate.mean_deltas['X-A'].recall.cases, 3);
  assert.equal(report.aggregate.mean_deltas['A-U'].fp.mean.fraction, '-1/2');
  assert.match(report.aggregate.x_minus_a_recall_interval.note, /too few cases/);

  const { cost } = report.aggregate;
  assert.deepEqual(cost.X.cost_usd, { sum: 0.39, metered: 3 });
  assert.equal(cost.X.records, 5);
  assert.deepEqual(cost['X-A'].cost_usd, { sum: 0.24, metered_pairs: 3, pairs: 4 });
  assert.match(renderMarkdown(report), /SYNTHETIC/);
});

test('usage unknown in every run: null sum, never zero', async (t) => {
  const root = await demo(t);
  for (const id of ['accept-1', 'clean-1', 'same-1', 'silent-1', 'limited-1']) await edit(cellFile(root, id, 'arm-X'), (a) => { a.usage = null; });
  const { cost } = (await buildReport(root)).aggregate;
  assert.deepEqual(cost.X.cost_usd, { sum: null, metered: 0 });
  assert.deepEqual(cost['X-A'].cost_usd, { sum: null, metered_pairs: 0, pairs: 4 });
});

test('a missing arm file excludes the cell; a failed arm needs no decisions', async (t) => {
  const root = await demo(t);
  await rm(cellFile(root, 'same-1', 'arm-A'));
  await edit(cellFile(root, 'clean-1', 'arm-A'), (a) => { a.status = 'failed'; delete a.decisions; });
  const report = await buildReport(root);
  assert.deepEqual(report.excluded.map((c) => [c.case_id, c.reasons]), [['clean-1', ['arm-A failed']], ['limited-1', ['arm-X rate_limited']], ['same-1', ['arm-A missing']]]);
});

test('invalid inputs exit 1 with a message', async (t) => {
  const base = await demo(t);
  const cases = [
    [(r) => edit(cellFile(r, 'accept-1', 'phase1'), (p) => { p.seats.A[1].id = 'A:1'; }), /duplicate claim id A:1/],
    [(r) => edit(cellFile(r, 'accept-1', 'truth'), (v) => { delete v.claims[0].label; }), /A:1 has a missing or unknown label/],
    [(r) => edit(cellFile(r, 'accept-1', 'truth'), (v) => { v.claims.pop(); }), /claim B:2 is missing/],
    [(r) => edit(cellFile(r, 'accept-1', 'arm-X'), (a) => { a.decisions.pop(); }), /arm-X\.json: claim B:2 is missing/],
    [(r) => edit(cellFile(r, 'accept-1', 'arm-A'), (a) => { a.decisions.push({ claim_id: 'B:9', audit: 'keep' }); }), /unknown claim id B:9/],
    [(r) => edit(cellFile(r, 'accept-1', 'arm-A'), (a) => { a.decisions.push(a.decisions[0]); }), /duplicate claim id A:1/],
    [(r) => edit(cellFile(r, 'accept-1', 'arm-X'), (a) => { a.target_digest = 'other'; }), /target_digest differs/],
    [(r) => edit(path.join(r, 'plan.json'), (p) => { p.cases.push(p.cases[0]); }), /cell appears twice/],
    [(r) => edit(path.join(r, 'plan.json'), (p) => { p.synthetic = false; }), /marked synthetic/],
    [(r) => mkdir(path.join(r, 'cases', 'accept-1', 'trial-01')), /trial-01 is not in plan/],
    [(r) => rm(cellFile(r, 'accept-1', 'truth')), /truth\.json is missing/],
  ];
  for (const [change, message] of cases) {
    const root = await tmpRoot(t);
    await cp(base, root, { recursive: true });
    await change(root);
    const run = cli('report', '--run', root);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, message);
  }
});

test('report is byte-identical across runs and folders, and a real run carries no synthetic notice', async (t) => {
  const first = await demo(t);
  const second = await demo(t);
  const [o1, o2, o3] = [await tmpRoot(t), await tmpRoot(t), await tmpRoot(t)];
  for (const [run, out] of [[first, o1], [first, o2], [second, o3]]) assert.equal(cli('report', '--run', run, '--out', out).status, 0);
  for (const name of ['report.json', 'report.md']) {
    const a = await readFile(path.join(o1, name), 'utf8');
    assert.equal(await readFile(path.join(o2, name), 'utf8'), a);
    assert.equal(await readFile(path.join(o3, name), 'utf8'), a);
  }
  await edit(path.join(first, 'plan.json'), (p) => { p.synthetic = false; });
  for (const id of ['accept-1', 'clean-1', 'limited-1', 'same-1', 'silent-1']) {
    for (const name of ['phase1', 'arm-A', 'arm-X', 'truth']) await edit(cellFile(first, id, name), (v) => { delete v.synthetic; });
  }
  const real = await buildReport(first);
  assert.equal(real.notice, null);
  assert.doesNotMatch(renderMarkdown(real), /synthetic/i);
});

test('five or more defect cases give a seeded, repeatable family-bootstrap interval', async (t) => {
  const root = await demo(t);
  const source = path.join(root, 'cases', 'accept-1');
  const names = ['accept-1', 'same-1', 'silent-1', 'p-1', 'p-2'];
  for (const id of ['p-1', 'p-2']) await cp(source, path.join(root, 'cases', id), { recursive: true });
  await edit(path.join(root, 'plan.json'), (p) => {
    for (const id of ['p-1', 'p-2']) p.cases.push({ case_id: id, family: id, split: 'dev', kind: 'defect', trials: 1 });
  });
  const report = await buildReport(root);
  const interval = report.aggregate.x_minus_a_recall_interval;
  assert.equal(interval.cases, names.length);
  assert.equal(interval.families, 5);
  assert.equal(report.aggregate.mean_deltas['X-A'].recall.mean.fraction, '-1/5');
  assert.ok(interval.lower >= -1 / 3 - 1e-6 && interval.lower < -0.2 && interval.upper > -0.2 && interval.upper <= 0, JSON.stringify(interval));
  assert.deepEqual((await buildReport(root)).aggregate.x_minus_a_recall_interval, interval);
});

test('plan: pilot estimate, --out writes plan.json once', async (t) => {
  const plan = await buildPlan('pilot', 17);
  assert.equal(plan.model_calls_estimate.per_cell_total, 6);
  assert.equal(plan.model_calls_estimate.total, 6 * plan.cells.length);
  const root = await tmpRoot(t);
  assert.equal(cli('plan', '--suite', 'pilot', '--seed', '17', '--out', root).status, 0);
  assert.equal(cli('plan', '--suite', 'pilot', '--seed', '17', '--out', root).status, 1);
});

test('CLI: demo runs, help exits 0, usage errors exit 2, demo will not overwrite a real experiment', async (t) => {
  const root = await tmpRoot(t);
  const run = cli('demo', '--seed', '17', '--out', root);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /SYNTHETIC/);
  for (const args of [['--help'], ['plan', '--help'], ['demo', '--help'], ['report', '--help'], ['import', '--help']]) assert.equal(cli(...args).status, 0);
  for (const args of [[], ['nope'], ['report'], ['report', '--run', root, '--bogus'], ['demo', '--seed', 'x', '--out', root], ['plan', '--suite', 'nope', '--seed', '1']]) {
    assert.equal(cli(...args).status, 2, args.join(' '));
  }
  await edit(path.join(root, 'plan.json'), (p) => { p.synthetic = false; });
  assert.equal(cli('demo', '--seed', '17', '--out', root).status, 1);
});

async function addCopies(root, source, ids) {
  for (const id of ids) await cp(path.join(root, 'cases', source), path.join(root, 'cases', id), { recursive: true });
  await edit(path.join(root, 'plan.json'), (p) => {
    for (const id of ids) p.cases.push({ case_id: id, family: id, split: 'dev', kind: 'defect', trials: 1 });
  });
}

test('every case with the same X-A delta gives no interval: zero width is not equivalence', async (t) => {
  const root = await demo(t);
  await rm(path.join(root, 'cases', 'accept-1'), { recursive: true });
  await edit(path.join(root, 'plan.json'), (p) => { p.cases = p.cases.filter((c) => c.case_id !== 'accept-1'); });
  await addCopies(root, 'same-1', ['s-2', 's-3', 's-4', 's-5']);
  const report = await buildReport(root);
  const interval = report.aggregate.x_minus_a_recall_interval;
  assert.equal(interval.degenerate, true);
  assert.equal(interval.lower, undefined);
  assert.match(interval.note, /every case has X-A recall 0.*not evidence of equivalence/);
  assert.doesNotMatch(renderMarkdown(report), /bootstrap 0 to 0/);
});

test('unit discordance: distinct items kept by A only, X only or both, with an exact sign test', async (t) => {
  const { unit_discordance: d } = (await buildReport(await demo(t))).aggregate;
  // accept-1: D1 kept by both, D2 kept by A only, F rejected by both; clean-1: G rejected by both; same-1: D1 and the extra kept by both.
  assert.deepEqual(d.valid, { both: 3, A_only: 1, X_only: 0, neither: 0, sign_test_p: 1 });
  assert.deepEqual(d.false, { both: 0, A_only: 0, X_only: 0, neither: 2, sign_test_p: null });
  assert.equal(d.cells, 4);
  // X keeps D2 through A:2 alone: the item is still kept by both paths.
  const root = await demo(t);
  await edit(cellFile(root, 'accept-1', 'arm-X'), (a) => { a.decisions.find((x) => x.claim_id === 'A:2').audit = 'keep'; });
  assert.deepEqual((await buildReport(root)).aggregate.unit_discordance.valid, { both: 4, A_only: 0, X_only: 0, neither: 0, sign_test_p: null });
});

test('signTest: exact two-sided binomial p on discordant counts', () => {
  assert.equal(signTest(0, 0), null);
  assert.equal(signTest(6, 0), 0.03125);
  assert.equal(signTest(0, 6), 0.03125);
  assert.equal(signTest(3, 3), 1);
  assert.equal(signTest(5, 1), 0.21875);
});

test('an unlabelled case is never scored, but its arm decisions and Phase 1 cost count in activity', async (t) => {
  const root = await demo(t);
  await edit(path.join(root, 'plan.json'), (p) => { p.cases.find((c) => c.case_id === 'accept-1').kind = 'unlabelled'; });
  await rm(cellFile(root, 'accept-1', 'truth'));
  await rm(cellFile(root, 'accept-1', 'arm-A'));
  await edit(cellFile(root, 'accept-1', 'phase1'), (p) => { p.seats.A[0].file = null; p.usage = { input_tokens: 2000, output_tokens: 200, cost_usd: null }; });
  const report = await buildReport(root);
  assert.deepEqual(report.excluded.find((c) => c.case_id === 'accept-1').reasons, ['arm-A missing', 'unlabelled']);
  const { activity } = report.aggregate;
  assert.deepEqual(activity.X.accept, undefined);
  assert.deepEqual(activity.X, { cells: 4, claims: 8, keep: 3, reject: 5, exchange: { agreed: 0, disputed: 3, none: 5 }, rejected_by_exchange: { agreed: 0, disputed: 2, none: 3 } });
  assert.deepEqual(activity.A, { cells: 4, claims: 4, keep: 3, reject: 1 });
  assert.deepEqual(report.aggregate.cost.phase1.input_tokens, { sum: 2000, metered: 1 });
  assert.equal(report.aggregate.cost.phase1.records, 5);
  assert.match(renderMarkdown(report), /## Activity/);
});

async function fakeRun(root, name, { mode = 'adversarial' } = {}) {
  const dir = path.join(root, 'runs', name);
  await mkdir(path.join(dir, 'phase1', 'original'), { recursive: true });
  await mkdir(path.join(dir, 'phase3'), { recursive: true });
  const seat = (s, n) => `# Seat ${s} findings\n\n${Array.from({ length: n }, (_, i) => `## ${s}${i + 1} [AC-1] \u2014 synthetic claim ${s}${i + 1}\nSeverity: ${i === 0 ? 'HIGH' : 'LOW'}\nEvidence:\napp.js:${10 * (i + 1)} synthetic\n`).join('\n')}`;
  await writeFile(path.join(dir, 'phase1', 'original', 'A-findings.md'), seat('A', 2));
  await writeFile(path.join(dir, 'phase1', 'original', 'B-findings.md'), seat('B', 1));
  await writeFile(path.join(dir, 'phase1', 'A-findings.md'), `${seat('A', 2)}\nappended exchange text\n`);
  await writeFile(path.join(dir, 'phase1', 'B-findings.md'), seat('B', 1));
  const findings = [
    { id: 'F1', origins: ['A1', 'B1'], final_state: 'settled-agree', peer_responses: [{ claim: 'A1', response: 'conceded' }, { claim: 'B1', response: 'conceded' }] },
    { id: 'F2', origins: ['A2'], final_state: 'settled-refuted', peer_responses: [{ claim: 'A2', response: 'disputed-with-counter-fact' }] },
  ];
  await writeFile(path.join(dir, 'phase3', 'findings.json'), JSON.stringify({ findings }));
  const call = (i, o) => ({ input_tokens: i, cached_input_tokens: 1000, cache_write_input_tokens: 5, output_tokens: o });
  const codex = (i, cached, o) => ({ input_tokens: i, cached_input_tokens: cached, output_tokens: o });
  // The builder's shape: a seat with one call has only "usage"; a seat with two also has "usage_per_call".
  const seatEntry = (role, provider, calls, total) => (mode === 'none' ? { role, provider, usage: calls[0] } : { role, provider, usage: total, usage_per_call: calls });
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({
    mode,
    status: 'completed',
    reviewers: [
      seatEntry('A', 'anthropic', [call(10, 20), call(1, 2)], { input_tokens: 11, cached_input_tokens: 2000, cache_write_input_tokens: 10, output_tokens: 22 }),
      seatEntry('B', 'openai', [codex(500, 400, 30), codex(50, 40, 3)], codex(550, 440, 33)),
    ],
    actors: [{ role: 'auditor', provider: 'anthropic', model_resolved: 'claude-test-1', usage: call(7, 9) }],
  }));
  for (const [phase, role] of [['phase1', 'A'], ['phase1', 'B'], ...(mode === 'none' ? [] : [['phase2', 'A'], ['phase2', 'B']])]) await resultFile(dir, phase, role);
  return dir;
}

async function resultFile(dir, phase, role, name = 'result.json', status = 'completed') {
  await mkdir(path.join(dir, phase, role), { recursive: true });
  await writeFile(path.join(dir, phase, role, name), JSON.stringify({ status }));
}

const cellJson = (out, id, name) => readFile(path.join(out, 'cases', id, 'trial-1', `${name}.json`), 'utf8').then(JSON.parse);
const snapshot = async (dir) => Object.fromEntries(await Promise.all((await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map(async (e) => {
  const file = path.join(e.parentPath, e.name);
  return [path.relative(dir, file), await readFile(file, 'utf8')];
})));
async function imported(t, change, options) {
  const root = await tmpRoot(t);
  const dir = await fakeRun(root, 'one', options);
  await change?.(dir);
  const out = path.join(root, 'exp');
  await importRuns([dir], out);
  return out;
}

test('import refuses a value it cannot map exactly', async (t) => {
  const findings = (change) => (dir) => edit(path.join(dir, 'phase3', 'findings.json'), (f) => change(f.findings));
  const manifest = (change) => (dir) => edit(path.join(dir, 'manifest.json'), change);
  const cases = [
    [findings((f) => { f[0].final_state = 'settled-agreed'; }), /finding F1 has an unknown final_state/],
    [findings((f) => { delete f[0].final_state; }), /finding F1 has an unknown final_state/],
    [findings((f) => { f[1].peer_responses[0].response = 'disputed'; }), /finding F2 has an unknown or repeated peer_responses entry/],
    [findings((f) => { f[0].peer_responses.push({ claim: 'A1', response: 'unaddressed' }); }), /finding F1 has an unknown or repeated peer_responses entry/],
    [findings((f) => { f.push({ id: 'F3', origins: [], final_state: 'settled-agree' }); }), /finding F3 has no origins/],
    [manifest((m) => { delete m.mode; }), /manifest\.json has a missing or unknown mode/],
    [manifest((m) => { m.mode = 'lite'; }), /manifest\.json has a missing or unknown mode/],
    [manifest((m) => { m.status = 'incomplete'; }), /status is not completed/],
    [manifest((m) => { delete m.status; }), /status is not completed/],
    [manifest((m) => { m.hashes = { findings_json: '0'.repeat(64) }; }), /findings\.json differs from the manifest/],
  ];
  for (const [change, message] of cases) await assert.rejects(imported(t, change), message);
});

test('import accepts an older run with no peer_responses, and a matching findings hash', async (t) => {
  const out = await imported(t, async (dir) => {
    const file = path.join(dir, 'phase3', 'findings.json');
    await edit(file, (f) => { for (const x of f.findings) delete x.peer_responses; });
    const bytes = await readFile(file);
    await edit(path.join(dir, 'manifest.json'), (m) => { m.hashes = { findings_json: createHash('sha256').update(bytes).digest('hex') }; });
  });
  assert.deepEqual((await cellJson(out, 'one', 'arm-X')).decisions.map((d) => d.exchange), ['none', 'none', 'none']);
});

test('import refuses an --out inside the repository by real path: a dotted name and a junction', async (t) => {
  const root = await tmpRoot(t);
  const repoRoot = path.join(root, 'repo');
  await mkdir(path.join(repoRoot, 'sub'), { recursive: true });
  const dir = await fakeRun(root, 'run');
  await assert.rejects(importRuns([dir], path.join(repoRoot, '..hidden'), { repoRoot }), /inside the SkillArray repository/);
  const link = path.join(root, 'link');
  await symlink(path.join(repoRoot, 'sub'), link, 'junction');
  await assert.rejects(importRuns([dir], path.join(link, 'exp'), { repoRoot }), /inside the SkillArray repository/);
  assert.deepEqual((await readdir(repoRoot, { recursive: true })).sort(), ['sub']);
});

test('import refuses an --out that is a run folder, inside one or around one', async (t) => {
  const root = await tmpRoot(t);
  const dir = await fakeRun(root, 'run');
  const before = await snapshot(dir);
  for (const out of [dir, path.join(dir, 'exp'), path.dirname(dir)]) await assert.rejects(importRuns([dir], out), /overlaps the run folder/);
  assert.deepEqual(await snapshot(dir), before);
});

test('import refuses a destination that is not empty, before any write', async (t) => {
  const root = await tmpRoot(t);
  const dir = await fakeRun(root, 'run');
  for (const [name, file] of [['report', 'report.md'], ['partial', 'cases/run/trial-1/arm-A.json']]) {
    const out = path.join(root, name);
    await mkdir(path.dirname(path.join(out, file)), { recursive: true });
    await writeFile(path.join(out, file), 'kept\n');
    const run = cli('import', '--run-dir', dir, '--out', out);
    assert.equal(run.status, 1, run.stdout);
    assert.match(run.stderr, /is not empty/);
    assert.deepEqual(await snapshot(out), { [path.normalize(file)]: 'kept\n' });
  }
});

test('import: the last claim takes no location from a later section, and a cut-off seat file is refused', async (t) => {
  const seat = (dir, s, text) => writeFile(path.join(dir, 'phase1', 'original', `${s}-findings.md`), text);
  const out = await imported(t, (dir) => seat(dir, 'B', '# Seat B findings\n\n## B1 [AC-1] - no location\nSeverity: LOW\nEvidence:\n```\n## not a heading\nnone\n```\n\n## Checks performed\nread app.js:99\nBlocked: none\n'));
  assert.deepEqual((await cellJson(out, 'one', 'phase1')).seats.B.map((c) => [c.file, c.line]), [[null, null]]);
  await assert.rejects(imported(t, (dir) => seat(dir, 'B', '# Seat B findings\n\n')), /B-findings\.md has no claim heading and no "## No findings"/);
  const empty = await imported(t, async (dir) => {
    await seat(dir, 'B', '# Seat B findings\n\n## No findings\n\nBlocked: none\n');
    await edit(path.join(dir, 'phase3', 'findings.json'), (f) => { f.findings[0].origins = ['A1']; f.findings[0].peer_responses.pop(); });
  });
  assert.deepEqual((await cellJson(empty, 'one', 'phase1')).seats.B, []);
});

test('import usage: a lite run in the builder shape is metered; arm A needs only the auditor', async (t) => {
  const lite = await imported(t, undefined, { mode: 'none' });
  assert.deepEqual((await cellJson(lite, 'one', 'phase1')).usage, { input_tokens: 115, output_tokens: 50, cost_usd: null });
  assert.deepEqual((await cellJson(lite, 'one', 'arm-A')).usage, { input_tokens: 12, output_tokens: 9, cost_usd: null });
  const unmetered = await imported(t, (dir) => edit(path.join(dir, 'manifest.json'), (m) => { delete m.reviewers[1].usage; }), { mode: 'none' });
  assert.equal((await cellJson(unmetered, 'one', 'phase1')).usage, null);
  assert.deepEqual((await cellJson(unmetered, 'one', 'arm-A')).usage, { input_tokens: 12, output_tokens: 9, cost_usd: null });
  const unassigned = await imported(t, (dir) => resultFile(dir, 'phase1', 'A', 'result.attempt-1.json'), { mode: 'none' });
  assert.equal((await cellJson(unassigned, 'one', 'phase1')).usage, null);
  assert.deepEqual((await cellJson(unassigned, 'one', 'arm-A')).usage, { input_tokens: 12, output_tokens: 9, cost_usd: null });
});

test('import usage: a seat that made no exchange call adds nothing to the exchange', async (t) => {
  const out = await imported(t, async (dir) => {
    await rm(path.join(dir, 'phase2', 'B'), { recursive: true });
    await edit(path.join(dir, 'manifest.json'), (m) => { m.reviewers[1].usage = m.reviewers[1].usage_per_call[0]; delete m.reviewers[1].usage_per_call; });
  });
  assert.deepEqual((await cellJson(out, 'one', 'phase1')).usage, { input_tokens: 115, output_tokens: 50, cost_usd: null });
  assert.deepEqual((await cellJson(out, 'one', 'arm-X')).usage, { input_tokens: 6 + 12, output_tokens: 2 + 9, cost_usd: null });
});

test('import usage: two Phase 1 calls and no exchange call leave both stages unknown', async (t) => {
  const out = await imported(t, async (dir) => {
    await rm(path.join(dir, 'phase2', 'A'), { recursive: true });
    await resultFile(dir, 'phase1', 'A', 'result.attempt-1.json');
  });
  assert.equal((await cellJson(out, 'one', 'phase1')).usage, null);
  assert.equal((await cellJson(out, 'one', 'arm-X')).usage, null);
});

test('import usage: a lower-bound auditor figure is unmetered; the model name decides a seat with no provider', async (t) => {
  const bound = await imported(t, (dir) => edit(path.join(dir, 'manifest.json'), (m) => { m.actors[0].usage.calls_without_usage = 1; }));
  assert.equal((await cellJson(bound, 'one', 'arm-X')).usage, null);
  const named = await imported(t, (dir) => edit(path.join(dir, 'manifest.json'), (m) => { delete m.reviewers[0].provider; m.reviewers[0].model_resolved = 'claude-opus-test'; }));
  assert.deepEqual((await cellJson(named, 'one', 'phase1')).usage, { input_tokens: 115, output_tokens: 50, cost_usd: null });
});

test('import usage: cumulative entries and an unavailable delta leave the split unknown', async (t) => {
  for (const second of [{ input_tokens: 11, cached_input_tokens: 2000, cache_write_input_tokens: 10, output_tokens: 22 }, { source: 'unavailable' }]) {
    const out = await imported(t, (dir) => edit(path.join(dir, 'manifest.json'), (m) => { m.reviewers[0].usage_per_call[1] = second; }));
    assert.equal((await cellJson(out, 'one', 'arm-X')).usage, null, JSON.stringify(second));
    assert.equal((await cellJson(out, 'one', 'phase1')).usage, null, JSON.stringify(second));
  }
});

test('import: a stored run becomes an unlabelled Lab cell from the original Phase 1 files, with exchange, audit and cost', async (t) => {
  const root = await tmpRoot(t);
  const full = await fakeRun(root, 'full-run');
  const lite = await fakeRun(root, 'lite-run', { mode: 'none' });
  const out = path.join(root, 'exp');
  const run = cli('import', '--run-dir', lite, '--run-dir', full, '--out', out);
  assert.equal(run.status, 0, run.stderr);
  const plan = JSON.parse(await readFile(path.join(out, 'plan.json'), 'utf8'));
  assert.deepEqual(plan.cases.map((c) => [c.case_id, c.kind, c.trials, c.source_run, c.lite_run]), [['full-run', 'unlabelled', 1, full, lite]]);
  const cell = (id, name) => cellJson(out, id, name);
  const p1 = await cell('full-run', 'phase1');
  assert.deepEqual(p1.seats.A.map((c) => [c.id, c.severity, c.file, c.line, c.title]), [['A:1', 'HIGH', 'app.js', 10, 'synthetic claim A1'], ['A:2', 'LOW', 'app.js', 20, 'synthetic claim A2']]);
  const orig = (s) => readFile(path.join(full, 'phase1', 'original', `${s}-findings.md`), 'utf8');
  const digest = createHash('sha256').update(await orig('A')).update('\0').update(await orig('B')).digest('hex');
  assert.equal(p1.target_digest, `sha256:${digest}`, 'the digest is of the files as the seats wrote them, before the exchange appended to them');
  // Phase 1: Claude 10 + 5 + 20, Codex 500 - 400 + 30.
  assert.deepEqual(p1.usage, { input_tokens: 15 + 100, output_tokens: 50, cost_usd: null });
  const x = await cell('full-run', 'arm-X');
  assert.deepEqual(x.decisions.map((d) => [d.claim_id, d.exchange, d.audit, d.final_state]), [
    ['A:1', 'agreed', 'keep', 'settled-agree'], ['A:2', 'disputed', 'reject', 'settled-refuted'], ['B:1', 'agreed', 'keep', 'settled-agree']]);
  assert.equal(x.model, 'claude-test-1');
  // Exchange calls (Claude 1 + 5 + 2, Codex 50 - 40 + 3) plus the auditor (7 + 5 + 9).
  assert.deepEqual(x.usage, { input_tokens: 6 + 10 + 12, output_tokens: 2 + 3 + 9, cost_usd: null });
  const a = await cell('full-run', 'arm-A');
  assert.deepEqual(a.decisions.map((d) => [d.claim_id, d.audit, d.exchange]), [['A:1', 'keep', undefined], ['A:2', 'reject', undefined], ['B:1', 'keep', undefined]]);
  const todo = await cell('full-run', 'truth.todo');
  assert.equal(todo.person_confirmed, false);
  assert.deepEqual(todo.claims.map((c) => [c.claim_id, c.label, c.final_state]), [['A:1', null, undefined], ['A:2', null, undefined], ['B:1', null, undefined]], 'a paired labelling sheet shows neither arm');
  const report = await buildReport(out);
  assert.equal(report.aggregate.completed_cells, 0);
  assert.deepEqual(report.aggregate.activity.X, { cells: 1, claims: 3, keep: 2, reject: 1, exchange: { agreed: 2, disputed: 1, none: 0 }, rejected_by_exchange: { agreed: 0, disputed: 1, none: 0 } });
  assert.deepEqual(report.aggregate.decision_differences, { pairs: 1, informative_pairs: 1, pairs_with_no_difference: 1, downgrades: 0, rows: [] });
  assert.equal(cli('import', '--run-dir', full, '--out', out).status, 1, 'an existing experiment is never overwritten');
});

test('import refuses two runs of the same arm on one Phase 1 pair; another packet is another pair', async (t) => {
  const root = await tmpRoot(t);
  const one = await fakeRun(root, 'one');
  const two = await fakeRun(root, 'two');
  await assert.rejects(importRuns([one, two], path.join(root, 'exp')), /two full runs share one Phase 1 pair/);
  await edit(path.join(two, 'manifest.json'), (m) => { m.hashes = { task_packet: 'other' }; });
  await importRuns([one, two], path.join(root, 'exp2'));
  assert.equal((await buildReport(path.join(root, 'exp2'))).aggregate.decision_differences.pairs, 0);
});

async function pairedImport(t, change) {
  const root = await tmpRoot(t);
  const full = await fakeRun(root, 'full');
  const lite = await fakeRun(root, 'lite', { mode: 'none' });
  await change(lite);
  const out = path.join(root, 'exp');
  await importRuns([full, lite], out);
  return out;
}

test('decision differences: claims decided differently, with both final states, and downgrades; no labels needed', async (t) => {
  const out = await pairedImport(t, (lite) => edit(path.join(lite, 'phase3', 'findings.json'), (f) => {
    f.findings[0].final_state = 'unresolved-high-stakes';
    f.findings[1].final_state = 'unresolved-low-stakes';
  }));
  const todo = await cellJson(out, 'full', 'truth.todo');
  assert.deepEqual(todo.claims.map((c) => [c.claim_id, c.differs]), [['A:1', false], ['A:2', true], ['B:1', false]], 'the sheet marks what to label, not which arm kept it');
  assert.match(todo.note, /differs/);
  const report = await buildReport(out);
  // F1 (A1 HIGH and B1 HIGH) goes from settled to unresolved: one downgrade. A2 (LOW) is kept by lite only.
  assert.deepEqual(report.aggregate.decision_differences, {
    pairs: 1, informative_pairs: 1, pairs_with_no_difference: 0, downgrades: 1,
    rows: [{ case_id: 'full', trial: 1, claim_id: 'A:2', severity: 'LOW', audit_A: 'keep', audit_X: 'reject', final_state_A: 'unresolved-low-stakes', final_state_X: 'settled-refuted', label: null }],
  });
  assert.match(renderMarkdown(report), /## Decision differences[\s\S]*\| full \| 1 \| A:2 \| LOW \| keep \| reject \|/);
  // A truth file that labels only the differing claims is read, shown, and never scored.
  const truth = path.join(out, 'cases', 'full', 'trial-1', 'truth.json');
  await writeFile(truth, JSON.stringify({ defects: [], claims: [{ claim_id: 'A:2', label: 'false:f' }] }));
  const labelled = await buildReport(out);
  assert.equal(labelled.aggregate.decision_differences.rows[0].label, 'false:f');
  assert.equal(labelled.aggregate.completed_cells, 0);
  await writeFile(truth, JSON.stringify({ defects: [], claims: [{ claim_id: 'A:9', label: 'false:f' }] }));
  await assert.rejects(buildReport(out), /unknown claim id A:9/);
  await writeFile(truth, JSON.stringify({ defects: [], claims: [{ claim_id: 'A:2', label: 'false:f' }] }));
  await edit(path.join(out, 'plan.json'), (p) => { p.cases[0].kind = 'clean'; });
  await assert.rejects(buildReport(out), /claim A:1 is missing/);
});

test('the truth.todo of a pair, with only the differing claims labelled, is read as truth.json; a scored kind refuses its null labels', async (t) => {
  const out = await pairedImport(t, (lite) => edit(path.join(lite, 'phase3', 'findings.json'), (f) => { f.findings[1].final_state = 'unresolved-low-stakes'; }));
  const todo = await cellJson(out, 'full', 'truth.todo');
  for (const c of todo.claims) if (c.differs) c.label = 'false:x';
  assert.ok(todo.claims.some((c) => c.label === null));
  await writeFile(path.join(out, 'cases', 'full', 'trial-1', 'truth.json'), JSON.stringify(todo));
  const report = await buildReport(out);
  assert.deepEqual(report.aggregate.decision_differences.rows.map((r) => [r.claim_id, r.label]), [['A:2', 'false:x']]);
  for (const kind of ['clean', 'defect']) {
    await edit(path.join(out, 'plan.json'), (p) => { p.cases[0].kind = kind; });
    if (kind === 'defect') await edit(path.join(out, 'cases', 'full', 'trial-1', 'truth.json'), (v) => { v.defects = [{ id: 'D1', severity: 'HIGH' }]; });
    await assert.rejects(buildReport(out), /claim A:1 has a missing or unknown label/, kind);
  }
});

test('import: a ":0" in the evidence is not a line number', async (t) => {
  const out = await imported(t, (dir) => writeFile(path.join(dir, 'phase1', 'original', 'B-findings.md'),
    '# B\n\n## B1 - listens on all interfaces\nSeverity: HIGH\nEvidence: bind address 0.0.0.0:0 in server.js\n\n## Checks performed\nBlocked: none\n'));
  const phase1 = await cellJson(out, 'one', 'phase1');
  assert.deepEqual([phase1.seats.B[0].file, phase1.seats.B[0].line], [null, null]);
});

test('import validates the Phase 1 claims before it writes anything', async (t) => {
  const root = await tmpRoot(t);
  const dir = await fakeRun(root, 'one');
  const file = path.join(dir, 'phase1', 'original', 'B-findings.md');
  await writeFile(file, (await readFile(file, 'utf8')).replace('## B1', '## B0'));
  await edit(path.join(dir, 'phase3', 'findings.json'), (f) => {
    f.findings[0].origins = ['A1', 'B0'];
    f.findings[0].peer_responses[1].claim = 'B0';
  });
  const out = path.join(root, 'exp');
  await assert.rejects(importRuns([dir], out), /seat B claim id must look like B:1/);
  await assert.rejects(readdir(out), { code: 'ENOENT' });
});

test('unresolved:<id> is one shared item, a bare label is its own, and a typed label never merges with a bare one', async (t) => {
  const root = await demo(t);
  const truth = (labels) => edit(cellFile(root, 'accept-1', 'truth'), (v) => { for (const c of v.claims) if (labels[c.claim_id]) c.label = labels[c.claim_id]; });
  // A:2 and B:1 name defect D-items in the fixture; here every claim but A:1 gets a chosen label.
  await truth({ 'A:2': 'unresolved:u', 'B:1': 'unresolved:u', 'A:3': 'unresolved', 'B:2': 'unresolved' });
  assert.equal(cellOf(await buildReport(root), 'accept-1').paths.U.unresolved, 3);
  for (const cls of ['false', 'extra', 'unresolved']) {
    await truth({ 'A:2': cls, 'B:1': `${cls}:claim:A:2`, 'A:3': 'D1', 'B:2': 'D1' });
    const u = cellOf(await buildReport(root), 'accept-1').paths.U;
    assert.equal(u[{ false: 'fp', extra: 'extra', unresolved: 'unresolved' }[cls]], 2, cls);
  }
});

test('unit discordance counts each item of a case once over its trials', async (t) => {
  const root = await demo(t);
  const trial = async (n) => cp(path.join(root, 'cases', 'accept-1', 'trial-1'), path.join(root, 'cases', 'accept-1', `trial-${n}`), { recursive: true });
  const trials = (n) => edit(path.join(root, 'plan.json'), (p) => { p.cases.find((c) => c.case_id === 'accept-1').trials = n; });
  const keepD2 = (n) => edit(path.join(root, 'cases', 'accept-1', `trial-${n}`, 'arm-X.json'), (a) => { a.decisions.find((x) => x.claim_id === 'A:2').audit = 'keep'; });
  const valid = async () => (await buildReport(root)).aggregate.unit_discordance.valid;
  await trial(2);
  await trials(2);
  assert.deepEqual(await valid(), { both: 3, A_only: 1, X_only: 0, neither: 0, sign_test_p: 1 });
  await keepD2(2);
  assert.equal((await valid()).A_only, 1, 'kept in one of two trials is not kept');
  await trial(3);
  await trials(3);
  await keepD2(3);
  assert.deepEqual(await valid(), { both: 4, A_only: 0, X_only: 0, neither: 0, sign_test_p: null }, 'kept in two of three trials is kept');
});

test('signTest keeps small probabilities and the report prints them as an upper limit', async (t) => {
  assert.equal(signTest(22, 0), 2 / 2 ** 22);
  assert.equal(signTest(0, 60), 2 / 2 ** 60);
  assert.equal(signTest(30, 30), 1);
  const report = await buildReport(await demo(t));
  report.aggregate.unit_discordance.valid.sign_test_p = signTest(22, 0);
  assert.match(renderMarkdown(report), /\| < 0\.000001 \|/);
});

test('X-A cost uses every pair with both arms completed and metered, labelled or not', async (t) => {
  const root = await demo(t);
  await edit(path.join(root, 'plan.json'), (p) => { p.cases.find((c) => c.case_id === 'accept-1').kind = 'unlabelled'; });
  const { cost, completed_cells: scored } = (await buildReport(root)).aggregate;
  assert.equal(scored, 3);
  assert.deepEqual(cost['X-A'].cost_usd, { sum: 0.24, metered_pairs: 3, pairs: 4 });
});

test('import refuses a run whose findings do not cover every Phase 1 claim, and an --out inside the repository', async (t) => {
  const root = await tmpRoot(t);
  const dir = await fakeRun(root, 'bad');
  await edit(path.join(dir, 'phase3', 'findings.json'), (f) => { f.findings.pop(); });
  const bad = cli('import', '--run-dir', dir, '--out', path.join(root, 'exp'));
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /claim A2 is in no finding/);
  const good = await fakeRun(root, 'good');
  const inside = cli('import', '--run-dir', good, '--out', fileURLToPath(new URL('../../bench-import-test-out', import.meta.url)));
  assert.equal(inside.status, 1);
  assert.match(inside.stderr, /inside the SkillArray repository/);
});

test('a plan.json saved with a byte-order mark is read; a plan with no cell folders lists every cell as excluded', async (t) => {
  const root = await tmpRoot(t);
  const plan = await buildPlan('pilot', 17);
  await writeFile(path.join(root, 'plan.json'), `${String.fromCharCode(0xfeff)}${JSON.stringify(plan)}`);
  const run = cli('report', '--run', root);
  assert.equal(run.status, 0, run.stderr);
  const report = await buildReport(root);
  assert.equal(report.aggregate.completed_cells, 0);
  assert.equal(report.excluded.length, plan.cells.length);
  assert.ok(report.excluded.every((c) => c.reasons.join() === 'phase1 missing'));
});
