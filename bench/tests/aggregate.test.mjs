// Tests for ../aggregate.mjs against hand-made run folders in a temp dir -- no model call, no provider.
// Run: node --test bench/tests/aggregate.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { aggregate, bootstrapInterval, loadRuns, mulberry32, pairedDifference, parseArgs, renderText, signTest, verdictFor, AggregateError } from '../aggregate.mjs';
import { truthDigest } from '../score.mjs';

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

test('verdictFor: better / worse / not shown, with the minimum meaningful difference (5 points)', () => {
  assert.equal(verdictFor(0.5, { lower: 0.2, upper: 0.8 }), 'better');
  assert.equal(verdictFor(0.075, { lower: 0.01, upper: 0.14 }), 'better', 'a +7.5 gain is detectable once the interval clears 0');
  assert.equal(verdictFor(0.05, { lower: 0.01, upper: 0.09 }), 'better', 'mean exactly at the minimum counts');
  assert.equal(verdictFor(0.04, { lower: 0.01, upper: 0.07 }), 'not shown', 'interval above 0 but mean below the minimum');
  assert.equal(verdictFor(0.5, { lower: 0, upper: 0.8 }), 'not shown', 'lower bound must be strictly above 0');
  assert.equal(verdictFor(0.075, { lower: -0.05, upper: 0.2 }), 'not shown', 'interval includes 0');
  assert.equal(verdictFor(-0.5, { lower: -0.8, upper: -0.2 }), 'worse');
  assert.equal(verdictFor(-0.05, { lower: -0.08, upper: -0.01 }), 'worse', 'mirror of better');
  assert.equal(verdictFor(-0.03, { lower: -0.05, upper: -0.01 }), 'not shown', 'below 0 but smaller than the minimum meaningful difference');
  assert.equal(verdictFor(0.03, { lower: 0.01, upper: 0.05 }, { minDiff: 0.02 }), 'better', 'the minimum is a parameter');
  assert.equal(verdictFor(null, { lower: null, upper: null }), 'not shown');
});

test('signTest: exact two-sided p on wins and losses, ties left out', () => {
  assert.equal(signTest(0, 0), null);
  assert.equal(signTest(5, 0), 0.0625);
  assert.equal(signTest(0, 5), 0.0625);
  assert.equal(signTest(3, 3), 1);
  assert.ok(Math.abs(signTest(9, 1) - 0.021484375) < 1e-12);
});

test('bootstrapInterval: confidence widens or narrows the interval; 90% is the default', () => {
  const values = [0.1, 0.9, 0.35, -0.2, 0.7, 0.05, -0.6, 0.4, 0.25, 0.3, 0.0, 0.5].map((x) => ({ found_diff: x, defects: 1 }));
  const ninety = bootstrapInterval(values, { seed: 2 });
  assert.deepEqual(ninety, bootstrapInterval(values, { seed: 2, confidence: 0.9 }));
  const ninetyFive = bootstrapInterval(values, { seed: 2, confidence: 0.95 });
  assert.ok(ninetyFive.lower <= ninety.lower && ninetyFive.upper >= ninety.upper);
  assert.ok(ninetyFive.upper - ninetyFive.lower > ninety.upper - ninety.lower);
});

test('the pass bar can see a +7.5 point gain when it is consistent: 40 three-defect cases, skillarray one defect ahead in 9, no losses', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  const d = [defect('D1'), defect('D2'), defect('D3')];
  // 120 defects in all; 9 gains and 0 losses: mean = 9 / 120 = +7.5 points
  for (let i = 0; i < 40; i += 1) {
    const id = `c${String(i).padStart(2, '0')}`;
    await writeCase(casesDir, id, d);
    const base = i < 9 ? d.slice(0, 2) : d;
    await writeArm(runDir, id, { arm: 'skillarray', findings: foundFindings(d) });
    await writeArm(runDir, id, { arm: 'union', findings: foundFindings(base) });
  }
  const r = await aggregate({ run: runDir, casesDir });
  assert.ok(Math.abs(r.paired.mean_diff - 0.075) < 1e-9);
  assert.equal(r.paired.verdict, 'better', JSON.stringify([r.paired.ci_lower, r.paired.ci_upper]));
  assert.equal(r.paired.sign_test.wins, 9);
  assert.equal(r.paired.sign_test.losses, 0);
  assert.equal(r.paired.confidence, 0.9);
  assert.equal(r.paired.min_diff, 0.05);
});

