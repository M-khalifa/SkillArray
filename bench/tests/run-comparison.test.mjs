// Provider-independent tests for ../run-comparison.mjs, exercised against
// bench/adapters/fake.mjs -- no network, no spawned process, no provider
// credentials. Run: node --test bench/tests/run-comparison.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, runCases, loadCase, parseArgs, validateArmResult, RunComparisonError, KNOWN_ARMS, DEFAULT_ARMS, KNOWN_STATUSES, aggregateArms } from '../run-comparison.mjs';
import { makeFakeAdapter } from '../adapters/fake.mjs';
import { truthDigest } from '../score.mjs';

const CASE_DIR = fileURLToPath(new URL('../cases/fixture-trivial-defect', import.meta.url));

async function withTmpOut(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'run-comparison-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const COMPLETED_EMPTY = { status: 'completed', findings: [], usage: { source: 'unavailable' }, artifacts: [], deviations: [] };

test('parseArgs: requires --case, --out, and a valid --adapter', () => {
  assert.throws(() => parseArgs(['--out', 'x', '--adapter', 'fake']), /--case/);
  assert.throws(() => parseArgs(['--case', 'x', '--adapter', 'fake']), /--out/);
  assert.throws(() => parseArgs(['--case', 'x', '--out', 'y']), /--adapter/);
  assert.throws(() => parseArgs(['--case', 'x', '--out', 'y', '--adapter', 'bogus']), /must be "fake" or "live"/);
});

test('parseArgs: --arms rejects an unknown arm name', () => {
  assert.throws(
    () => parseArgs(['--case', 'x', '--out', 'y', '--adapter', 'fake', '--arms', 'not-a-real-arm']),
    /unknown arm/
  );
});

test('parseArgs: --trials must be a positive integer', () => {
  assert.throws(() => parseArgs(['--case', 'x', '--out', 'y', '--adapter', 'fake', '--trials', '0']), /positive integer/);
  assert.throws(() => parseArgs(['--case', 'x', '--out', 'y', '--adapter', 'fake', '--trials', '-1']), /positive integer/);
  assert.equal(parseArgs(['--case', 'x', '--out', 'y', '--adapter', 'fake', '--trials', '3']).trials, 3);
});

test('parseArgs: defaults to the four default arms (union-verify is opt-in) and 1 trial', () => {
  const args = parseArgs(['--case', 'x', '--out', 'y', '--adapter', 'fake']);
  assert.deepEqual(args.arms, DEFAULT_ARMS);
  assert.deepEqual(DEFAULT_ARMS, ['claude-alone', 'codex-alone', 'union', 'skillarray']);
  assert.ok(KNOWN_ARMS.includes('union-verify') && !DEFAULT_ARMS.includes('union-verify'));
  assert.equal(args.trials, 1);
  assert.equal(args.pluginDir, null);
  assert.deepEqual(parseArgs(['--case', 'x', '--out', 'y', '--adapter', 'fake', '--arms', 'union,union-verify']).arms, ['union', 'union-verify']);
});

test('parseArgs: --plugin-dir is read, and run() hands it to the adapter as config.pluginDir', async (t) => {
  assert.equal(parseArgs(['--case', 'x', '--out', 'y', '--adapter', 'fake', '--plugin-dir', 'some/plugin']).pluginDir, 'some/plugin');
  assert.throws(() => parseArgs(['--case', 'x', '--out', 'y', '--adapter', 'fake', '--plugin-dir']), /requires a value/);
  const out = await withTmpOut(t);
  const seen = [];
  const runArm = async ({ config }) => { seen.push(config); return COMPLETED_EMPTY; };
  await run({ case: CASE_DIR, out, adapter: 'fake', arms: ['skillarray'], trials: 1, pluginDir: 'C:\\plugins\\cross-review' }, { runArm });
  assert.deepEqual(seen, [{ pluginDir: 'C:\\plugins\\cross-review' }]);
});

test('a rate_limited arm result is a valid status: recorded, never scored, counted apart from failures', async (t) => {
  assert.ok(KNOWN_STATUSES.includes('rate_limited'));
  const out = await withTmpOut(t);
  const limited = { status: 'rate_limited', findings: null, error: 'hit the limit', usage: { source: 'unavailable' }, artifacts: [], deviations: [] };
  const summary = await run({ case: CASE_DIR, out, adapter: 'fake', arms: ['claude-alone'], trials: 2 }, { runArm: makeFakeAdapter({ 'claude-alone': limited }) });
  assert.equal(summary.trials[0].arms[0].status, 'rate_limited');
  assert.equal(summary.trials[0].arms[0].score, null);
  assert.equal(summary.aggregate['claude-alone'].rate_limited, 2);
  assert.equal(summary.aggregate['claude-alone'].completed, 0);
  assert.doesNotThrow(() => validateArmResult(limited, 'claude-alone'));
  assert.throws(() => validateArmResult({ ...limited, findings: [] }, 'claude-alone'), /must not report findings/);
});

test('run(): the plugin record an adapter returns reaches result.json and the summary', async (t) => {
  const out = await withTmpOut(t);
  const plugin = { requested: { name: 'cross-review', version: '1.0.0', sha256: 'abc' }, used_matches_requested: true };
  const summary = await run({ case: CASE_DIR, out, adapter: 'fake', arms: ['skillarray'], trials: 1 }, { runArm: makeFakeAdapter({ skillarray: { ...COMPLETED_EMPTY, plugin } }) });
  assert.deepEqual(summary.trials[0].arms[0].plugin, plugin);
  const saved = JSON.parse(await readFile(path.join(out, 'trial-1', 'skillarray', 'result.json'), 'utf8'));
  assert.deepEqual(saved.plugin, plugin);
});

test('run(): case loading fails closed on a missing case.json/ground-truth.json', async (t) => {
  const out = await withTmpOut(t);
  const args = { case: path.join(tmpdir(), 'does-not-exist'), out, adapter: 'fake', arms: ['claude-alone'], trials: 1 };
  await assert.rejects(() => run(args, { runArm: makeFakeAdapter({}) }), RunComparisonError);
});

test('run(): a completed arm writes result.json and score.json under trial-N/<arm>/', async (t) => {
  const out = await withTmpOut(t);
  const runArm = makeFakeAdapter({ 'claude-alone': COMPLETED_EMPTY });
  const args = { case: CASE_DIR, out, adapter: 'fake', arms: ['claude-alone'], trials: 1 };
  const summary = await run(args, { runArm });

  const resultPath = path.join(out, 'trial-1', 'claude-alone', 'result.json');
  const scorePath = path.join(out, 'trial-1', 'claude-alone', 'score.json');
  const result = JSON.parse(await readFile(resultPath, 'utf8'));
  const score = JSON.parse(await readFile(scorePath, 'utf8'));
  assert.equal(result.status, 'completed');
  assert.equal(score.counts.total_defects, 1, 'ground-truth.json\'s one fixture defect must reach scoreRun');
  assert.equal(summary.trials.length, 1);
  assert.equal(summary.trials[0].arms[0].arm, 'claude-alone');
});

test('run(): --trials N repeats every arm N times in trial-major order (all arms trial 1, then all arms trial 2)', async (t) => {
  const out = await withTmpOut(t);
  const order = [];
  const runArm = makeFakeAdapter({
    'claude-alone': (packet, trialIndex) => { order.push(`claude-alone:${trialIndex}`); return COMPLETED_EMPTY; },
    'codex-alone': (packet, trialIndex) => { order.push(`codex-alone:${trialIndex}`); return COMPLETED_EMPTY; },
  });
  const args = { case: CASE_DIR, out, adapter: 'fake', arms: ['claude-alone', 'codex-alone'], trials: 2 };
  await run(args, { runArm });
  assert.deepEqual(order, ['claude-alone:0', 'codex-alone:0', 'claude-alone:1', 'codex-alone:1']);
});

test('run(): a failed arm is recorded with status "failed" and no findings/score, never a fabricated result', async (t) => {
  const out = await withTmpOut(t);
  const runArm = makeFakeAdapter({
    'claude-alone': { status: 'failed', findings: null, error: 'fixture: dispatch refused', usage: { source: 'unavailable' }, artifacts: [], deviations: [] },
  });
  const args = { case: CASE_DIR, out, adapter: 'fake', arms: ['claude-alone'], trials: 1 };
  const summary = await run(args, { runArm });
  assert.equal(summary.trials[0].arms[0].status, 'failed');
  assert.equal(summary.trials[0].arms[0].score, null);
  const result = JSON.parse(await readFile(path.join(out, 'trial-1', 'claude-alone', 'result.json'), 'utf8'));
  assert.equal(result.findings, null);
});

test('run(): a timed_out arm is recorded distinctly from failed', async (t) => {
  const out = await withTmpOut(t);
  const runArm = makeFakeAdapter({
    'claude-alone': { status: 'timed_out', findings: null, error: 'fixture: exceeded timeout', usage: { source: 'unavailable' }, artifacts: [], deviations: [] },
  });
  const args = { case: CASE_DIR, out, adapter: 'fake', arms: ['claude-alone'], trials: 1 };
  const summary = await run(args, { runArm });
  assert.equal(summary.trials[0].arms[0].status, 'timed_out');
});

test('validateArmResult: rejects an unknown status string rather than passing it through', () => {
  assert.throws(() => validateArmResult({ status: 'done' }, 'claude-alone'), /unknown status/);
});

test('validateArmResult: a "completed" status with non-array findings is rejected -- the malformed-result case', () => {
  assert.throws(
    () => validateArmResult({ status: 'completed', findings: 'not-an-array' }, 'claude-alone'),
    /findings is not an array/
  );
});

test('validateArmResult: a non-"completed" status carrying findings is rejected -- a failed arm must not also report findings', () => {
  assert.throws(
    () => validateArmResult({ status: 'failed', findings: [] }, 'claude-alone'),
    /must not report findings/
  );
});

test('run(): an adapter that throws for an arm is caught and recorded as status "malformed", never crashes the whole run', async (t) => {
  const out = await withTmpOut(t);
  const runArm = makeFakeAdapter({
    'claude-alone': new Error('fixture: adapter internal error'),
    'codex-alone': COMPLETED_EMPTY,
  });
  const args = { case: CASE_DIR, out, adapter: 'fake', arms: ['claude-alone', 'codex-alone'], trials: 1 };
  const summary = await run(args, { runArm });
  assert.equal(summary.trials[0].arms[0].status, 'malformed');
  assert.equal(summary.trials[0].arms[1].status, 'completed', 'one arm\'s crash must not prevent a later arm in the same trial from running');
});

test('run(): an adapter returning malformed JSON-shaped garbage (not an Error, not a valid ArmResult) is caught as "malformed"', async (t) => {
  const out = await withTmpOut(t);
  const runArm = makeFakeAdapter({ 'claude-alone': 'just a string, not an ArmResult object' });
  const args = { case: CASE_DIR, out, adapter: 'fake', arms: ['claude-alone'], trials: 1 };
  const summary = await run(args, { runArm });
  assert.equal(summary.trials[0].arms[0].status, 'malformed');
});

test('run(): a completed arm with a real (non-empty) finding scores a true positive against ground truth', async (t) => {
  const out = await withTmpOut(t);
  const runArm = makeFakeAdapter({
    'claude-alone': {
      status: 'completed',
      findings: [{ id: 'F1', severity: 'LOW', evidence: ['fixture-defect-marker found in src/x.py'] }],
      usage: { source: 'unavailable' },
      artifacts: [],
      deviations: [],
    },
  });
  const args = { case: CASE_DIR, out, adapter: 'fake', arms: ['claude-alone'], trials: 1 };
  await run(args, { runArm });
  const score = JSON.parse(await readFile(path.join(out, 'trial-1', 'claude-alone', 'score.json'), 'utf8'));
  assert.equal(score.counts.true_positives, 1, 'the fixture ground-truth defect D1 must be matched by its substring hint');
  assert.equal(score.recall, 1);
});

test('run(): every arm in every trial receives the same packet content (fairness invariance -- one task packet per case, no arm-specific field)', async (t) => {
  const out = await withTmpOut(t);
  const seenPackets = [];
  const runArm = makeFakeAdapter({
    'claude-alone': (packet) => { seenPackets.push(packet); return COMPLETED_EMPTY; },
    'codex-alone': (packet) => { seenPackets.push(packet); return COMPLETED_EMPTY; },
  });
  const args = { case: CASE_DIR, out, adapter: 'fake', arms: ['claude-alone', 'codex-alone'], trials: 2 };
  await run(args, { runArm });
  assert.equal(seenPackets.length, 4);
  assert.ok(seenPackets.every((p) => JSON.stringify(p) === JSON.stringify(seenPackets[0])), 'the same packet content must reach every arm/trial');
  assert.equal(seenPackets[0].arm, undefined, 'packet must not carry an arm-specific field');
});

// A case whose target is a real folder with a .git entry; returns the case dir and the target.
async function isolationCase(t) {
  const root = await withTmpOut(t);
  const target = path.join(root, 'target-src');
  await mkdir(path.join(target, '.git'), { recursive: true });
  await mkdir(path.join(target, 'sub'), { recursive: true });
  await writeFile(path.join(target, '.git', 'config'), 'x');
  await writeFile(path.join(target, 'a.mjs'), 'export const a = 1;\n');
  await writeFile(path.join(target, 'sub', 'b.mjs'), 'export const b = 2;\n');
  const caseDir = await writeTestCase(path.join(root, 'cases'), 'iso', { target });
  return { root, target, caseDir };
}

test('run(): each arm run reviews a fresh outside copy without .git, no ancestor holds bench/cases, and the copy is removed afterwards', async (t) => {
  const { root, target, caseDir } = await isolationCase(t);
  const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const seen = [];
  const runArm = makeFakeAdapter({
    'claude-alone': async (packet) => {
      const copy = packet.case.target;
      let ancestorHasCases = false;
      for (let dir = copy; path.dirname(dir) !== dir; dir = path.dirname(dir)) {
        if (existsSync(path.join(dir, 'bench', 'cases'))) ancestorHasCases = true;
      }
      seen.push({ copy, files: (await readdir(copy, { recursive: true })).sort(), ancestorHasCases });
      return COMPLETED_EMPTY;
    },
  });
  await run({ case: caseDir, out: path.join(root, 'out'), adapter: 'fake', arms: ['claude-alone'], trials: 2 }, { runArm });
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0].copy, seen[1].copy, 'a fresh copy per trial');
  for (const s of seen) {
    assert.notEqual(s.copy, target);
    assert.ok(path.relative(repoRoot, s.copy).startsWith('..'), 'copy is outside the repository');
    assert.deepEqual(s.files, ['a.mjs', 'sub', path.join('sub', 'b.mjs')]);
    assert.equal(s.ancestorHasCases, false, 'ground truth is not reachable from the copy');
    assert.equal(existsSync(s.copy), false, 'copy removed after the run');
  }
  assert.ok(existsSync(path.join(target, '.git', 'config')), 'the original target is untouched');
});

