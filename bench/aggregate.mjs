#!/usr/bin/env node
// Aggregates a finished comparison run (bench/run-comparison.mjs output) into per-arm metrics and the decision rule:
// paired defect-weighted recall difference, skillarray minus a baseline, a seeded bootstrap interval over cases and a
// minimum meaningful difference; the verdict is better, worse or not shown. Rule and thresholds:
// docs/design/benchmark-harness.md. No model calls; reads result.json, ground-truth.json, mapping.json.

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { scoreRun, truthDigest, unconfirmed, SEVERITY_WEIGHT } from './score.mjs';
import { looksRateLimited } from './tokens.mjs';

const REPO_CASES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'cases');
const BASELINES = ['union', 'union-verify', 'claude-alone', 'codex-alone'];
const SPLITS = ['eval', 'dev', 'all'];
const STATUSES = ['completed', 'failed', 'timed_out', 'malformed', 'rate_limited'];
const RESAMPLES = 10000;
const CONFIDENCE = 0.90;
const MIN_DIFF = 0.05;
const EPS = 1e-9;
const MIN_CASES = 5;
const HEADROOM_RECALL = 0.95;
const USAGE = 'Usage: node bench/aggregate.mjs --run <out dir> [--split eval|dev|all] [--baseline union|union-verify|claude-alone|codex-alone]\n' +
  '  [--baseline-run <dir>] [--seed N] [--min-cases N] [--min-diff POINTS] [--confidence PERCENT] [--cases <dir>] [--json]\n' +
  '--min-cases N: fewer paired cases than this gives verdict "not shown" whatever the interval (default: 5).\n' +
  '--min-diff POINTS: smallest recall difference worth acting on; "better" and "worse" need the mean to reach it (default: 5).\n' +
  '--confidence PERCENT: two-sided bootstrap interval (default: 90, the same as a one-sided 95% test of "better").\n' +
  '--baseline-run <dir>: read the baseline arm from another run folder (for a round that ran only skillarray).\n' +
  '--cases <dir>: where each case\'s ground-truth.json lives (default: bench/cases).\n';

export class AggregateError extends Error {}

export function parseArgs(argv) {
  const args = { run: null, split: 'eval', baseline: 'union', baselineRun: null, seed: 1, minCases: MIN_CASES, minDiff: MIN_DIFF, confidence: CONFIDENCE, casesDir: REPO_CASES, json: false, help: false };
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
    else if (tok === '--baseline-run') args.baselineRun = value();
    else if (tok === '--min-diff') {
      const v = Number(value());
      if (!Number.isFinite(v) || v < 0 || v > 100) throw new AggregateError('--min-diff must be a number of points from 0 to 100');
      args.minDiff = v / 100;
    } else if (tok === '--confidence') {
      const v = Number(value());
      if (!Number.isFinite(v) || v < 50 || v >= 100) throw new AggregateError('--confidence must be a percent from 50 up to (not including) 100');
      args.confidence = v / 100;
    } else if (tok === '--seed') {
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

// Percentile bootstrap (two-sided, default 90%) of the defect-weighted difference; cases ({ found_diff, defects }) resampled with replacement.
export function bootstrapInterval(cases, { seed = 1, resamples = RESAMPLES, confidence = CONFIDENCE } = {}) {
  if (cases.length === 0) return { lower: null, upper: null };
  const tail = (1 - confidence) / 2;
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
  return { lower: means[Math.floor(tail * resamples)], upper: means[Math.ceil((1 - tail) * resamples) - 1] };
}

// better: whole interval above 0 and the mean at least minDiff. worse: whole interval below 0 and the mean at most
// -minDiff. Anything else is "not shown": the data neither show a difference worth acting on nor rule one out.
export function verdictFor(meanDiff, { lower, upper }, { minDiff = MIN_DIFF } = {}) {
  if (meanDiff === null || lower === null) return 'not shown';
  if (lower > EPS && meanDiff >= minDiff - EPS) return 'better';
  if (upper < -EPS && meanDiff <= -minDiff + EPS) return 'worse';
  return 'not shown';
}

// Why a "not shown" verdict is not shown, in words.
function notShownReason(meanDiff, { lower, upper }, minDiff) {
  if (meanDiff === null || lower === null) return 'no paired cases';
  if (lower <= EPS && upper >= -EPS) return 'the interval includes 0';
  return `the mean is inside +-${(minDiff * 100).toFixed(1)} points`;
}

// Exact two-sided sign test on wins and losses (ties dropped), p = 0.5; null when there is nothing to compare.
export function signTest(wins, losses) {
  const n = wins + losses;
  if (n === 0) return null;
  const k = Math.min(wins, losses);
  let tail = 0;
  let term = 0.5 ** n;
  for (let i = 0; i <= k; i += 1) {
    tail += term;
    term = (term * (n - i)) / (i + 1);
  }
  return Math.min(1, 2 * tail);
}

const parseJson = (text) => JSON.parse(text.replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), ''));