test('a +7.5 gain spread over many cases with offsetting losses reads "not shown", with the half-width and cases needed reported', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  const flags = [...Array(6).fill([true, false]), ...Array(3).fill([false, true]), ...Array(31).fill([true, true])];
  for (const [i, [s, b]] of flags.entries()) {
    const id = `c${String(i).padStart(2, '0')}`;
    const d = [defect('D1')];
    await writeCase(casesDir, id, d);
    await writeArm(runDir, id, { arm: 'skillarray', findings: s ? foundFindings(d) : [] });
    await writeArm(runDir, id, { arm: 'union', findings: b ? foundFindings(d) : [] });
  }
  const r = await aggregate({ run: runDir, casesDir });
  assert.ok(Math.abs(r.paired.mean_diff - 0.075) < 1e-9);
  assert.equal(r.paired.verdict, 'not shown');
  assert.match(r.paired.reason, /includes 0/);
  assert.ok(r.paired.ci_half_width > 0.05);
  assert.ok(r.paired.cases_for_min_diff > 40, `needs more cases than ${r.paired.n_cases}: ${r.paired.cases_for_min_diff}`);
  assert.equal(r.paired.ceiling_trials, 31);
  assert.match(renderText(r), /minimum meaningful difference: \+-5\.0 points; interval half-width/);
  assert.match(renderText(r), /sign test over cases: 6 wins, 3 losses, 31 ties/);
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

test('score_version: the output lists the scoring rules versions of its scores', async (t) => {
  const { casesDir, runDir } = await pairedRun(t, [[true, false]]);
  const r = await aggregate({ run: runDir, casesDir });
  assert.deepEqual(r.score_version, [2]);
});

const writeTruth = (casesDir, id, doc) => writeFile(path.join(casesDir, id, 'ground-truth.json'), JSON.stringify(doc));

test('unconfirmed ground truth keeps the numbers and gives "not shown"; confirmed or legacy truth is unchanged', async (t) => {
  const { casesDir, runDir } = await pairedRun(t, [[true, false]]);
  const read = () => aggregate({ run: runDir, casesDir, minCases: 1 });
  const d = defect('D1');
  for (const doc of [{ defects: [{ ...d, person_confirmed: false }] }, { person_confirmed: true, confirmed_by: null, defects: [d] }]) {
    await writeTruth(casesDir, 'c00', doc);
    const r = await read();
    assert.equal(r.paired.verdict, 'not shown');
    assert.equal(r.paired.reason, 'unconfirmed ground truth');
    assert.equal(r.paired.mean_diff, 1);
    assert.deepEqual(r.unconfirmed_cases, ['c00']);
    assert.match(renderText(r), /unconfirmed ground truth: c00/);
  }
  for (const doc of [{ person_confirmed: true, confirmed_by: 'MK', defects: [d] }, { defects: [d] }]) {
    await writeTruth(casesDir, 'c00', doc);
    const r = await read();
    assert.equal(r.paired.verdict, 'better');
    assert.deepEqual(r.unconfirmed_cases, []);
  }
});

test('an unconfirmed empty key is not a clean case', async (t) => {
  const { casesDir, runDir } = await pairedRun(t, [[true, false]]);
  await writeCase(casesDir, 'empty', []);
  await writeTruth(casesDir, 'empty', { person_confirmed: false, confirmed_by: null, defects: [] });
  await writeArm(runDir, 'empty', { arm: 'skillarray', kind: null, findings: [{ id: 'F1', evidence: ['x'] }] });
  const r = await aggregate({ run: runDir, casesDir, minCases: 1, split: 'all' });
  assert.equal(r.arms.skillarray.clean_runs, 0);
  assert.equal(r.arms.skillarray.false_alarms, 0);
  assert.equal(r.paired.verdict, 'not shown');
  assert.deepEqual(r.unconfirmed_cases, ['empty']);
});

// A paired run whose result files pin the answer key they were run against.
async function pinnedRun(t) {
  const { casesDir, runDir } = await pairedRun(t, [[true, false]]);
  for (const arm of ['skillarray', 'union']) {
    const file = path.join(runDir, 'c00', 'trial-1', arm, 'result.json');
    const result = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...result, truth_digest: truthDigest([defect('D1')]) }));
  }
  return { casesDir, runDir };
}