test('run(): the copy goes under --work-root when given, and is removed even if the adapter throws', async (t) => {
  const { root, caseDir } = await isolationCase(t);
  const workRoot = path.join(root, 'work');
  let copy = null;
  const runArm = makeFakeAdapter({ 'claude-alone': (packet) => { copy = packet.case.target; throw new Error('boom'); } });
  const summary = await run({ case: caseDir, out: path.join(root, 'out'), adapter: 'fake', arms: ['claude-alone'], trials: 1, workRoot }, { runArm });
  assert.equal(summary.trials[0].arms[0].status, 'malformed');
  assert.equal(path.dirname(copy), workRoot);
  assert.equal(existsSync(copy), false);
});

test('--work-root inside the repository is refused, by parseArgs and by run()', async (t) => {
  const { root, caseDir } = await isolationCase(t);
  const inside = path.join(fileURLToPath(new URL('../..', import.meta.url)), 'bench', 'work-root-test');
  assert.throws(() => parseArgs(['--case', 'x', '--out', 'y', '--adapter', 'fake', '--work-root', inside]), /inside the repository/);
  assert.equal(parseArgs(['--case', 'x', '--out', 'y', '--adapter', 'fake', '--work-root', root]).workRoot, root);
  let called = false;
  const runArm = makeFakeAdapter({ 'claude-alone': () => { called = true; return COMPLETED_EMPTY; } });
  await assert.rejects(() => run({ case: caseDir, out: path.join(root, 'out'), adapter: 'fake', arms: ['claude-alone'], trials: 1, workRoot: inside }, { runArm }), /inside the repository/);
  assert.equal(called, false);
  assert.equal(existsSync(inside), false, 'a refused work root is not created');
});

