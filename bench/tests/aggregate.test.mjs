// Tests for ../aggregate.mjs against hand-made run folders in a temp dir -- no model call, no provider.
// Run: node --test bench/tests/aggregate.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { aggregate, bootstrapInterval, mulberry32, parseArgs, renderText, verdictFor, AggregateError } from '../aggregate.mjs';

const SCRIPT = fileURLToPath(new URL('../aggregate.mjs', import.meta.url));

async function tmpRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'bench-aggregate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, casesDir: path.join(root, 'cases'), runDir: path.join(root, 'run') };
}

const defect = (id, severity = 'HIGH') => ({ id, severity, matches: [`hint-${id}`] });
const foundFindings = (defects) => defects.map((d) => ({ id: `F-${d.id}`, severity: d.severity, evidence: [d.matches[0]] }));

async function writeCase(casesDir, id, defects) {
  await mkdir(path.join(casesDir, id), { recursive: true });
  await writeFile(path.join(casesDir, id, 'ground-truth.json'), JSON.stringify({ defects }));
}

// One arm run in the multi-case layout <run>/<case>/trial-<n>/<arm>/.
async function writeArm(runDir, c, { trial = 1, arm, status = 'completed', findings = [], usage, mapping, split = 'eval', kind = 'defect' }) {
  const dir = path.join(runDir, c, `trial-${trial}`, arm);
  await mkdir(dir, { recursive: true });
  const result = { status, findings: status === 'completed' ? findings : null, usage: usage ?? { source: 'unavailable' }, case_id: c, kind, split };
  await writeFile(path.join(dir, 'result.json'), JSON.stringify(result));
  if (mapping) await writeFile(path.join(dir, 'mapping.json'), JSON.stringify(mapping));
}

// n defect cases, each with one defect; skillarray finds it iff sFound, the baseline iff bFound.
async function pairedRun(t, flags, baseline = 'union') {
  const { casesDir, runDir } = await tmpRoot(t);
  for (const [i, [sFound, bFound]] of flags.entries()) {
    const id = `c${String(i).padStart(2, '0')}`;
    const d = [defect('D1')];
    await writeCase(casesDir, id, d);
    await writeArm(runDir, id, { arm: 'skillarray', findings: sFound ? foundFindings(d) : [] });
    await writeArm(runDir, id, { arm: baseline, findings: bFound ? foundFindings(d) : [] });
  }
  return { casesDir, runDir };
}

test('verdictFor: every branch and the contract thresholds (+15 better, +-10 equivalence)', () => {
  assert.equal(verdictFor(0.5, { lower: 0.2, upper: 0.8 }), 'better');
  assert.equal(verdictFor(0.15, { lower: 0.01, upper: 0.3 }), 'better', 'mean exactly +15 points counts');
  assert.equal(verdictFor(0.14, { lower: 0.01, upper: 0.3 }), 'inconclusive', 'lower above 0 but mean below +15');
  assert.equal(verdictFor(0.5, { lower: 0, upper: 0.8 }), 'inconclusive', 'lower bound must be strictly above 0');
  assert.equal(verdictFor(0, { lower: -0.1, upper: 0.1 }), 'no difference', 'interval exactly at the margins');
  assert.equal(verdictFor(0, { lower: -0.11, upper: 0.05 }), 'inconclusive');
  assert.equal(verdictFor(-0.5, { lower: -0.8, upper: -0.2 }), 'worse');
  assert.equal(verdictFor(-0.05, { lower: -0.08, upper: -0.01 }), 'worse', 'an interval wholly below 0 is worse even inside the margin');
  assert.equal(verdictFor(-0.02, { lower: -0.08, upper: 0.03 }), 'no difference');
  assert.equal(verdictFor(null, { lower: null, upper: null }), 'inconclusive');
});

test('mulberry32 and bootstrapInterval: same seed same numbers, another seed another interval', () => {
  const a = mulberry32(7), b = mulberry32(7);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
  assert.ok([...Array(50)].map(() => a()).every((x) => x >= 0 && x < 1));
  const values = [0.1, 0.9, 0.35, -0.2, 0.7, 0.05, -0.6, 0.4, 0.25].map((x) => ({ found_diff: x, defects: 1 }));
  assert.deepEqual(bootstrapInterval(values, { seed: 3 }), bootstrapInterval(values, { seed: 3 }));
  assert.notDeepEqual(bootstrapInterval(values, { seed: 3 }), bootstrapInterval(values, { seed: 4 }));
  assert.deepEqual(bootstrapInterval([{ found_diff: 0.2, defects: 1 }, { found_diff: 0.2, defects: 1 }], { seed: 1 }), { lower: 0.2, upper: 0.2 });
  assert.deepEqual(bootstrapInterval([]), { lower: null, upper: null });
});