test('truth digest: an edited key rescores, and the output says so', async (t) => {
  const { casesDir, runDir } = await pinnedRun(t);
  const read = () => aggregate({ run: runDir, casesDir, minCases: 1 });
  assert.equal((await read()).paired.verdict, 'better');
  await writeTruth(casesDir, 'c00', { defects: [{ ...defect('D1'), matches: ['something else'] }] });
  const r = await read();
  assert.deepEqual(r.rescored, [{ case_id: 'c00', trial: 1, arm: 'skillarray' }, { case_id: 'c00', trial: 1, arm: 'union' }]);
  assert.equal(r.arms.skillarray.recall, 0);
  assert.equal(r.paired.verdict, 'not shown');
  assert.match(renderText(r), /^verdict: not shown .*\(rescored: answer key changed since the run\)$/m);
});

test('truth digest: a run that never scored is not listed as rescored', async (t) => {
  const { casesDir, runDir } = await pinnedRun(t);
  const file = path.join(runDir, 'c00', 'trial-1', 'union', 'result.json');
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), status: 'failed', error: 'synthetic failure' }));
  await writeTruth(casesDir, 'c00', { defects: [{ ...defect('D1'), matches: ['something else'] }] });
  const r = await aggregate({ run: runDir, casesDir, minCases: 1 });
  assert.deepEqual(r.rescored, [{ case_id: 'c00', trial: 1, arm: 'skillarray' }]);
});

test('truth digest: description and confirmation edits do not count', async (t) => {
  const { casesDir, runDir } = await pinnedRun(t);
  const edited = { ...defect('D1'), description: 'reworded', person_confirmed: true, confirmed_by: 'MK' };
  await writeFile(path.join(casesDir, 'c00', 'ground-truth.json'), `${String.fromCharCode(0xfeff)}${JSON.stringify({ defects: [edited] }, null, 2).replace(/\n/g, '\r\n')}`);
  const r = await aggregate({ run: runDir, casesDir, minCases: 1 });
  assert.deepEqual([r.rescored, r.truth_unpinned], [[], []]);
  assert.doesNotMatch(renderText(r), /rescored/);
});

test('truth digest: a result without one is listed as unpinned', async (t) => {
  const { casesDir, runDir } = await pairedRun(t, [[true, false]]);
  const r = await aggregate({ run: runDir, casesDir, minCases: 1 });
  assert.deepEqual([r.rescored, r.truth_unpinned], [[], ['c00']]);
});