test('run(): a completed arm\'s usage and deviations reach summary.json, not just result.json', async (t) => {
  const out = await withTmpOut(t);
  const runArm = makeFakeAdapter({
    'claude-alone': {
      status: 'completed',
      findings: [],
      usage: { source: 'provider', input_tokens: 100, raw: {} },
      artifacts: [],
      deviations: ['fixture: arm-specific deviation'],
    },
  });
  const args = { case: CASE_DIR, out, adapter: 'fake', arms: ['claude-alone'], trials: 1 };
  const summary = await run(args, { runArm });
  const outcome = summary.trials[0].arms[0];
  assert.equal(outcome.usage.source, 'provider');
  assert.equal(outcome.usage.input_tokens, 100);
  assert.deepEqual(outcome.deviations, ['fixture: arm-specific deviation']);
});

test('run(): a malformed/thrown arm still reports usage:{source:"unavailable"} and deviations:[] in summary.json', async (t) => {
  const out = await withTmpOut(t);
  const runArm = makeFakeAdapter({ 'claude-alone': new Error('fixture: adapter internal error') });
  const args = { case: CASE_DIR, out, adapter: 'fake', arms: ['claude-alone'], trials: 1 };
  const summary = await run(args, { runArm });
  const outcome = summary.trials[0].arms[0];
  assert.deepEqual(outcome.usage, { source: 'unavailable' });
  assert.deepEqual(outcome.deviations, []);
});

