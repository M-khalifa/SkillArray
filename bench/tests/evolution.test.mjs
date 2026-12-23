// Tests for ../evolution.mjs: the synthetic fixture with hand-checked numbers, invalid inputs, determinism, CLI.
// Run: node --test bench/tests/evolution.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildPlan, buildReport, claimEvent, renderMarkdown, writeDemo } from '../evolution.mjs';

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
  for (const args of [['--help'], ['plan', '--help'], ['demo', '--help'], ['report', '--help']]) assert.equal(cli(...args).status, 0);
  for (const args of [[], ['nope'], ['report'], ['report', '--run', root, '--bogus'], ['demo', '--seed', 'x', '--out', root], ['plan', '--suite', 'nope', '--seed', '1']]) {
    assert.equal(cli(...args).status, 2, args.join(' '));
  }
  await edit(path.join(root, 'plan.json'), (p) => { p.synthetic = false; });
  assert.equal(cli('demo', '--seed', '17', '--out', root).status, 1);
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