test('verdict better: skillarray finds what the baseline misses in every case', async (t) => {
  const { casesDir, runDir } = await pairedRun(t, Array(10).fill([true, false]));
  const r = await aggregate({ run: runDir, casesDir });
  assert.equal(r.paired.verdict, 'better');
  assert.equal(r.paired.mean_diff, 1);
  assert.equal(r.paired.n_cases, 10);
  assert.equal(r.arms.skillarray.recall, 1);
  assert.equal(r.arms.union.recall, 0);
});

test('verdict worse: the baseline finds what skillarray misses', async (t) => {
  const { casesDir, runDir } = await pairedRun(t, Array(10).fill([false, true]));
  assert.equal((await aggregate({ run: runDir, casesDir })).paired.verdict, 'worse');
});

test('paired difference is defect-weighted: nine 1-defect wins lose to one 100-defect loss', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  for (let i = 0; i < 9; i += 1) {
    const d = [defect('D1')];
    await writeCase(casesDir, `small${i}`, d);
    await writeArm(runDir, `small${i}`, { arm: 'skillarray', findings: foundFindings(d) });
    await writeArm(runDir, `small${i}`, { arm: 'union', findings: [] });
  }
  const big = Array.from({ length: 100 }, (_, i) => defect(`B${i}`));
  await writeCase(casesDir, 'big', big);
  await writeArm(runDir, 'big', { arm: 'skillarray', findings: [] });
  await writeArm(runDir, 'big', { arm: 'union', findings: foundFindings(big) });
  const r = await aggregate({ run: runDir, casesDir });
  assert.ok(Math.abs(r.paired.mean_diff - (9 - 100) / 109) < 1e-9, `got ${r.paired.mean_diff}`);
  assert.ok(r.paired.mean_diff < -0.83, 'the equal-weight mean would be +0.8');
  assert.equal(r.paired.verdict, 'inconclusive', 'resamples that drop the big case swing positive, so the interval spans 0');
});

test('verdict no difference: identical recall in every case', async (t) => {
  const { casesDir, runDir } = await pairedRun(t, [...Array(5).fill([true, true]), ...Array(5).fill([false, false])]);
  const r = await aggregate({ run: runDir, casesDir });
  assert.equal(r.paired.verdict, 'no difference');
  assert.equal(r.paired.mean_diff, 0);
});

test('verdict inconclusive: wins and losses cancel, interval is wide', async (t) => {
  const { casesDir, runDir } = await pairedRun(t, [...Array(5).fill([true, false]), ...Array(5).fill([false, true])]);
  const r = await aggregate({ run: runDir, casesDir });
  assert.equal(r.paired.verdict, 'inconclusive');
  assert.ok(r.paired.ci95_lower < 0 && r.paired.ci95_upper > 0);
});

test('baseline option picks the arm to pair against', async (t) => {
  const { casesDir, runDir } = await pairedRun(t, Array(10).fill([true, false]), 'claude-alone');
  await assert.rejects(() => aggregate({ run: runDir, casesDir }), /arm "union" has no runs/);
  const r = await aggregate({ run: runDir, casesDir, baseline: 'claude-alone' });
  assert.equal(r.paired.baseline, 'claude-alone');
  assert.equal(r.paired.verdict, 'better');
});

