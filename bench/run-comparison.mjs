#!/usr/bin/env node
// Provider-independent benchmark orchestration: loads a labeled case, runs
// each requested arm (via an injected adapter -- bench/adapters/fake.mjs for
// tests, bench/adapters/live.mjs for real costed provider calls), writes
// per-trial artifacts, scores each arm with bench/score.mjs's scoreRun(),
// and aggregates a summary. Design: docs/design/benchmark-harness.md.
//
// Non-goals (explicit, not yet built): resume/retry of a partial run,
// parallel trial execution, automatic corpus assembly. This is a
// reproducible one-shot runner, not a scheduler.
//
// Fairness invariance (see docs/design/benchmark-harness.md and this
// session's benchmark fairness rules): each arm changes exactly one
// architectural variable relative to the others whenever practical. Any
// unavoidable deviation from that (a different task packet, a missing
// dispatcher, an injected run-directory instruction) is recorded in
// run metadata's "deviations" array, never silently absorbed.

import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isInside } from './plugin-info.mjs';
import { scoreRun, truthDigest, unconfirmed } from './score.mjs';
import { newTokens } from './tokens.mjs';

// A relative case.json "target" is repository-relative (the parent of bench/), never cwd-relative.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KNOWN_ARMS = ['claude-alone', 'codex-alone', 'union', 'union-verify', 'skillarray'];
const DEFAULT_ARMS = ['claude-alone', 'codex-alone', 'union', 'skillarray'];
const KNOWN_STATUSES = ['completed', 'failed', 'timed_out', 'malformed', 'rate_limited'];

class RunComparisonError extends Error {}

function printUsageAndExit(code) {
  process.stderr.write(
    `Usage: node bench/run-comparison.mjs (--case <dir> [--case <dir> ...] | --cases <dir>) --out <dir> --adapter <fake|live>\n` +
      `  [--arms claude-alone,codex-alone,union,skillarray] [--trials N] [--plugin-dir <path>]\n\n` +
      `--case <dir>: a case directory (see bench/cases/fixture-trivial-defect/ for the shape) --\n` +
      `  must contain case.json and ground-truth.json.\n` +
      `--case may be repeated. --cases <dir> runs every case directory under <dir> that has a\n` +
      `  case.json (cannot be combined with --case). A relative case.json "target" is resolved\n` +
      `  against the repository root.\n` +
      `--out <dir>: run output directory; created if missing. A single --case writes each trial to\n` +
      `  <out>/trial-<n>/<arm>/; several cases write to <out>/<case-id>/trial-<n>/<arm>/.\n` +
      `--adapter <fake|live>: "fake" (bench/adapters/fake.mjs) never makes a real call, but has\n` +
      `  no CLI-injectable script -- it is wired programmatically from tests only, and running\n` +
      `  this CLI with --adapter fake refuses with a pointer to that. "live"\n` +
      `  (bench/adapters/live.mjs) makes real, costed provider calls and is gated the same way\n` +
      `  bench/live-smoke.mjs is (SKILLARRAY_LIVE_SMOKE=1 must be set, or this refuses to run).\n` +
      `--arms <list>: comma-separated subset of ${KNOWN_ARMS.join(', ')}. Default: ${DEFAULT_ARMS.join(', ')}\n` +
      `  (union-verify adds one paid verification call per case and needs union earlier in the same trial).\n` +
      `--plugin-dir <path>: the skillarray arm loads this plugin folder (claude --plugin-dir) instead of only the\n` +
      `  installed plugin; the folder's name, version and content hash are recorded in result.json.\n` +
      `--work-root <dir>: where each arm run gets its own fresh copy of the case target (default: the OS temp folder);\n` +
      `  must be outside the repository, so a reviewer cannot read bench/cases/<id>/ground-truth.json.\n` +
      `--trials <N>: repeat each arm N times (trial-major order: all arms on trial 1, then all\n` +
      `  arms on trial 2, ...) so provider-side drift affects every arm evenly. Default: 1.\n\n` +
      `Non-goals: resume/retry of a partial run, parallel execution, automatic corpus assembly.\n`
  );
  process.exit(code);
}