test('makeFakeAdapter: throws a clear error for an arm with no script entry, rather than silently defaulting', async () => {
  const runArm = makeFakeAdapter({ 'claude-alone': COMPLETED_EMPTY });
  await assert.rejects(
    () => runArm({ arm: 'codex-alone', caseDir: CASE_DIR, packet: {}, runDir: '/tmp/x', config: {}, trialIndex: 0 }),
    /no script entry for arm "codex-alone"/
  );
});

test('aggregateArms: score mean and spread over completed runs, p50/p95 wall time over all runs, new tokens when metered', () => {
  const arm = (status, recall, ms, usage = { source: 'unavailable' }) => ({ arm: 'skillarray', status, score: status === 'completed' ? { recall, precision: 1, f1: recall } : null, duration_ms: ms, usage });
  const trials = [
    { trial: 1, arms: [arm('completed', 0.5, 1000, { source: 'provider', input_tokens: 10, cache_creation_input_tokens: 5, output_tokens: 5 })] },
    { trial: 2, arms: [arm('completed', 1, 3000, { source: 'provider', input_tokens: 30, output_tokens: 10 })] },
    { trial: 3, arms: [arm('failed', null, 2000)] },
  ];
  const a = aggregateArms(trials).skillarray;
  assert.equal(a.runs, 3);
  assert.equal(a.completed, 2);
  assert.equal(a.recall.mean, 0.75);
  assert.equal(Number(a.recall.stddev.toFixed(4)), 0.3536);
  assert.deepEqual(a.duration_ms, { p50: 2000, p95: 3000 });
  assert.deepEqual(a.new_tokens, { mean: 30, stddev: Number(a.new_tokens.stddev), n: 2, metered_runs: 2, partial_runs: 0 });
  assert.equal(Number(a.new_tokens.stddev.toFixed(4)), 14.1421);
  const one = aggregateArms([{ trial: 1, arms: [arm('timed_out', null, 5)] }]).skillarray;
  assert.deepEqual([one.recall.mean, one.recall.stddev, one.new_tokens.metered_runs], [null, null, 0]);
});