test('location-only matches are counted per arm in the JSON and the table', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  const defects = [{ id: 'D1', file: 'a.py', line: 24 }, { id: 'D2', matches: ['hint-D2'] }];
  await writeCase(casesDir, 'c1', defects);
  const byLocation = { id: 'F1', evidence: ['a.py:30'] };
  const byHint = { id: 'F2', evidence: ['hint-D2'] };
  await writeArm(runDir, 'c1', { arm: 'skillarray', findings: [byLocation, byHint] });
  await writeArm(runDir, 'c1', { arm: 'union', findings: [byHint] });
  const r = await aggregate({ run: runDir, casesDir });
  assert.deepEqual([r.arms.skillarray.found, r.arms.skillarray.location_only_found, r.arms.union.location_only_found], [2, 1, 0]);
  const text = renderText(r);
  assert.match(text, /^arm +recall +loc-only /m);
  assert.match(text, /^skillarray +100\.0% +1 /m);
  assert.match(text, /^union +50\.0% +0 /m);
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

test('headroom warning: baseline recall of 95% or more warns in text and JSON; 90% does not', async (t) => {
  const flags = (baselineFound) => Array.from({ length: 20 }, (_, i) => [true, i < baselineFound]);
  const a = await pairedRun(t, flags(19));
  const ra = await aggregate({ run: a.runDir, casesDir: a.casesDir });
  assert.equal(ra.paired.baseline_recall, 0.95);
  assert.equal(ra.paired.headroom_warning, true);
  assert.equal(ra.paired.ceiling_warning, false, 'one trial was not at the ceiling');
  assert.match(renderText(ra), /WARNING: the union baseline found 95\.0% of the defects.*too easy to show a gain/);
  const b = await pairedRun(t, flags(18));
  const rb = await aggregate({ run: b.runDir, casesDir: b.casesDir });
  assert.equal(rb.paired.baseline_recall, 0.9);
  assert.equal(rb.paired.headroom_warning, false);
  assert.doesNotMatch(renderText(rb), /WARNING/);
});

test('ceiling warning: every compared trial found by both arms warns, even with a different baseline', async (t) => {
  const { casesDir, runDir } = await pairedRun(t, Array(6).fill([true, true]), 'claude-alone');
  const r = await aggregate({ run: runDir, casesDir, baseline: 'claude-alone' });
  assert.equal(r.paired.compared_trials, 6);
  assert.equal(r.paired.ceiling_trials, 6);
  assert.equal(r.paired.ceiling_warning, true);
  assert.match(renderText(r), /WARNING: both arms found every defect in all 6 compared trials/);
});

test('no warning when there is nothing to compare', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  await writeCase(casesDir, 'c00', [defect('D1')]);
  await writeArm(runDir, 'c00', { arm: 'skillarray', findings: [] });
  const r = await aggregate({ run: runDir, casesDir });
  assert.deepEqual([r.paired.headroom_warning, r.paired.ceiling_warning, r.paired.baseline_recall], [false, false, null]);
  assert.doesNotMatch(renderText(r), /WARNING/);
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
  assert.equal(r.paired.verdict, 'not shown', 'resamples that drop the big case swing positive, so the interval spans 0');
});

test('verdict not shown: identical recall in every case', async (t) => {
  const { casesDir, runDir } = await pairedRun(t, [...Array(5).fill([true, true]), ...Array(5).fill([false, false])]);
  const r = await aggregate({ run: runDir, casesDir });
  assert.equal(r.paired.verdict, 'not shown');
  assert.equal(r.paired.mean_diff, 0);
});

test('verdict not shown: wins and losses cancel, interval is wide', async (t) => {
  const { casesDir, runDir } = await pairedRun(t, [...Array(5).fill([true, false]), ...Array(5).fill([false, true])]);
  const r = await aggregate({ run: runDir, casesDir });
  assert.equal(r.paired.verdict, 'not shown');
  assert.ok(r.paired.ci_lower < 0 && r.paired.ci_upper > 0);
});

