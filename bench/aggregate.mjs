#!/usr/bin/env node
// Aggregates a finished comparison run (bench/run-comparison.mjs output) into per-arm metrics and the fixed decision
// rule: paired defect-weighted recall difference, skillarray minus a baseline, with a seeded 95% bootstrap interval.
// Rule and thresholds: docs/design/benchmark-harness.md. No model calls; reads result.json, ground-truth.json, mapping.json.

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { scoreRun, SEVERITY_WEIGHT } from './score.mjs';

const REPO_CASES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'cases');
const BASELINES = ['union', 'claude-alone', 'codex-alone'];
const SPLITS = ['eval', 'dev', 'all'];
const STATUSES = ['completed', 'failed', 'timed_out', 'malformed'];
const RESAMPLES = 10000;
const BETTER_MIN = 0.15;
const EQUIVALENCE = 0.10;
const EPS = 1e-9;
const MIN_CASES = 5;
const USAGE = 'Usage: node bench/aggregate.mjs --run <out dir> [--split eval|dev|all] [--baseline union|claude-alone|codex-alone]\n' +
  '  [--seed N] [--min-cases N] [--cases <dir>] [--json]\n' +
  '--min-cases N: fewer paired cases than this gives verdict "inconclusive" whatever the interval (default: 5).\n' +
  '--cases <dir>: where each case\'s ground-truth.json lives (default: bench/cases).\n';

export class AggregateError extends Error {}

export function parseArgs(argv) {
  const args = { run: null, split: 'eval', baseline: 'union', seed: 1, minCases: MIN_CASES, casesDir: REPO_CASES, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new AggregateError(`${tok} requires a value`);
      return v;
    };
    if (tok === '--run') args.run = value();
    else if (tok === '--split') args.split = value();
    else if (tok === '--baseline') args.baseline = value();
    else if (tok === '--cases') args.casesDir = value();
    else if (tok === '--seed') {
      const v = value();
      if (!/^[0-9]+$/.test(v)) throw new AggregateError('--seed must be a non-negative integer');
      args.seed = Number(v);
    } else if (tok === '--min-cases') {
      const v = value();
      if (!/^[0-9]+$/.test(v)) throw new AggregateError('--min-cases must be a non-negative integer');
      args.minCases = Number(v);
    } else if (tok === '--json') args.json = true;
    else if (tok === '-h' || tok === '--help') args.help = true;
    else throw new AggregateError(`unrecognized argument: ${tok}`);
  }
  if (args.help) return args;
  if (!args.run) throw new AggregateError('--run <out dir> is required');
  if (!SPLITS.includes(args.split)) throw new AggregateError(`--split must be one of ${SPLITS.join(', ')}`);
  if (!BASELINES.includes(args.baseline)) throw new AggregateError(`--baseline must be one of ${BASELINES.join(', ')}`);
  return args;
}

// Deterministic PRNG in [0, 1).
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const mean = (xs) => (xs.length > 0 ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

// Defect-weighted difference over cases: sum of found-count differences / sum of defects.
const weightedDiff = (cases) => {
  const total = cases.reduce((a, c) => a + c.defects, 0);
  return total > 0 ? cases.reduce((a, c) => a + c.found_diff, 0) / total : null;
};

// 95% percentile bootstrap of the defect-weighted difference; cases ({ found_diff, defects }) resampled with replacement.
export function bootstrapInterval(cases, { seed = 1, resamples = RESAMPLES } = {}) {
  if (cases.length === 0) return { lower: null, upper: null };
  const rand = mulberry32(seed);
  const means = [];
  for (let r = 0; r < resamples; r += 1) {
    let num = 0, den = 0;
    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[Math.floor(rand() * cases.length)];
      num += c.found_diff; den += c.defects;
    }
    means.push(den > 0 ? num / den : 0);
  }
  means.sort((a, b) => a - b);
  return { lower: means[Math.floor(0.025 * resamples)], upper: means[Math.ceil(0.975 * resamples) - 1] };
}

// Contract order: better, then worse, then no difference (equivalence), else inconclusive. An interval wholly below 0
// is therefore "worse" even when it sits inside -10..+10.
export function verdictFor(meanDiff, { lower, upper }) {
  if (meanDiff === null || lower === null) return 'inconclusive';
  if (lower > EPS && meanDiff >= BETTER_MIN - EPS) return 'better';
  if (upper < -EPS) return 'worse';
  if (lower >= -EQUIVALENCE - EPS && upper <= EQUIVALENCE + EPS) return 'no difference';
  return 'inconclusive';
}

async function readJson(file) {
  try {
    return JSON.parse((await readFile(file, 'utf8')).replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), ''));
  } catch (err) {
    throw new AggregateError(`failed to read/parse "${file}": ${err.message}`);
  }
}