function parseArgs(argv) {
  const args = { case: null, caseList: [], casesDir: null, out: null, adapter: null, arms: [...DEFAULT_ARMS], trials: 1, pluginDir: null, workRoot: null };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    const takeValue = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new RunComparisonError(`${tok} requires a value`);
      return v;
    };
    if (tok === '--case') args.caseList.push(takeValue());
    else if (tok === '--cases') args.casesDir = takeValue();
    else if (tok === '--out') args.out = takeValue();
    else if (tok === '--adapter') args.adapter = takeValue();
    else if (tok === '--plugin-dir') args.pluginDir = takeValue();
    else if (tok === '--work-root') {
      args.workRoot = takeValue();
      if (isInside(REPO_ROOT, args.workRoot)) throw new RunComparisonError(`--work-root "${args.workRoot}" is inside the repository; the reviewer could read the ground truth there`);
    }
    else if (tok === '--arms') args.arms = takeValue().split(',').map((s) => s.trim()).filter(Boolean);
    else if (tok === '--trials') {
      const v = takeValue();
      if (!/^[1-9][0-9]*$/.test(v)) throw new RunComparisonError('--trials must be a positive integer');
      args.trials = Number(v);
    } else if (tok === '-h' || tok === '--help') printUsageAndExit(0);
    else throw new RunComparisonError(`unrecognized argument: ${tok}`);
  }
  if (args.caseList.length === 0 && !args.casesDir) throw new RunComparisonError('--case <dir> (or --cases <dir>) is required');
  if (args.caseList.length > 0 && args.casesDir) throw new RunComparisonError('--case and --cases cannot be combined');
  if (args.caseList.length === 1) args.case = args.caseList[0];
  if (!args.out) throw new RunComparisonError('--out <dir> is required');
  if (args.adapter !== 'fake' && args.adapter !== 'live') {
    throw new RunComparisonError('--adapter must be "fake" or "live"');
  }
  for (const arm of args.arms) {
    if (!KNOWN_ARMS.includes(arm)) {
      throw new RunComparisonError(`unknown arm "${arm}"; must be one of ${KNOWN_ARMS.join(', ')}`);
    }
  }
  return args;
}

async function loadCase(caseDir) {
  const caseJsonPath = path.join(caseDir, 'case.json');
  const groundTruthPath = path.join(caseDir, 'ground-truth.json');
  let caseJson, groundTruth;
  try {
    caseJson = JSON.parse(await readFile(caseJsonPath, 'utf8'));
  } catch (err) {
    throw new RunComparisonError(`failed to read/parse "${caseJsonPath}": ${err.message}`);
  }
  try {
    groundTruth = JSON.parse(await readFile(groundTruthPath, 'utf8'));
  } catch (err) {
    throw new RunComparisonError(`failed to read/parse "${groundTruthPath}": ${err.message}`);
  }
  if (typeof caseJson.target === 'string' && caseJson.target.length > 0 && !path.isAbsolute(caseJson.target)) {
    caseJson.target = path.resolve(REPO_ROOT, caseJson.target);
  }
  return { caseJson, groundTruth };
}

// Copies files only: no .git entry, and symlinks are skipped (never followed, so a link cannot lead back into the repository).
async function copyTree(src, dest) {
  for (const e of await readdir(src, { withFileTypes: true })) {
    if (e.name === '.git' || e.isSymbolicLink()) continue;
    const from = path.join(src, e.name);
    const to = path.join(dest, e.name);
    if (e.isDirectory()) {
      await mkdir(to);
      await copyTree(from, to);
    } else if (e.isFile()) await copyFile(from, to);
  }
}