test('a missing arm is reported, not thrown: nothing to pair, the other arms still listed', async (t) => {
  const { casesDir, runDir } = await pairedRun(t, Array(10).fill([true, false]), 'claude-alone');
  const r = await aggregate({ run: runDir, casesDir });
  assert.equal(r.paired.verdict, 'not shown');
  assert.deepEqual(r.paired.missing_arms, ['union']);
  assert.match(r.paired.reason, /arm "union" has no runs in split "eval"/);
  assert.ok(r.arms.skillarray && r.arms['claude-alone']);
  assert.match(renderText(r), /missing arm: union has no runs in split eval/);
  const both = await aggregate({ run: runDir, casesDir, baseline: 'union-verify' });
  assert.deepEqual(both.paired.missing_arms, ['union-verify']);
});

test('union-verify is a valid baseline', async (t) => {
  const { casesDir, runDir } = await pairedRun(t, Array(10).fill([true, false]), 'union-verify');
  const r = await aggregate({ run: runDir, casesDir, baseline: 'union-verify' });
  assert.equal(r.paired.verdict, 'better');
  assert.equal(parseArgs(['--run', 'x', '--baseline', 'union-verify']).baseline, 'union-verify');
});

test('--baseline-run: a skillarray-only round is paired with a baseline arm stored in another run folder', async (t) => {
  const stored = await pairedRun(t, Array(10).fill([true, false]));
  const round = await tmpRoot(t);
  for (let i = 0; i < 10; i += 1) {
    const id = `c${String(i).padStart(2, '0')}`;
    await writeCase(round.casesDir, id, [defect('D1')]);
    await writeArm(round.runDir, id, { arm: 'skillarray', findings: foundFindings([defect('D1')]) });
  }
  const r = await aggregate({ run: round.runDir, casesDir: round.casesDir, baselineRun: stored.runDir });
  assert.equal(r.paired.n_cases, 10);
  assert.equal(r.paired.mean_diff, 1);
  assert.equal(r.paired.verdict, 'better');
  assert.equal(r.baseline_run, stored.runDir);
  await assert.rejects(() => aggregate({ run: stored.runDir, casesDir: stored.casesDir, baselineRun: stored.runDir }), /already has runs of arm "union"/);
  assert.equal(parseArgs(['--run', 'x', '--baseline-run', 'y']).baselineRun, 'y');
});