const readOptionalJson = (file) => readFile(file, 'utf8').then(() => readJson(file), () => null);

// Every <...>/trial-<n>/<arm>/result.json under the run folder (single-case or multi-case layout).
async function findResultFiles(dir, depth = 0) {
  if (depth > 3) return [];
  const found = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) found.push(...(await findResultFiles(full, depth + 1)));
    else if (e.name === 'result.json' && /^trial-\d+$/.test(path.basename(path.dirname(dir)))) found.push(full);
  }
  return found;
}

const costOf = (usage) => {
  for (const v of [usage?.cost_usd, usage?.estimated_cost_usd]) if (Number.isFinite(v) && v >= 0) return v;
  return null;
};

// One record per (case, trial, arm), scored against the case's ground truth.
export async function loadRuns(runDir, casesDir = REPO_CASES) {
  const files = (await findResultFiles(path.resolve(runDir))).sort();
  if (files.length === 0) throw new AggregateError(`no trial-<n>/<arm>/result.json found under "${runDir}"`);
  const truths = new Map();
  const runs = [];
  for (const file of files) {
    const armDir = path.dirname(file);
    const trialDir = path.dirname(armDir);
    const result = await readJson(file);
    const caseId = result.case_id ?? path.basename(path.dirname(trialDir));
    if (!truths.has(caseId)) truths.set(caseId, (await readJson(path.join(casesDir, caseId, 'ground-truth.json'))).defects ?? []);
    const defects = truths.get(caseId);
    const kind = result.kind ?? (defects.length === 0 ? 'clean' : 'defect');
    const run = {
      case_id: caseId, kind, split: result.split ?? null, trial: Number(path.basename(trialDir).slice(6)),
      arm: path.basename(armDir), status: STATUSES.includes(result.status) ? result.status : 'malformed',
      defects, score: null, score_error: null, cost_usd: costOf(result.usage),
    };
    if (run.status === 'completed') {
      try {
        run.score = scoreRun({ findings: result.findings, defects, mapping: (await readOptionalJson(path.join(armDir, 'mapping.json'))) ?? {}, costUsd: run.cost_usd });
      } catch (err) {
        run.score_error = err.message;
      }
    }
    runs.push(run);
  }
  return runs;
}

const weightOf = (d) => SEVERITY_WEIGHT[d.severity] ?? 0;

function armMetrics(runs) {
  const m = { runs: runs.length, completed: 0, failed: 0, timed_out: 0, malformed: 0, score_errors: 0 };
  let found = 0, total = 0, foundW = 0, totalW = 0, missedDefectRuns = 0;
  let cleanRuns = 0, falseAlarms = 0, cost = 0, costRuns = 0, foundWithCost = 0;
  for (const r of runs) {
    if (r.score_error) m.score_errors += 1;
    else m[r.status] += 1;
    if (r.cost_usd !== null) { cost += r.cost_usd; costRuns += 1; }
    if (!r.score) continue;
    if (r.kind === 'clean') {
      cleanRuns += 1;
      falseAlarms += r.score.counts.false_positives;
      continue;
    }
    for (const d of r.defects) {
      total += 1; totalW += weightOf(d);
      if (r.score.defect_to_finding[d.id] !== null) { found += 1; foundW += weightOf(d); if (r.cost_usd !== null) foundWithCost += 1; }
    }
  }
  for (const r of runs) if (r.kind !== 'clean' && !r.score) missedDefectRuns += r.defects.length;
  return {
    ...m,
    defects: total, found, recall: total > 0 ? found / total : null,
    recall_failures_as_misses: total + missedDefectRuns > 0 ? found / (total + missedDefectRuns) : null,
    severity_weighted_recall: totalW > 0 ? foundW / totalW : null,
    clean_runs: cleanRuns, false_alarms: falseAlarms, false_alarms_per_clean_case: cleanRuns > 0 ? falseAlarms / cleanRuns : null,
    cost_usd: costRuns > 0 ? cost : null, cost_metered_runs: costRuns,
    cost_per_found_defect: costRuns > 0 && foundWithCost > 0 ? cost / foundWithCost : null,
  };
}