test('aggregateArms: new tokens of a cache-inclusive (Codex) record are input minus cached input plus output', () => {
  const one = (usage) => aggregateArms([{ trial: 1, arms: [{ arm: 'codex-alone', status: 'completed', score: { recall: 1, precision: 1, f1: 1 }, duration_ms: 1, usage }] }])['codex-alone'].new_tokens;
  assert.equal(one({ source: 'provider', input_tokens: 100, cached_input_tokens: 80, output_tokens: 10 }).mean, 30);
  assert.equal(one({ source: 'provider', input_tokens: 100000, cached_input_tokens: 90000, cache_write_input_tokens: 0, output_tokens: 2000 }).mean, 12000);
  assert.deepEqual(one({ source: 'provider', input_tokens: 10, cached_input_tokens: 80, output_tokens: 10 }), { mean: null, stddev: null, n: 0, metered_runs: 0, partial_runs: 0 }, 'more cached than input is not this shape');
});

test('aggregateArms: new tokens of a separate-cache (Claude) record are input plus the cache write plus output; the cache read is not counted', () => {
  const one = (usage) => aggregateArms([{ trial: 1, arms: [{ arm: 'claude-alone', status: 'completed', score: { recall: 1, precision: 1, f1: 1 }, duration_ms: 1, usage }] }])['claude-alone'].new_tokens.mean;
  assert.equal(one({ source: 'provider', input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 900, output_tokens: 5 }), 20);
  assert.equal(one({ source: 'provider', input_tokens: 10, cache_creation_input_tokens: null, cache_read_input_tokens: 900, output_tokens: 5 }), 15);
  assert.equal(one({ source: 'provider', input_tokens: 10, cache_write_input_tokens: 7, output_tokens: 5 }), 22);
});