test('a case where either arm did not complete is listed and excluded, and the failed arm is counted', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  const d = [defect('D1')];
  for (const id of ['a', 'b', 'c', 'd']) await writeCase(casesDir, id, d);
  await writeArm(runDir, 'a', { arm: 'skillarray', findings: foundFindings(d) });
  await writeArm(runDir, 'a', { arm: 'union', findings: [] });
  await writeArm(runDir, 'b', { arm: 'skillarray', status: 'failed' });
  await writeArm(runDir, 'b', { arm: 'union', findings: foundFindings(d) });
  await writeArm(runDir, 'c', { arm: 'skillarray', findings: foundFindings(d) });
  await writeArm(runDir, 'c', { arm: 'union', status: 'timed_out' });
  await writeArm(runDir, 'd', { arm: 'skillarray', findings: [] });
  await writeArm(runDir, 'd', { arm: 'union', status: 'malformed' });
  const r = await aggregate({ run: runDir, casesDir });
  assert.equal(r.paired.n_cases, 1);
  assert.deepEqual(r.paired.cases.map((c) => c.case_id), ['a']);
  assert.deepEqual(r.paired.excluded.map((e) => [e.case_id, e.skillarray, e.union]), [['b', 'failed', 'completed'], ['c', 'completed', 'timed_out'], ['d', 'completed', 'malformed']]);
  const s = r.arms.skillarray, u = r.arms.union;
  assert.deepEqual([s.completed, s.failed, s.timed_out, s.malformed], [3, 1, 0, 0]);
  assert.deepEqual([u.completed, u.failed, u.timed_out, u.malformed], [2, 0, 1, 1]);
  assert.equal(s.recall, 2 / 3, 'recall is over completed runs');
  assert.equal(s.recall_failures_as_misses, 2 / 4, 'the failed run counts as a miss here');
});

test('a case with a missing baseline run is excluded as "missing"', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  await writeCase(casesDir, 'a', [defect('D1')]);
  await writeCase(casesDir, 'b', [defect('D1')]);
  await writeArm(runDir, 'a', { arm: 'skillarray' });
  await writeArm(runDir, 'a', { arm: 'union' });
  await writeArm(runDir, 'b', { arm: 'skillarray' });
  const r = await aggregate({ run: runDir, casesDir });
  assert.deepEqual(r.paired.excluded.map((e) => [e.case_id, e.union]), [['b', 'missing']]);
});

test('clean cases: false alarms per clean case per arm, never folded into recall or the paired difference', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  const d = [defect('D1')];
  await writeCase(casesDir, 'bug', d);
  await writeCase(casesDir, 'clean1', []);
  await writeCase(casesDir, 'clean2', []);
  const noise = (n) => Array.from({ length: n }, (_, i) => ({ id: `N${i}`, severity: 'LOW', evidence: ['nothing real'] }));
  await writeArm(runDir, 'bug', { arm: 'skillarray', findings: foundFindings(d) });
  await writeArm(runDir, 'bug', { arm: 'union', findings: foundFindings(d) });
  await writeArm(runDir, 'clean1', { arm: 'skillarray', findings: noise(1), kind: 'clean' });
  await writeArm(runDir, 'clean1', { arm: 'union', findings: noise(3), kind: 'clean' });
  await writeArm(runDir, 'clean2', { arm: 'skillarray', findings: [], kind: 'clean' });
  await writeArm(runDir, 'clean2', { arm: 'union', findings: noise(2), kind: 'clean' });
  const r = await aggregate({ run: runDir, casesDir });
  assert.equal(r.arms.skillarray.false_alarms_per_clean_case, 0.5);
  assert.equal(r.arms.union.false_alarms_per_clean_case, 2.5);
  assert.equal(r.arms.skillarray.recall, 1);
  assert.equal(r.paired.n_cases, 1, 'clean cases are not in the paired difference');
  assert.equal(r.paired.excluded.length, 0);
});

test('mapping.json in an arm folder overrides substring matching', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  const d = [defect('D1')];
  await writeCase(casesDir, 'a', d);
  const finding = [{ id: 'F1', severity: 'HIGH', evidence: ['a reviewer\'s paraphrase with no hint'] }];
  await writeArm(runDir, 'a', { arm: 'skillarray', findings: finding, mapping: { defect_to_finding: { D1: 'F1' } } });
  await writeArm(runDir, 'a', { arm: 'union', findings: finding });
  const r = await aggregate({ run: runDir, casesDir });
  assert.equal(r.arms.skillarray.recall, 1);
  assert.equal(r.arms.union.recall, 0);
  assert.equal(r.paired.mean_diff, 1);
});

test('a mapping that points at a missing finding is a score error: counted apart and excluded, not silently scored', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  await writeCase(casesDir, 'a', [defect('D1')]);
  await writeArm(runDir, 'a', { arm: 'skillarray', findings: [], mapping: { defect_to_finding: { D1: 'F9' } } });
  await writeArm(runDir, 'a', { arm: 'union' });
  const r = await aggregate({ run: runDir, casesDir });
  assert.equal(r.arms.skillarray.score_errors, 1);
  assert.equal(r.arms.skillarray.completed, 0);
  assert.deepEqual(r.paired.excluded.map((e) => e.skillarray), ['score_error']);
});