// Runs fn(packet) with the target replaced by a fresh copy outside the repository; the copy is removed afterwards.
async function withTargetCopy(packet, workRootArg, fn) {
  const src = packet.case.target;
  if (typeof src !== 'string' || src.length === 0) return fn(packet);
  const root = workRootArg ?? tmpdir();
  const refuse = () => new RunComparisonError(`work root "${root}" is inside the repository; the reviewer could read the ground truth there`);
  if (isInside(REPO_ROOT, root)) throw refuse();
  await mkdir(root, { recursive: true });
  if (isInside(await realpath(REPO_ROOT), await realpath(root))) throw refuse();
  const copy = await mkdtemp(path.join(root, 'bench-target-'));
  try {
    await copyTree(src, copy);
    return await fn({ ...packet, case: { ...packet.case, target: copy } });
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
}

// Validates and normalizes whatever an adapter returned, so a malformed
// adapter result fails here with a clear message rather than propagating
// into scoreRun() and producing a confusing downstream error.
function validateArmResult(result, arm) {
  if (result === null || typeof result !== 'object') {
    throw new RunComparisonError(`adapter for arm "${arm}" returned a non-object result`);
  }
  if (!KNOWN_STATUSES.includes(result.status)) {
    throw new RunComparisonError(
      `adapter for arm "${arm}" returned unknown status "${result.status}"; must be one of ${KNOWN_STATUSES.join(', ')}`
    );
  }
  if (result.status === 'completed' && !Array.isArray(result.findings)) {
    throw new RunComparisonError(
      `adapter for arm "${arm}" returned status "completed" but findings is not an array (got ${typeof result.findings})`
    );
  }
  if (result.status !== 'completed' && result.findings !== null && result.findings !== undefined) {
    throw new RunComparisonError(
      `adapter for arm "${arm}" returned status "${result.status}" but findings is neither null nor undefined -- ` +
        `a non-completed arm must not report findings`
    );
  }
  return result;
}

async function runOneArmTrial({ runArm, arm, caseDir, packet, runDir, config, trialIndex, groundTruth, caseMeta }) {
  const armDir = path.join(runDir, arm);
  await mkdir(armDir, { recursive: true });

  let result;
  const startedMs = Date.now();
  try {
    result = await runArm({ arm, caseDir, packet, runDir: armDir, config, trialIndex });
    result = validateArmResult(result, arm);
  } catch (err) {
    result = {
      status: 'malformed',
      findings: null,
      error: err instanceof RunComparisonError ? err.message : `adapter threw: ${err.message}`,
      usage: { source: 'unavailable' },
      artifacts: [],
      deviations: [],
    };
  }
  const durationMs = Date.now() - startedMs;
  result = { ...result, ...caseMeta };

  await writeFile(path.join(armDir, 'result.json'), JSON.stringify(result, null, 2) + '\n', 'utf8');

  let score = null;
  if (result.status === 'completed') {
    try {
      score = scoreRun({ findings: result.findings, defects: groundTruth.defects ?? [] });
    } catch (err) {
      score = { error: `scoreRun failed: ${err.message}` };
    }
  }
  if (score !== null) {
    await writeFile(path.join(armDir, 'score.json'), JSON.stringify(score, null, 2) + '\n', 'utf8');
  }

  return {
    arm,
    ...caseMeta,
    trialIndex,
    status: result.status,
    score,
    duration_ms: durationMs,
    usage: result.usage ?? { source: 'unavailable' },
    deviations: result.deviations ?? [],
    plugin: result.plugin ?? null,
  };
}

const mean = (xs) => (xs.length > 0 ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const stddev = (xs) => { const m = mean(xs); return xs.length > 1 ? Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1)) : null; };
// Nearest-rank percentile of a non-empty list, null for an empty one.
const percentile = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length > 0 ? s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)] : null; };
const spread = (xs) => ({ mean: mean(xs), stddev: stddev(xs), n: xs.length });
// Per arm across trials: completed runs, rate-limited runs, the score spread over completed runs, p50/p95 wall time over
// every run, and new tokens (bench/tokens.mjs); partial_runs counts runs with some token part unmetered, left out of the mean.
export function aggregateArms(trials) {
  const byArm = new Map();
  for (const t of trials) for (const a of t.arms) byArm.set(a.arm, [...(byArm.get(a.arm) ?? []), a]);
  return Object.fromEntries([...byArm].map(([arm, runs]) => {
    const scored = runs.filter((r) => r.status === 'completed' && r.score && !r.score.error);
    const pick = (k) => scored.map((r) => r.score[k]).filter(Number.isFinite);
    const durations = runs.map((r) => r.duration_ms).filter(Number.isFinite);
    const tokens = runs.map((r) => newTokens(r.usage)).filter(Number.isFinite);
    return [arm, {
      runs: runs.length, completed: scored.length, rate_limited: runs.filter((r) => r.status === 'rate_limited').length,
      recall: spread(pick('recall')), precision: spread(pick('precision')), f1: spread(pick('f1')),
      duration_ms: { p50: percentile(durations, 50), p95: percentile(durations, 95) },
      new_tokens: { ...spread(tokens), metered_runs: tokens.length, partial_runs: runs.filter((r) => r.usage?.source === 'partial').length },
    }];
  }));
}

// Paid runs only score against a key a person has confirmed.
function refuseUnconfirmed(adapter, id, groundTruth) {
  if (adapter === 'live' && unconfirmed(groundTruth)) throw new RunComparisonError(`unconfirmed ground truth in case "${id}"; a person must confirm it before --adapter live`);
}