test('run(): the summary carries a per-arm aggregate and each arm run its wall time', async (t) => {
  const out = await withTmpOut(t);
  const summary = await run({ case: CASE_DIR, out, adapter: 'fake', arms: ['claude-alone'], trials: 2 }, { runArm: makeFakeAdapter({ 'claude-alone': COMPLETED_EMPTY }) });
  assert.ok(Number.isFinite(summary.trials[0].arms[0].duration_ms));
  assert.equal(summary.aggregate['claude-alone'].runs, 2);
  assert.equal(summary.aggregate['claude-alone'].completed, 2);
});

async function writeTestCase(root, id, caseJson, defects = []) {
  const dir = path.join(root, id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'case.json'), JSON.stringify({ id, ...caseJson }));
  await writeFile(path.join(dir, 'ground-truth.json'), JSON.stringify({ defects }));
  return dir;
}

test('live: an unconfirmed case is refused before any launch; fake runs it', async (t) => {
  const root = await withTmpOut(t);
  const good = await writeTestCase(root, 'a-good', { target: null }, [{ id: 'D1' }]);
  const bad = await writeTestCase(root, 'b-bad', { target: null }, [{ id: 'D1', person_confirmed: false }]);
  let calls = 0;
  const deps = { runArm: async () => { calls += 1; return COMPLETED_EMPTY; } };
  const args = { casesDir: null, arms: ['claude-alone'], trials: 1 };
  const out = path.join(root, 'out');
  await assert.rejects(() => runCases({ ...args, caseList: [good, bad], out, adapter: 'live' }, deps), /unconfirmed ground truth.*"b-bad"/);
  await assert.rejects(() => run({ ...args, case: bad, out, adapter: 'live' }, deps), /unconfirmed ground truth/);
  assert.equal(calls, 0);
  assert.equal(existsSync(out), false);
  await runCases({ ...args, caseList: [good, bad], out, adapter: 'fake' }, deps);
  assert.equal(calls, 2);
});