// Per defect case: mean over trials where both arms completed of (skillarray found - baseline found); the statistic is
// the defect-weighted difference, sum of those over sum of the cases' defects.
export function pairedDifference(runs, baseline, { seed = 1, resamples = RESAMPLES, minCases = MIN_CASES } = {}) {
  const at = (caseId, trial, arm) => runs.find((r) => r.case_id === caseId && r.trial === trial && r.arm === arm);
  const caseIds = [...new Set(runs.filter((r) => r.kind !== 'clean').map((r) => r.case_id))].sort();
  const perCase = [];
  const excluded = [];
  for (const caseId of caseIds) {
    const trials = [...new Set(runs.filter((r) => r.case_id === caseId && (r.arm === 'skillarray' || r.arm === baseline)).map((r) => r.trial))].sort((a, b) => a - b);
    const diffs = [];
    let caseDefects = 0;
    for (const trial of trials) {
      const s = at(caseId, trial, 'skillarray');
      const b = at(caseId, trial, baseline);
      const ok = (r) => r?.score && r.defects.length > 0;
      if (ok(s) && ok(b)) {
        diffs.push(s.score.counts.true_positives - b.score.counts.true_positives);
        caseDefects = s.defects.length;
      } else {
        const why = (r) => (r ? (r.score_error ? 'score_error' : r.status) : 'missing');
        excluded.push({ case_id: caseId, trial, skillarray: why(s), [baseline]: why(b) });
      }
    }
    if (diffs.length > 0) perCase.push({ case_id: caseId, diff: mean(diffs) / caseDefects, found_diff: mean(diffs), defects: caseDefects, trials: diffs.length });
  }
  const meanDiff = weightedDiff(perCase);
  const interval = bootstrapInterval(perCase, { seed, resamples });
  const tooFew = perCase.length < minCases;
  return {
    baseline, cases: perCase, excluded, n_cases: perCase.length, min_cases: minCases, seed, resamples,
    mean_diff: meanDiff, ci95_lower: interval.lower, ci95_upper: interval.upper,
    verdict: tooFew ? 'inconclusive' : verdictFor(meanDiff, interval),
  };
}

export async function aggregate({ run, split = 'eval', baseline = 'union', seed = 1, minCases = MIN_CASES, casesDir = REPO_CASES }) {
  const all = await loadRuns(run, casesDir);
  const runs = split === 'all' ? all : all.filter((r) => r.split === split);
  if (runs.length === 0) throw new AggregateError(`no runs in split "${split}" under "${run}"`);
  const armNames = [...new Set(runs.map((r) => r.arm))].sort();
  for (const needed of ['skillarray', baseline]) if (!armNames.includes(needed)) throw new AggregateError(`arm "${needed}" has no runs in split "${split}"`);
  return {
    run, split, baseline,
    arms: Object.fromEntries(armNames.map((a) => [a, armMetrics(runs.filter((r) => r.arm === a))])),
    paired: pairedDifference(runs, baseline, { seed, minCases }),
  };
}

const pct = (x) => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const pts = (x) => (x === null ? 'n/a' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}`);
const usd = (x) => (x === null ? 'n/a' : `$${x.toFixed(2)}`);

export function renderText(r) {
  const head = ['arm', 'recall', 'sev-wtd', 'false alarms/clean', 'cost', 'cost/found', 'ok', 'failed', 'timed_out', 'malformed'];
  const rows = Object.entries(r.arms).map(([arm, a]) => [arm, pct(a.recall), pct(a.severity_weighted_recall),
    a.false_alarms_per_clean_case === null ? 'n/a' : a.false_alarms_per_clean_case.toFixed(2), usd(a.cost_usd), usd(a.cost_per_found_defect),
    a.completed, a.failed, a.timed_out, a.malformed].map(String));
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((x) => x[i].length)));
  const p = r.paired;
  const lines = [`split: ${r.split}   baseline: ${r.baseline}`, '',
    ...[head, ...rows].map((x) => x.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd()), '',
    `paired recall difference (skillarray - ${p.baseline}) over ${p.n_cases} cases: mean ${pts(p.mean_diff)} points, 95% interval [${pts(p.ci95_lower)}, ${pts(p.ci95_upper)}] (seed ${p.seed}, ${p.resamples} resamples)`,
    `verdict: ${p.verdict}${p.n_cases < p.min_cases ? ` (too few paired cases (n < ${p.min_cases}))` : ''}`];
  for (const e of p.excluded) lines.push(`excluded: ${e.case_id} trial ${e.trial}: skillarray ${e.skillarray}, ${p.baseline} ${e[p.baseline]}`);
  return `${lines.join('\n')}\n`;
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) { process.stdout.write(USAGE); return; }
  const result = await aggregate({ run: args.run, split: args.split, baseline: args.baseline, seed: args.seed, minCases: args.minCases, casesDir: args.casesDir });
  process.stdout.write(args.json ? `${JSON.stringify(result, null, 2)}\n` : renderText(result));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`aggregate.mjs: ${err.message}\n`);
    process.exitCode = err instanceof AggregateError ? 1 : 2;
  });
}