test('baseline option picks the arm to pair against', async (t) => {
  const { casesDir, runDir } = await pairedRun(t, Array(10).fill([true, false]), 'claude-alone');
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

test('rate_limited runs are counted apart, left out of the paired comparison with a count, and not scored as misses', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  const d = [defect('D1')];
  for (const id of ['a', 'b', 'c']) await writeCase(casesDir, id, d);
  await writeArm(runDir, 'a', { arm: 'skillarray', findings: foundFindings(d) });
  await writeArm(runDir, 'a', { arm: 'union', findings: [] });
  await writeArm(runDir, 'b', { arm: 'skillarray', status: 'rate_limited' });
  await writeArm(runDir, 'b', { arm: 'union', findings: [] });
  await writeArm(runDir, 'c', { arm: 'skillarray', findings: foundFindings(d) });
  await writeArm(runDir, 'c', { arm: 'union', status: 'rate_limited' });
  const r = await aggregate({ run: runDir, casesDir });
  assert.equal(r.paired.n_cases, 1);
  assert.equal(r.paired.rate_limited_excluded, 2);
  assert.deepEqual(r.paired.excluded.map((e) => [e.case_id, e.skillarray, e.union]), [['b', 'rate_limited', 'completed'], ['c', 'completed', 'rate_limited']]);
  assert.deepEqual([r.arms.skillarray.rate_limited, r.arms.skillarray.failed, r.arms.union.rate_limited], [1, 0, 1]);
  assert.equal(r.arms.skillarray.recall_failures_as_misses, 1, 'a rate-limited run is not a miss');
  assert.match(renderText(r), /rate-limited pairs excluded: 2/);
});

test('old runs: a "failed" run whose saved CLI output shows a usage limit is read as rate_limited, and a union built on it too', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  await writeCase(casesDir, 'a', [defect('D1')]);
  await writeArm(runDir, 'a', { arm: 'skillarray', status: 'failed' });
  await writeArm(runDir, 'a', { arm: 'claude-alone', status: 'failed' });
  await writeArm(runDir, 'a', { arm: 'union', status: 'failed' });
  await writeArm(runDir, 'a', { arm: 'codex-alone', status: 'failed' });
  const limit = JSON.stringify({ is_error: true, api_error_status: 429, result: 'You\'ve hit your 5-hour limit' });
  await mkdir(path.join(runDir, 'a', 'trial-1', 'claude-alone', 'dispatch'), { recursive: true });
  await writeFile(path.join(runDir, 'a', 'trial-1', 'claude-alone', 'dispatch', 'stdout.json'), limit);
  await writeFile(path.join(runDir, 'a', 'trial-1', 'skillarray', 'orchestrator-stdout.json'), limit);
  const r = await aggregate({ run: runDir, casesDir, baseline: 'union' });
  assert.equal(r.arms.skillarray.rate_limited, 1);
  assert.equal(r.arms['claude-alone'].rate_limited, 1);
  assert.equal(r.arms.union.rate_limited, 1, 'union failed only because claude-alone hit the limit');
  assert.equal(r.arms['codex-alone'].failed, 1, 'no limit signal: stays failed');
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

test('only a missing mapping.json is absent: an unreadable or invalid one is a score error, never automatic matching', async (t) => {
  const d = [defect('D1')];
  for (const [name, make] of [
    ['folder', (file) => mkdir(file)],
    ['invalid JSON', (file) => writeFile(file, '{nope')],
    ['missing', null],
  ]) {
    const { casesDir, runDir } = await tmpRoot(t);
    await writeCase(casesDir, 'a', d);
    await writeArm(runDir, 'a', { arm: 'skillarray', findings: foundFindings(d) });
    if (make) await make(path.join(runDir, 'a', 'trial-1', 'skillarray', 'mapping.json'));
    const [run] = await loadRuns(runDir, casesDir);
    if (make) {
      assert.match(run.score_error ?? '', /mapping\.json/, name);
      assert.equal(run.score, null, name);
    } else {
      assert.equal(run.score_error, null, name);
      assert.equal(run.score.recall, 1, name);
    }
  }
});

test('two records of one (case, trial, arm) are refused, whatever their order', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  const d = [defect('D1')];
  await writeCase(casesDir, 'a', d);
  await writeArm(runDir, 'a', { arm: 'skillarray', findings: foundFindings(d) });
  const copy = path.join(runDir, 'b', 'trial-1', 'skillarray');
  await mkdir(copy, { recursive: true });
  await writeFile(path.join(copy, 'result.json'), JSON.stringify({ status: 'completed', findings: [], case_id: 'a', split: 'eval' }));
  await assert.rejects(loadRuns(runDir, casesDir), (err) => err instanceof AggregateError
    && /case "a" trial 1 arm "skillarray"/.test(err.message)
    && err.message.includes(path.join(runDir, 'a', 'trial-1', 'skillarray', 'result.json'))
    && err.message.includes(path.join(copy, 'result.json')));
  const record = (arm, found) => ({ arm, case_id: 'c', kind: 'defect', trial: 1, score: { counts: { true_positives: found } }, defects: [{}] });
  for (const order of [[0, 1], [1, 0]]) {
    assert.throws(() => pairedDifference([record('union', 0), ...order.map((n) => record('skillarray', n))], 'union'), /case "c" trial 1 arm "skillarray"/);
  }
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

test('fewer than 5 paired cases is "not shown" whatever the interval; 5 identical cases read not shown without the too-few note', async (t) => {
  const two = await pairedRun(t, Array(2).fill([true, false]));
  const r2 = await aggregate({ run: two.runDir, casesDir: two.casesDir });
  assert.equal(r2.paired.ci_lower, 1);
  assert.equal(r2.paired.ci_upper, 1);
  assert.equal(r2.paired.verdict, 'not shown');
  assert.equal(r2.paired.min_cases, 5);
  assert.match(renderText(r2), /too few paired cases \(n < 5\)/);
  const five = await pairedRun(t, Array(5).fill([true, true]));
  const r5 = await aggregate({ run: five.runDir, casesDir: five.casesDir });
  assert.equal(r5.paired.verdict, 'not shown');
  assert.doesNotMatch(renderText(r5), /too few/);
  assert.equal((await aggregate({ run: two.runDir, casesDir: two.casesDir, minCases: 2 })).paired.verdict, 'better');
  assert.equal(parseArgs(['--run', 'x']).minCases, 5);
  assert.equal(parseArgs(['--run', 'x', '--min-cases', '3']).minCases, 3);
  assert.throws(() => parseArgs(['--run', 'x', '--min-cases', 'a']), AggregateError);
});

test('--min-diff and --confidence: parsed in points and percent, validated, and used by the verdict', async (t) => {
  const a = parseArgs(['--run', 'x']);
  assert.deepEqual([a.minDiff, a.confidence], [0.05, 0.9]);
  const b = parseArgs(['--run', 'x', '--min-diff', '10', '--confidence', '95']);
  assert.deepEqual([b.minDiff, b.confidence], [0.1, 0.95]);
  assert.throws(() => parseArgs(['--run', 'x', '--min-diff', '-1']), /--min-diff/);
  assert.throws(() => parseArgs(['--run', 'x', '--confidence', '100']), /--confidence/);
  assert.throws(() => parseArgs(['--run', 'x', '--confidence', 'abc']), /--confidence/);
  const { casesDir, runDir } = await tmpRoot(t);
  const d = [defect('D1'), defect('D2'), defect('D3'), defect('D4'), defect('D5'), defect('D6'), defect('D7'), defect('D8'), defect('D9'), defect('D10')];
  for (let i = 0; i < 10; i += 1) {
    const id = `c${i}`;
    await writeCase(casesDir, id, d);
    await writeArm(runDir, id, { arm: 'skillarray', findings: foundFindings(d.slice(0, 7)) });
    await writeArm(runDir, id, { arm: 'union', findings: foundFindings(d.slice(0, 6)) });
  }
  assert.equal((await aggregate({ run: runDir, casesDir })).paired.verdict, 'better', '+10 points clears the 5 point minimum');
  assert.equal((await aggregate({ run: runDir, casesDir, minDiff: 0.2 })).paired.verdict, 'not shown');
});

test('real_unplanted: per-arm total in the JSON and the "unplanted real" column; refuted and real-unplanted findings are not false alarms', async (t) => {
  const { casesDir, runDir } = await tmpRoot(t);
  await writeCase(casesDir, 'clean1', []);
  const findings = [
    { id: 'N1', severity: 'LOW', evidence: ['noise'] },
    { id: 'R1', severity: 'LOW', evidence: ['real'] },
    { id: 'X1', severity: 'LOW', final_state: 'settled-refuted', evidence: ['refuted'] },
  ];
  await writeArm(runDir, 'clean1', { arm: 'skillarray', findings, kind: 'clean', mapping: { real_unplanted: ['R1'] } });
  await writeArm(runDir, 'clean1', { arm: 'union', findings: [], kind: 'clean' });
  const r = await aggregate({ run: runDir, split: 'eval', casesDir });
  assert.equal(r.arms.skillarray.real_unplanted, 1);
  assert.equal(r.arms.skillarray.false_alarms_per_clean_case, 1);
  assert.equal(r.arms.union.real_unplanted, 0);
  const lines = renderText(r).split('\n');
  const head = lines.find((l) => l.startsWith('arm'));
  assert.match(head, /false alarms\/clean +unplanted real +cost/);
  assert.match(lines.find((l) => l.startsWith('skillarray')), /1\.00 +1 +n\/a/);
});