test('run(): each result pins the digest of the answer key it ran against', async (t) => {
  const root = await withTmpOut(t);
  const defects = [{ id: 'D1', file: 'a.py', line: 3, matches: ['x'] }];
  const dir = await writeTestCase(root, 'pin', { target: null }, defects);
  await run({ case: dir, out: path.join(root, 'out'), adapter: 'fake', arms: ['claude-alone'], trials: 1 }, { runArm: async () => COMPLETED_EMPTY });
  const result = JSON.parse(await readFile(path.join(root, 'out', 'trial-1', 'claude-alone', 'result.json'), 'utf8'));
  assert.match(result.truth_digest, /^[0-9a-f]{64}$/);
  assert.equal(result.truth_digest, truthDigest(defects));
});

test('loadCase: a relative target resolves against the repository root, not the cwd; an absolute one is kept', async (t) => {
  const root = await withTmpOut(t);
  const rel = await writeTestCase(root, 'rel', { target: 'bench/targets/some-target' });
  const abs = await writeTestCase(root, 'abs', { target: root });
  const none = await writeTestCase(root, 'none', { target: null });
  const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const before = process.cwd();
  process.chdir(root);
  try {
    assert.equal((await loadCase(rel)).caseJson.target, path.join(repoRoot, 'bench', 'targets', 'some-target'));
    assert.equal((await loadCase(abs)).caseJson.target, root);
    assert.equal((await loadCase(none)).caseJson.target, null);
  } finally {
    process.chdir(before);
  }
});

test('parseArgs: --case repeats, --cases takes a directory, the two cannot be combined', () => {
  const base = ['--out', 'y', '--adapter', 'fake'];
  assert.deepEqual(parseArgs(['--case', 'a', '--case', 'b', ...base]).caseList, ['a', 'b']);
  assert.equal(parseArgs(['--case', 'a', ...base]).case, 'a');
  assert.equal(parseArgs(['--case', 'a', '--case', 'b', ...base]).case, null);
  assert.equal(parseArgs(['--cases', 'dir', ...base]).casesDir, 'dir');
  assert.throws(() => parseArgs(['--case', 'a', '--cases', 'dir', ...base]), /cannot be combined/);
  assert.throws(() => parseArgs(base), /--case/);
});

test('runCases: --cases runs every case with a case.json, sorted by id, into <out>/<case-id>/trial-<n>/<arm>/', async (t) => {
  const root = await withTmpOut(t);
  const casesDir = path.join(root, 'cases');
  await writeTestCase(casesDir, 'zeta', { kind: 'defect', split: 'eval' }, [{ id: 'D1', severity: 'HIGH', matches: ['marker'] }]);
  await writeTestCase(casesDir, 'alpha', { kind: 'clean', split: 'dev' });
  await mkdir(path.join(casesDir, 'not-a-case'), { recursive: true });
  const seen = [];
  const runArm = makeFakeAdapter({ 'claude-alone': (packet) => { seen.push(packet.case.id); return COMPLETED_EMPTY; } });
  const out = path.join(root, 'out');
  const summary = await runCases({ casesDir, caseList: [], out, adapter: 'fake', arms: ['claude-alone'], trials: 2 }, { runArm });
  assert.deepEqual(seen, ['alpha', 'alpha', 'zeta', 'zeta']);
  assert.deepEqual(summary.cases.map((c) => c.case), ['alpha', 'zeta']);
  const result = JSON.parse(await readFile(path.join(out, 'zeta', 'trial-2', 'claude-alone', 'result.json'), 'utf8'));
  assert.deepEqual([result.case_id, result.kind, result.split], ['zeta', 'defect', 'eval']);
  const score = JSON.parse(await readFile(path.join(out, 'zeta', 'trial-1', 'claude-alone', 'score.json'), 'utf8'));
  assert.equal(score.counts.total_defects, 1, 'each case scores against its own ground truth');
  assert.equal(JSON.parse(await readFile(path.join(out, 'alpha', 'summary.json'), 'utf8')).case, 'alpha');
  assert.equal(JSON.parse(await readFile(path.join(out, 'summary.json'), 'utf8')).cases.length, 2);
});