async function readJson(file) {
  try {
    return parseJson(await readFile(file, 'utf8'));
  } catch (err) {
    throw new AggregateError(`failed to read/parse "${file}": ${err.message}`);
  }
}

// null only when the file does not exist; any other read or parse error is thrown.
async function readOptionalJson(file) {
  try {
    return parseJson(await readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new AggregateError(`failed to read/parse "${file}": ${err.message}`);
  }
}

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

// A run written before "rate_limited" existed has status "failed"; its saved CLI output or error text still shows a usage limit.
async function statusOf(result, armDir) {
  if (!STATUSES.includes(result.status)) return 'malformed';
  if (result.status !== 'failed') return result.status;
  const saved = [path.join(armDir, 'dispatch', 'stdout.json'), path.join(armDir, 'orchestrator-stdout.json')];
  for (const file of saved) {
    const stdout = await readFile(file, 'utf8').catch(() => '');
    if (stdout && looksRateLimited({ stdout })) return 'rate_limited';
  }
  return looksRateLimited({ error: result.error ?? '' }) ? 'rate_limited' : 'failed';
}

const cellOf = (r) => JSON.stringify([r.case_id, r.trial, r.arm]);
const cellName = (r) => `case "${r.case_id}" trial ${r.trial} arm "${r.arm}"`;

// One record per (case, trial, arm), scored against the case's ground truth.
export async function loadRuns(runDir, casesDir = REPO_CASES) {
  const files = (await findResultFiles(path.resolve(runDir))).sort();
  if (files.length === 0) throw new AggregateError(`no trial-<n>/<arm>/result.json found under "${runDir}"`);
  const truths = new Map();
  const runs = [];
  const cells = new Map();
  for (const file of files) {
    const armDir = path.dirname(file);
    const trialDir = path.dirname(armDir);
    const result = await readJson(file);
    const caseId = result.case_id ?? path.basename(path.dirname(trialDir));
    if (!truths.has(caseId)) truths.set(caseId, await readJson(path.join(casesDir, caseId, 'ground-truth.json')));
    const truth = truths.get(caseId);
    const defects = truth.defects ?? [];
    const kind = result.kind ?? (defects.length === 0 ? 'clean' : 'defect');
    const run = {
      case_id: caseId, kind, split: result.split ?? null, trial: Number(path.basename(trialDir).slice(6)),
      arm: path.basename(armDir), status: await statusOf(result, armDir),
      unconfirmed: unconfirmed(truth), truth_pin: result.truth_digest ? (result.truth_digest === truthDigest(defects) ? 'same' : 'changed') : 'unpinned', defects, findings: Array.isArray(result.findings) ? result.findings : [], score: null, score_error: null, cost_usd: costOf(result.usage),
    };
    const cell = cellOf(run);
    if (cells.has(cell)) throw new AggregateError(`two runs of ${cellName(run)}: "${cells.get(cell)}" and "${file}"`);
    cells.set(cell, file);
    if (run.status === 'completed') {
      try {
        run.score = scoreRun({ findings: result.findings, defects, mapping: (await readOptionalJson(path.join(armDir, 'mapping.json'))) ?? {}, costUsd: run.cost_usd });
      } catch (err) {
        run.score_error = err.message;
      }
    }
    runs.push(run);
  }
  // A derived arm that failed only because an input arm hit the limit is rate-limited too.
  const inputs = { union: ['claude-alone', 'codex-alone'], 'union-verify': ['union'] };
  for (const r of runs) {
    if (r.status !== 'failed' || !inputs[r.arm]) continue;
    const limited = runs.some((o) => o.case_id === r.case_id && o.trial === r.trial && inputs[r.arm].includes(o.arm) && o.status === 'rate_limited');
    if (limited) r.status = 'rate_limited';
  }
  return runs;
}

const weightOf = (d) => SEVERITY_WEIGHT[d.severity] ?? 0;

function armMetrics(runs) {
  const m = { runs: runs.length, completed: 0, failed: 0, timed_out: 0, malformed: 0, rate_limited: 0, score_errors: 0 };
  let found = 0, total = 0, foundW = 0, totalW = 0, missedDefectRuns = 0;
  let cleanRuns = 0, falseAlarms = 0, realUnplanted = 0, locationOnly = 0,cost = 0, costRuns = 0, foundWithCost = 0;
  for (const r of runs) {
    if (r.score_error) m.score_errors += 1;
    else m[r.status] += 1;
    if (r.cost_usd !== null) { cost += r.cost_usd; costRuns += 1; }
    if (!r.score) continue;
    realUnplanted += r.score.counts.real_unplanted ?? 0;
    locationOnly += r.score.location_only_defects.length;
    // False alarms exclude real unplanted bugs and refuted findings (scoreRun does not count either).
    if (r.kind === 'clean') {
      // An unconfirmed key does not show that the case is clean.
      if (r.unconfirmed) continue;
      cleanRuns += 1;
      falseAlarms += r.score.counts.false_positives;
      continue;
    }
    for (const d of r.defects) {
      total += 1; totalW += weightOf(d);
      if (r.score.defect_to_finding[d.id] !== null) { found += 1; foundW += weightOf(d); if (r.cost_usd !== null) foundWithCost += 1; }
    }
  }
  for (const r of runs) if (r.kind !== 'clean' && !r.score && r.status !== 'rate_limited') missedDefectRuns += r.defects.length;
  return {
    ...m,
    defects: total, found, recall: total > 0 ? found / total : null,
    recall_failures_as_misses: total + missedDefectRuns > 0 ? found / (total + missedDefectRuns) : null,
    severity_weighted_recall: totalW > 0 ? foundW / totalW : null,
    location_only_found: locationOnly,
    clean_runs: cleanRuns, false_alarms: falseAlarms, false_alarms_per_clean_case: cleanRuns > 0 ? falseAlarms / cleanRuns : null, real_unplanted: realUnplanted,
    cost_usd: costRuns > 0 ? cost : null, cost_metered_runs: costRuns,
    cost_per_found_defect: costRuns > 0 && foundWithCost > 0 ? cost / foundWithCost : null,
  };
}

// Per defect case: mean over trials where both arms completed of (skillarray found - baseline found); the statistic is
// the defect-weighted difference, sum of those over sum of the cases' defects.
export function pairedDifference(runs, baseline, { seed = 1, resamples = RESAMPLES, minCases = MIN_CASES, minDiff = MIN_DIFF, confidence = CONFIDENCE } = {}) {
  const cells = new Map();
  for (const r of runs) {
    if (r.arm !== 'skillarray' && r.arm !== baseline) continue;
    if (cells.has(cellOf(r))) throw new AggregateError(`two runs of ${cellName(r)}`);
    cells.set(cellOf(r), r);
  }
  const at = (caseId, trial, arm) => cells.get(cellOf({ case_id: caseId, trial, arm }));
  const caseIds = [...new Set(runs.filter((r) => r.kind !== 'clean').map((r) => r.case_id))].sort();
  const perCase = [];
  const excluded = [];
  let ceilingTrials = 0;
  let comparedTrials = 0, baselineFound = 0, comparedDefects = 0;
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
        comparedTrials += 1; comparedDefects += caseDefects; baselineFound += b.score.counts.true_positives;
        if (s.score.counts.true_positives === caseDefects && b.score.counts.true_positives === caseDefects) ceilingTrials += 1;
      } else {
        const why = (r) => (r ? (r.score_error ? 'score_error' : r.status) : 'missing');
        excluded.push({ case_id: caseId, trial, skillarray: why(s), [baseline]: why(b) });
      }
    }
    if (diffs.length > 0) perCase.push({ case_id: caseId, diff: mean(diffs) / caseDefects, found_diff: mean(diffs), defects: caseDefects, trials: diffs.length });
  }
  const meanDiff = weightedDiff(perCase);
  const interval = bootstrapInterval(perCase, { seed, resamples, confidence });
  const tooFew = perCase.length < minCases;
  const verdict = tooFew ? 'not shown' : verdictFor(meanDiff, interval, { minDiff });
  const wins = perCase.filter((c) => c.found_diff > EPS).length;
  const losses = perCase.filter((c) => c.found_diff < -EPS).length;
  const halfWidth = interval.lower === null ? null : (interval.upper - interval.lower) / 2;
  const baselineRecall = comparedDefects > 0 ? baselineFound / comparedDefects : null;
  return {
    baseline, cases: perCase, excluded, n_cases: perCase.length, min_cases: minCases, seed, resamples,
    confidence, min_diff: minDiff,
    mean_diff: meanDiff, ci_lower: interval.lower, ci_upper: interval.upper, ci_half_width: halfWidth,
    sign_test: { wins, losses, ties: perCase.length - wins - losses, p_two_sided: signTest(wins, losses) },
    ceiling_trials: ceilingTrials, compared_trials: comparedTrials,
    baseline_recall: baselineRecall,
    headroom_warning: baselineRecall !== null && baselineRecall >= HEADROOM_RECALL - EPS,
    ceiling_warning: comparedTrials > 0 && ceilingTrials === comparedTrials,
    rate_limited_excluded: excluded.filter((e) => e.skillarray === 'rate_limited' || e[baseline] === 'rate_limited').length,
    cases_for_min_diff: halfWidth !== null && halfWidth > 0 && minDiff > 0 ? Math.ceil(perCase.length * (halfWidth / minDiff) ** 2) : null,
    verdict,
    reason: verdict === 'not shown' ? (tooFew ? `too few paired cases (n < ${minCases})` : notShownReason(meanDiff, interval, minDiff)) : null,
    missing_arms: [],
  };
}