test('cost_usd from result.usage reaches totals and cost per found defect; failed runs still add cost', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  const d = [defect('D1'), defect('D2')];
  await writeCase(casesDir, 'a', d);
  await writeCase(casesDir, 'b', d);
  await writeArm(runDir, 'a', { arm: 'skillarray', findings: foundFindings(d), usage: { source: 'provider', cost_usd: 2 } });
  await writeArm(runDir, 'b', { arm: 'skillarray', status: 'failed', usage: { source: 'provider', cost_usd: 1 } });
  await writeArm(runDir, 'a', { arm: 'union', findings: foundFindings(d.slice(0, 1)), usage: { source: 'provider', cost_usd: 0.5 } });
  await writeArm(runDir, 'b', { arm: 'union', findings: [] });
  const r = await aggregate({ run: runDir, casesDir });
  assert.equal(r.arms.skillarray.cost_usd, 3);
  assert.equal(r.arms.skillarray.cost_per_found_defect, 1.5);
  assert.equal(r.arms.union.cost_usd, 0.5);
  assert.equal(r.arms.union.cost_metered_runs, 1);
  assert.equal(r.arms.union.cost_per_found_defect, 0.5);
});

test('arms with no cost data report null cost, not zero', async (t) => {
  const { casesDir, runDir } = await pairedRun(t, [[true, true]]);
  const r = await aggregate({ run: runDir, casesDir });
  assert.equal(r.arms.union.cost_usd, null);
  assert.equal(r.arms.union.cost_per_found_defect, null);
});

test('severity-weighted recall weights CRITICAL 4 and LOW 1', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  const d = [defect('D1', 'CRITICAL'), defect('D2', 'LOW')];
  await writeCase(casesDir, 'a', d);
  await writeArm(runDir, 'a', { arm: 'skillarray', findings: foundFindings(d.slice(0, 1)) });
  await writeArm(runDir, 'a', { arm: 'union', findings: foundFindings(d.slice(1)) });
  const r = await aggregate({ run: runDir, casesDir });
  assert.equal(r.arms.skillarray.severity_weighted_recall, 0.8);
  assert.equal(r.arms.union.severity_weighted_recall, 0.2);
  assert.equal(r.arms.skillarray.recall, 0.5);
});

test('split filter: default eval ignores dev runs, --split all includes both', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  const d = [defect('D1')];
  await writeCase(casesDir, 'ev', d);
  await writeCase(casesDir, 'dv', d);
  for (const [id, split] of [['ev', 'eval'], ['dv', 'dev']]) {
    await writeArm(runDir, id, { arm: 'skillarray', findings: foundFindings(d), split });
    await writeArm(runDir, id, { arm: 'union', findings: [], split });
  }
  assert.equal((await aggregate({ run: runDir, casesDir })).paired.n_cases, 1);
  assert.deepEqual((await aggregate({ run: runDir, casesDir, split: 'dev' })).paired.cases.map((c) => c.case_id), ['dv']);
  assert.equal((await aggregate({ run: runDir, casesDir, split: 'all' })).paired.n_cases, 2);
});

test('trials: a case difference is the mean over trials where both arms completed; the other trial is listed', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  const d = [defect('D1'), defect('D2')];
  await writeCase(casesDir, 'a', d);
  await writeArm(runDir, 'a', { trial: 1, arm: 'skillarray', findings: foundFindings(d) });
  await writeArm(runDir, 'a', { trial: 1, arm: 'union', findings: foundFindings(d.slice(0, 1)) });
  await writeArm(runDir, 'a', { trial: 2, arm: 'skillarray', findings: foundFindings(d) });
  await writeArm(runDir, 'a', { trial: 2, arm: 'union', findings: foundFindings(d) });
  await writeArm(runDir, 'a', { trial: 3, arm: 'skillarray', status: 'failed' });
  await writeArm(runDir, 'a', { trial: 3, arm: 'union', findings: [] });
  const r = await aggregate({ run: runDir, casesDir });
  assert.equal(r.paired.cases[0].diff, 0.25);
  assert.equal(r.paired.cases[0].trials, 2);
  assert.deepEqual(r.paired.excluded.map((e) => e.trial), [3]);
});