async function run(args, { runArm }) {
  const { caseJson, groundTruth } = await loadCase(args.case);
  refuseUnconfirmed(args.adapter, caseJson.id ?? path.basename(args.case), groundTruth);
  await mkdir(args.out, { recursive: true });

  const summary = { case: caseJson.id ?? path.basename(args.case), adapter: args.adapter, trials: [] };

  // One packet per case, the same content for every arm in every trial -- the fairness
  // invariance rule; only case.target differs (a fresh copy per arm run, see withTargetCopy).
  // "arm" is already passed to runArm as its own parameter and must not
  // also be folded into the packet an adapter forwards to a provider.
  const packet = { case: caseJson };
  const caseMeta = { case_id: summary.case, kind: caseJson.kind ?? null, split: caseJson.split ?? null, truth_digest: truthDigest(groundTruth.defects ?? []) };

  // Trial-major order: all arms on trial 1, then all arms on trial 2, ...
  // so provider-side drift (a model update, a rate-limit slowdown) affects
  // every arm evenly rather than concentrating in whichever arm runs last.
  for (let trialIndex = 0; trialIndex < args.trials; trialIndex++) {
    const trialDir = path.join(args.out, `trial-${trialIndex + 1}`);
    const trialResults = [];
    for (const arm of args.arms) {
      const outcome = await withTargetCopy(packet, args.workRoot, (armPacket) => runOneArmTrial({
        runArm, arm, caseDir: args.case, packet: armPacket, runDir: trialDir,
        config: { pluginDir: args.pluginDir ?? null }, trialIndex, groundTruth, caseMeta,
      }));
      trialResults.push(outcome);
    }
    summary.trials.push({ trial: trialIndex + 1, arms: trialResults });
  }
  summary.aggregate = aggregateArms(summary.trials);

  await writeFile(path.join(args.out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  return summary;
}

// Case directories under a --cases root: every subdirectory holding a case.json.
async function listCaseDirs(root) {
  const entries = await readdir(root, { withFileTypes: true }).catch((err) => {
    throw new RunComparisonError(`cannot read --cases directory "${root}": ${err.message}`);
  });
  const dirs = [];
  for (const e of entries) {
    const dir = path.join(root, e.name);
    if (e.isDirectory() && (await readFile(path.join(dir, 'case.json')).then(() => true, () => false))) dirs.push(dir);
  }
  return dirs;
}

// Several cases: each runs exactly as a single case, into <out>/<case-id>/. Sorted by id so the order is fixed.
async function runCases(args, deps) {
  const dirs = args.casesDir ? await listCaseDirs(args.casesDir) : args.caseList;
  const loaded = [];
  for (const dir of dirs) {
    const { caseJson, groundTruth } = await loadCase(dir);
    const id = caseJson.id ?? path.basename(dir);
    refuseUnconfirmed(args.adapter, id, groundTruth);
    if (!/^[A-Za-z0-9._-]+$/.test(id) || id === '.' || id === '..') throw new RunComparisonError(`case id "${id}" is not a safe directory name`);
    if (path.basename(dir) !== id) throw new RunComparisonError(`case folder "${path.basename(dir)}" does not match its case.json id "${id}" (ground truth is looked up by bench/cases/<id>/)`);
    loaded.push({ id, dir });
  }
  if (loaded.length === 0) throw new RunComparisonError(`no case directories with a case.json under "${args.casesDir}"`);
  loaded.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const seenIds = new Map();
  for (const c of loaded) {
    const key = c.id.toLowerCase();
    if (seenIds.has(key)) throw new RunComparisonError(`duplicate case id "${c.id}" (ids are compared case-insensitively; output folders collide on Windows)${seenIds.get(key) === c.id ? '' : `: also "${seenIds.get(key)}"`}`);
    seenIds.set(key, c.id);
  }
  await mkdir(args.out, { recursive: true });
  const summary = { adapter: args.adapter, cases: [] };
  for (const { id, dir } of loaded) summary.cases.push(await run({ ...args, case: dir, out: path.join(args.out, id) }, deps));
  await writeFile(path.join(args.out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  return summary;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0) printUsageAndExit(0);
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof RunComparisonError) {
      process.stderr.write(`run-comparison.mjs: ${err.message}\n\n`);
      printUsageAndExit(2);
    }
    throw err;
  }

  let runArm;
  if (args.adapter === 'live') {
    if (process.env.SKILLARRAY_LIVE_SMOKE !== '1') {
      process.stderr.write(
        'run-comparison.mjs: --adapter live makes real, costed provider calls and requires ' +
          'SKILLARRAY_LIVE_SMOKE=1 to be set explicitly (same gate as bench/live-smoke.mjs) -- refusing to run.\n'
      );
      process.exit(1);
    }
    const { runArm: liveRunArm } = await import('./adapters/live.mjs');
    runArm = liveRunArm;
  } else {
    process.stderr.write(
      'run-comparison.mjs: --adapter fake requires a fake script to be wired in by the caller ' +
        '(this CLI entry point does not accept an inline script; use run() programmatically from a test).\n'
    );
    process.exit(2);
  }

  try {
    const multi = args.casesDir || args.caseList.length > 1;
    const summary = await (multi ? runCases : run)(args, { runArm });
    process.stdout.write(`run-comparison.mjs: done. summary written to ${path.join(args.out, 'summary.json')}\n`);
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  } catch (err) {
    process.stderr.write(`run-comparison.mjs: ${err.message}\n`);
    process.exit(1);
  }
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`run-comparison.mjs: unexpected failure: ${err.stack || err}\n`);
    process.exit(1);
  });
}

export { parseArgs, loadCase, validateArmResult, run, runCases, RunComparisonError, KNOWN_ARMS, DEFAULT_ARMS, KNOWN_STATUSES };