// The paired block for a run where skillarray or the baseline has no runs at all: nothing to pair, nothing thrown.
function missingArmsPaired(baseline, missing, split, { seed, minCases, minDiff, confidence }) {
  return {
    baseline, cases: [], excluded: [], n_cases: 0, min_cases: minCases, seed, resamples: RESAMPLES, confidence, min_diff: minDiff,
    mean_diff: null, ci_lower: null, ci_upper: null, ci_half_width: null,
    sign_test: { wins: 0, losses: 0, ties: 0, p_two_sided: null }, ceiling_trials: 0, compared_trials: 0, baseline_recall: null, headroom_warning: false, ceiling_warning: false, rate_limited_excluded: 0, cases_for_min_diff: null,
    verdict: 'not shown', reason: `${missing.map((a) => `arm "${a}"`).join(' and ')} has no runs in split "${split}"`, missing_arms: missing,
  };
}

export async function aggregate({ run, split = 'eval', baseline = 'union', baselineRun = null, seed = 1, minCases = MIN_CASES, minDiff = MIN_DIFF, confidence = CONFIDENCE, casesDir = REPO_CASES }) {
  const inSplit = (list) => (split === 'all' ? list : list.filter((r) => r.split === split));
  const own = inSplit(await loadRuns(run, casesDir));
  if (own.length === 0) throw new AggregateError(`no runs in split "${split}" under "${run}"`);
  let runs = own;
  if (baselineRun) {
    if (own.some((r) => r.arm === baseline)) throw new AggregateError(`--baseline-run was given but "${run}" already has runs of arm "${baseline}"`);
    runs = [...own, ...inSplit(await loadRuns(baselineRun, casesDir)).filter((r) => r.arm === baseline)];
  }
  const armNames = [...new Set(runs.map((r) => r.arm))].sort();
  const missing = ['skillarray', baseline].filter((needed) => !armNames.includes(needed));
  const opts = { seed, minCases, minDiff, confidence };
  const paired = missing.length > 0 ? missingArmsPaired(baseline, missing, split, opts) : pairedDifference(runs, baseline, opts);
  const unconfirmedCases = [...new Set(runs.filter((r) => r.unconfirmed).map((r) => r.case_id))].sort();
  if (unconfirmedCases.length > 0) Object.assign(paired, { verdict: 'not shown', reason: 'unconfirmed ground truth' });
  return {
    run, split, baseline, baseline_run: baselineRun,
    score_version: [...new Set(runs.filter((r) => r.score).map((r) => r.score.score_version ?? 1))].sort(),
    arms: Object.fromEntries(armNames.map((a) => [a, armMetrics(runs.filter((r) => r.arm === a))])),
    unconfirmed_cases: unconfirmedCases,
    rescored: runs.filter((r) => r.truth_pin === 'changed' && r.score).map((r) => ({ case_id: r.case_id, trial: r.trial, arm: r.arm })),
    truth_unpinned: [...new Set(runs.filter((r) => r.truth_pin === 'unpinned').map((r) => r.case_id))].sort(),
    paired,
  };
}