test('single-case layout (<run>/trial-<n>/<arm>) is read via the case id in result.json', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  const d = [defect('D1')];
  await writeCase(casesDir, 'solo', d);
  for (const [arm, findings] of [['skillarray', foundFindings(d)], ['union', []]]) {
    const dir = path.join(runDir, 'trial-1', arm);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'result.json'), JSON.stringify({ status: 'completed', findings, case_id: 'solo', kind: 'defect', split: 'eval' }));
  }
  assert.equal((await aggregate({ run: runDir, casesDir })).paired.mean_diff, 1);
});

test('seed determinism: same seed gives identical output, and the seed is recorded', async (t) => {
  const { casesDir, runDir } = await pairedRun(t, [[true, false], [true, false], [false, true], [true, true], [false, false], [true, false], [false, true]]);
  const a = await aggregate({ run: runDir, casesDir, seed: 5 });
  assert.deepEqual(await aggregate({ run: runDir, casesDir, seed: 5 }), a);
  assert.equal(a.paired.seed, 5);
  assert.equal((await aggregate({ run: runDir, casesDir, seed: 6 })).paired.mean_diff, a.paired.mean_diff, 'the seed moves the interval, never the mean');
});

test('missing ground truth and an empty run folder fail closed', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  await writeArm(runDir, 'nocase', { arm: 'skillarray' });
  await assert.rejects(() => aggregate({ run: runDir, casesDir }), AggregateError);
  await mkdir(path.join(runDir, '..', 'empty'), { recursive: true });
  await assert.rejects(() => aggregate({ run: path.join(runDir, '..', 'empty'), casesDir }), /no trial/);
});

test('parseArgs: defaults and validation', () => {
  const a = parseArgs(['--run', 'x']);
  assert.deepEqual([a.split, a.baseline, a.seed, a.json], ['eval', 'union', 1, false]);
  assert.throws(() => parseArgs([]), /--run/);
  assert.throws(() => parseArgs(['--run', 'x', '--split', 'bogus']), /--split/);
  assert.throws(() => parseArgs(['--run', 'x', '--baseline', 'skillarray']), /--baseline/);
  assert.throws(() => parseArgs(['--run', 'x', '--seed', '-1']), /--seed/);
  assert.throws(() => parseArgs(['--run', 'x', '--nope']), /unrecognized/);
});

test('CLI: --json prints the aggregate, text mode prints the verdict, a bad run folder exits 1', async (t) => {
  const { casesDir, runDir } = await pairedRun(t, Array(10).fill([true, false]));
  const json = spawnSync(process.execPath, [SCRIPT, '--run', runDir, '--cases', casesDir, '--json', '--seed', '2'], { encoding: 'utf8' });
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).paired.verdict, 'better');
  const text = spawnSync(process.execPath, [SCRIPT, '--run', runDir, '--cases', casesDir], { encoding: 'utf8' });
  assert.match(text.stdout, /verdict: better/);
  const bad = spawnSync(process.execPath, [SCRIPT, '--run', path.join(runDir, 'nope'), '--cases', casesDir], { encoding: 'utf8' });
  assert.equal(bad.status, 2, 'a missing run folder is an unexpected error, not an AggregateError');
});

test('fewer than 5 paired cases is inconclusive whatever the interval; 5 identical cases read no difference', async (t) => {
  const two = await pairedRun(t, Array(2).fill([true, true]));
  const r2 = await aggregate({ run: two.runDir, casesDir: two.casesDir });
  assert.equal(r2.paired.ci95_lower, 0);
  assert.equal(r2.paired.ci95_upper, 0);
  assert.equal(r2.paired.verdict, 'inconclusive');
  assert.equal(r2.paired.min_cases, 5);
  assert.match(renderText(r2), /too few paired cases \(n < 5\)/);
  const five = await pairedRun(t, Array(5).fill([true, true]));
  const r5 = await aggregate({ run: five.runDir, casesDir: five.casesDir });
  assert.equal(r5.paired.verdict, 'no difference');
  assert.doesNotMatch(renderText(r5), /too few/);
  assert.equal((await aggregate({ run: two.runDir, casesDir: two.casesDir, minCases: 2 })).paired.verdict, 'no difference');
  assert.equal(parseArgs(['--run', 'x']).minCases, 5);
  assert.equal(parseArgs(['--run', 'x', '--min-cases', '3']).minCases, 3);
  assert.throws(() => parseArgs(['--run', 'x', '--min-cases', 'a']), AggregateError);
});