test('runCases: several --case folders run too; a duplicate id, an unsafe id, and an empty --cases root are rejected', async (t) => {
  const root = await withTmpOut(t);
  const a = await writeTestCase(path.join(root, 'x'), 'a', {});
  const b = await writeTestCase(path.join(root, 'x'), 'b', {});
  const dup = await writeTestCase(path.join(root, 'y'), 'a', {});
  const bad = await writeTestCase(path.join(root, 'z'), 'q', { id: '../escape' });
  const deps = { runArm: makeFakeAdapter({ 'claude-alone': COMPLETED_EMPTY }) };
  const mk = (caseList, casesDir = null) => ({ caseList, casesDir, out: path.join(root, 'out'), adapter: 'fake', arms: ['claude-alone'], trials: 1 });
  const summary = await runCases(mk([b, a]), deps);
  assert.deepEqual(summary.cases.map((c) => c.case), ['a', 'b']);
  await assert.rejects(() => runCases(mk([a, dup]), deps), /duplicate case id/);
  await assert.rejects(() => runCases(mk([bad]), deps), /not a safe directory name/);
  const emptyRoot = path.join(root, 'empty-root');
  await mkdir(emptyRoot, { recursive: true });
  await assert.rejects(() => runCases(mk([], emptyRoot), deps), /no case directories/);
});

test('runCases: ids that differ only by case collide, rejected before any run', async (t) => {
  const root = await withTmpOut(t);
  const upper = await writeTestCase(path.join(root, 'x'), 'Alpha', {});
  const lower = await writeTestCase(path.join(root, 'y'), 'alpha', {});
  let calls = 0;
  const deps = { runArm: makeFakeAdapter({ 'claude-alone': () => { calls += 1; return COMPLETED_EMPTY; } }) };
  await assert.rejects(() => runCases({ caseList: [upper, lower], casesDir: null, out: path.join(root, 'out'), adapter: 'fake', arms: ['claude-alone'], trials: 1 }, deps), /duplicate case id/);
  assert.equal(calls, 0);
});

test('runCases: a folder name that differs from the case.json id is rejected, naming both, before any run', async (t) => {
  const root = await withTmpOut(t);
  const mismatched = await writeTestCase(path.join(root, 'z'), 'folder-name', { id: 'other-id' });
  let calls = 0;
  const deps = { runArm: makeFakeAdapter({ 'claude-alone': () => { calls += 1; return COMPLETED_EMPTY; } }) };
  await assert.rejects(() => runCases({ caseList: [mismatched], casesDir: null, out: path.join(root, 'out'), adapter: 'fake', arms: ['claude-alone'], trials: 1 }, deps), /"folder-name".*"other-id"/);
  assert.equal(calls, 0);
});

test('run(): a single case keeps the flat layout and also records case id, kind and split on the result and summary', async (t) => {
  const out = await withTmpOut(t);
  const summary = await run({ case: CASE_DIR, out, adapter: 'fake', arms: ['claude-alone'], trials: 1 }, { runArm: makeFakeAdapter({ 'claude-alone': COMPLETED_EMPTY }) });
  const result = JSON.parse(await readFile(path.join(out, 'trial-1', 'claude-alone', 'result.json'), 'utf8'));
  assert.deepEqual([result.case_id, result.kind, result.split], ['fixture-trivial-defect', null, null]);
  assert.equal(summary.trials[0].arms[0].case_id, 'fixture-trivial-defect');
});