const pct = (x) => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const pts = (x) => (x === null ? 'n/a' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}`);
const usd = (x) => (x === null ? 'n/a' : `$${x.toFixed(2)}`);

export function renderText(r) {
  const head = ['arm', 'recall', 'loc-only', 'sev-wtd', 'false alarms/clean', 'unplanted real', 'cost', 'cost/found', 'ok', 'failed', 'rate-limited', 'timed_out', 'malformed'];
  const rows = Object.entries(r.arms).map(([arm, a]) => [arm, pct(a.recall), a.location_only_found, pct(a.severity_weighted_recall),
    a.false_alarms_per_clean_case === null ? 'n/a' : a.false_alarms_per_clean_case.toFixed(2), a.real_unplanted, usd(a.cost_usd), usd(a.cost_per_found_defect),
    a.completed, a.failed, a.rate_limited, a.timed_out, a.malformed].map(String));
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((x) => x[i].length)));
  const p = r.paired;
  const lines = [`split: ${r.split}   baseline: ${r.baseline}${r.baseline_run ? ` (from ${r.baseline_run})` : ''}`, '',
    ...[head, ...rows].map((x) => x.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd()), ''];
  if (p.missing_arms.length > 0) {
    lines.push(`missing arm: ${p.missing_arms.join(', ')} has no runs in split ${r.split}; nothing to pair`);
  } else {
    lines.push(`paired recall difference (skillarray - ${p.baseline}) over ${p.n_cases} cases: mean ${pts(p.mean_diff)} points, ${(p.confidence * 100).toFixed(0)}% interval [${pts(p.ci_lower)}, ${pts(p.ci_upper)}] (seed ${p.seed}, ${p.resamples} resamples)`);
    lines.push(`minimum meaningful difference: +-${(p.min_diff * 100).toFixed(1)} points; interval half-width ${p.ci_half_width === null ? 'n/a' : (p.ci_half_width * 100).toFixed(1)} points${p.cases_for_min_diff === null ? '' : `; about ${p.cases_for_min_diff} cases would make the half-width equal to it`}`);
    lines.push(`sign test over cases: ${p.sign_test.wins} wins, ${p.sign_test.losses} losses, ${p.sign_test.ties} ties${p.sign_test.p_two_sided === null ? '' : `, p = ${p.sign_test.p_two_sided.toFixed(3)}`}; trials where both arms found every defect: ${p.ceiling_trials}`);
    if (p.headroom_warning) lines.push(`WARNING: the ${p.baseline} baseline found ${pct(p.baseline_recall)} of the defects in the compared trials; the test set is too easy to show a gain`);
    if (p.ceiling_warning) lines.push(`WARNING: both arms found every defect in all ${p.compared_trials} compared trials; the test set is too easy to show a gain`);
  }
  lines.push(`verdict: ${p.verdict}${p.reason ? ` (${p.reason})` : ''}${r.rescored.length > 0 ? ' (rescored: answer key changed since the run)' : ''}`);
  for (const x of r.rescored) lines.push(`rescored: ${x.case_id} trial ${x.trial} ${x.arm}`);
  if (r.truth_unpinned.length > 0) lines.push(`answer key not pinned (older results): ${r.truth_unpinned.join(', ')}`);
  if (r.unconfirmed_cases.length > 0) lines.push(`unconfirmed ground truth: ${r.unconfirmed_cases.join(', ')}`);
  lines.push(`rate-limited pairs excluded: ${p.rate_limited_excluded}`);
  for (const e of p.excluded) lines.push(`excluded: ${e.case_id} trial ${e.trial}: skillarray ${e.skillarray}, ${p.baseline} ${e[p.baseline]}`);
  return `${lines.join('\n')}\n`;
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) { process.stdout.write(USAGE); return; }
  const result = await aggregate({ run: args.run, split: args.split, baseline: args.baseline, baselineRun: args.baselineRun, seed: args.seed, minCases: args.minCases, minDiff: args.minDiff, confidence: args.confidence, casesDir: args.casesDir });
  process.stdout.write(args.json ? `${JSON.stringify(result, null, 2)}\n` : renderText(result));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`aggregate.mjs: ${err.message}\n`);
    process.exitCode = err instanceof AggregateError ? 1 : 2;
  });
}
