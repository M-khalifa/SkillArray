#!/usr/bin/env node
// Evolution Lab v0: scores one frozen pair of Phase 1 seat outputs along three paths: U (union), A (audit, no
// exchange) and X (exchange, then audit). Offline and deterministic: no model or network call. Format: bench/README.md.

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'evolution-fixtures');
const SEATS = ['A', 'B'];
const ARMS = ['A', 'X'];
const PATHS = ['U', 'seat_A', 'seat_B', 'A', 'X'];
const DELTAS = [['X-A', 'X', 'A'], ['A-U', 'A', 'U'], ['X-U', 'X', 'U']];
const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
const STATUSES = ['completed', 'failed', 'rate_limited', 'missing'];
const USAGE_KEYS = ['input_tokens', 'output_tokens', 'cost_usd'];
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RESAMPLES = 10000;
const MIN_CASES = 5;
const CALLS = { phase1_seats: 2, arm_A_auditor: 1, arm_X_exchange: 2, arm_X_auditor: 1 };

export class InputError extends Error {}
export class UsageError extends Error {}

const check = (ok, message) => { if (!ok) throw new InputError(message); };
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ---- exact fractions (BigInt numerator/denominator); null means "not defined" ----
const gcd = (a, b) => (b === 0n ? (a < 0n ? -a : a) : gcd(b, a % b));
function rat(n, d = 1) {
  const num = BigInt(n), den = BigInt(d);
  if (den === 0n) return null;
  const g = gcd(num, den) * (den < 0n ? -1n : 1n);
  return { n: num / g, d: den / g };
}
const sub = (a, b) => (a && b ? rat(a.n * b.d - b.n * a.d, a.d * b.d) : null);
function meanRat(values) {
  const xs = values.filter(Boolean);
  if (xs.length === 0) return null;
  const sum = xs.reduce((a, b) => rat(a.n * b.d + b.n * a.d, a.d * b.d), rat(0));
  return rat(sum.n, sum.d * BigInt(xs.length));
}
const toNumber = (r) => Number(r.n) / Number(r.d);
const round = (x) => Math.round(x * 1e6) / 1e6;
const shown = (r) => (r ? { fraction: r.d === 1n ? `${r.n}` : `${r.n}/${r.d}`, value: round(toNumber(r)) } : null);

// ---- validation ----
function validatePlan(plan) {
  check(isObject(plan), 'plan.json must be an object');
  check(typeof plan.experiment_id === 'string' && NAME.test(plan.experiment_id), 'plan.json: experiment_id must be letters, digits, . _ -');
  check(Number.isInteger(plan.seed) && plan.seed >= 0, 'plan.json: seed must be a non-negative integer');
  check(typeof plan.synthetic === 'boolean', 'plan.json: synthetic must be true or false');
  check(Array.isArray(plan.cases) && plan.cases.length > 0, 'plan.json: cases must be a non-empty list');
  const seen = new Set();
  for (const c of plan.cases) {
    check(isObject(c) && typeof c.case_id === 'string' && NAME.test(c.case_id), 'plan.json: every case needs a case_id (letters, digits, . _ -)');
    check(!seen.has(c.case_id.toLowerCase()), `plan.json: cell appears twice: case ${c.case_id}`);
    seen.add(c.case_id.toLowerCase());
    check(typeof c.family === 'string' && NAME.test(c.family), `plan.json: case ${c.case_id}: family is required`);
    check(typeof c.split === 'string' && NAME.test(c.split), `plan.json: case ${c.case_id}: split is required`);
    check(c.kind === 'defect' || c.kind === 'clean', `plan.json: case ${c.case_id}: kind must be defect or clean`);
    check(Number.isInteger(c.trials) && c.trials >= 1, `plan.json: case ${c.case_id}: trials must be a positive integer`);
  }
  return plan;
}

function validateClaims(phase1, at) {
  check(isObject(phase1) && typeof phase1.target_digest === 'string' && phase1.target_digest, `${at}: target_digest is required`);
  check(isObject(phase1.seats) && Object.keys(phase1.seats).sort().join() === 'A,B', `${at}: seats must be exactly A and B`);
  const claims = new Map();
  for (const seat of SEATS) {
    check(Array.isArray(phase1.seats[seat]), `${at}: seats.${seat} must be a list`);
    for (const c of phase1.seats[seat]) {
      check(isObject(c) && typeof c.id === 'string' && new RegExp(`^${seat}:[1-9]\\d*$`).test(c.id), `${at}: seat ${seat} claim id must look like ${seat}:1`);
      check(!claims.has(c.id), `${at}: duplicate claim id ${c.id}`);
      check(typeof c.file === 'string' && c.file && typeof c.title === 'string' && c.title, `${at}: ${c.id}: file and title are required`);
      check(c.line === null || (Number.isInteger(c.line) && c.line >= 1), `${at}: ${c.id}: line must be a positive integer or null`);
      check(SEVERITIES.includes(c.severity), `${at}: ${c.id}: severity must be one of ${SEVERITIES.join(', ')}`);
      claims.set(c.id, { ...c, seat });
    }
  }
  return claims;
}

// A list of { claim_id, ... } that must cover every claim exactly once.
function coverage(list, claims, at, what) {
  check(Array.isArray(list), `${at}: ${what} must be a list`);
  const out = new Map();
  for (const row of list) {
    check(isObject(row) && claims.has(row.claim_id), `${at}: unknown claim id ${row?.claim_id}`);
    check(!out.has(row.claim_id), `${at}: duplicate claim id ${row.claim_id}`);
    out.set(row.claim_id, row);
  }
  for (const id of claims.keys()) check(out.has(id), `${at}: claim ${id} is missing`);
  return out;
}

function validateTruth(truth, claims, kind, at) {
  check(isObject(truth) && Array.isArray(truth.defects), `${at}: defects must be a list`);
  const defects = new Map();
  for (const d of truth.defects) {
    check(isObject(d) && typeof d.id === 'string' && NAME.test(d.id), `${at}: every defect needs an id (letters, digits, . _ -)`);
    check(d.id !== 'false' && d.id !== 'extra' && d.id !== 'unresolved', `${at}: defect id ${d.id} is a reserved label`);
    check(!defects.has(d.id), `${at}: duplicate defect id ${d.id}`);
    check(SEVERITIES.includes(d.severity), `${at}: defect ${d.id}: severity must be one of ${SEVERITIES.join(', ')}`);
    defects.set(d.id, d.severity);
  }
  check(kind === 'clean' ? defects.size === 0 : defects.size > 0, `${at}: a ${kind} case needs ${kind === 'clean' ? 'no' : 'at least one'} planted defect`);
  const rows = coverage(truth.claims, claims, at, 'claims');
  const labels = new Map();
  for (const [id, row] of rows) {
    const m = typeof row.label === 'string' ? /^(false|extra)(?::(.+))?$/.exec(row.label) : null;
    check(m || row.label === 'unresolved' || defects.has(row.label), `${at}: claim ${id} has a missing or unknown label`);
    if (m) labels.set(id, { cls: m[1], unit: `${m[1]}:${m[2] ?? `claim:${id}`}`, text: row.label });
    else labels.set(id, { cls: row.label === 'unresolved' ? 'unresolved' : 'valid', unit: row.label === 'unresolved' ? `unresolved:${id}` : row.label, text: row.label });
  }
  return { defects, labels };
}

function validateArm(arm, name, claims, digest, at) {
  check(isObject(arm) && STATUSES.includes(arm.status), `${at}: status must be one of ${STATUSES.join(', ')}`);
  check(arm.target_digest === undefined || arm.target_digest === digest, `${at}: target_digest differs from phase1.json`);
  check(arm.model === undefined || arm.model === null || (typeof arm.model === 'string' && NAME.test(arm.model)), `${at}: model must be a model id or null`);
  check(arm.usage === undefined || arm.usage === null || isObject(arm.usage), `${at}: usage must be an object or null`);
  const usage = {};
  for (const k of USAGE_KEYS) {
    const v = arm.usage?.[k] ?? null;
    check(v === null || (Number.isFinite(v) && v >= 0), `${at}: usage.${k} must be a number or null`);
    usage[k] = v;
  }
  let decisions = null;
  if (arm.status === 'completed') {
    decisions = coverage(arm.decisions, claims, at, 'decisions');
    for (const [id, d] of decisions) {
      check(d.audit === 'keep' || d.audit === 'reject', `${at}: ${id}: audit must be keep or reject`);
      if (name === 'X') check(['none', 'agreed', 'disputed'].includes(d.exchange), `${at}: ${id}: exchange must be none, agreed or disputed`);
      else check(d.exchange === undefined || d.exchange === 'none', `${at}: ${id}: arm A has no exchange`);
    }
  }
  return { status: arm.status, model: arm.model ?? null, usage, decisions };
}

// ---- scoring ----
function scorePath(ids, truth) {
  const units = { valid: new Set(), false: new Set(), extra: new Set(), unresolved: new Set() };
  for (const id of ids) {
    const l = truth.labels.get(id);
    units[l.cls].add(l.unit);
  }
  const tp = units.valid.size, fp = units.false.size, extra = units.extra.size, unresolved = units.unresolved.size;
  const planted = truth.defects.size, fn = planted - tp;
  return {
    counts: {
      tp, fp, fn, extra, unresolved, surfaced_claims: ids.length, duplicate_claims: ids.length - tp - fp - extra - unresolved,
      severe_missed: [...truth.defects].filter(([id, s]) => (s === 'CRITICAL' || s === 'HIGH') && !units.valid.has(id)).length,
    },
    recall: rat(tp, planted),
    precision: rat(tp, tp + fp),
    f1: rat(2 * tp, 2 * tp + fp + fn),
    actionable_precision: rat(tp + extra, tp + extra + fp),
  };
}

export function claimEvent(cls, exchange, audit) {
  if (cls === 'unresolved') return audit === 'keep' ? 'kept-unresolved' : 'rejected-unresolved';
  if (cls === 'false') return audit === 'keep' ? 'kept-false-alarm' : 'removed-false-alarm';
  // exchange is the peer seat's answer to the claim: agreed (cross-review "conceded") or disputed.
  if (audit === 'keep') return exchange === 'disputed' ? 'rescued' : 'kept-valid';
  return exchange === 'disputed' ? 'lost-after-dispute' : 'lost-by-audit';
}

export function scoreCell({ claims, truth, armA, armX }) {
  const ids = [...claims.keys()].sort((a, b) => byText(a[0], b[0]) || Number(a.slice(2)) - Number(b.slice(2)));
  const kept = (arm) => ids.filter((id) => arm.decisions.get(id).audit === 'keep');
  const surfaced = { U: ids, seat_A: ids.filter((i) => claims.get(i).seat === 'A'), seat_B: ids.filter((i) => claims.get(i).seat === 'B'), A: kept(armA), X: kept(armX) };
  const paths = Object.fromEntries(PATHS.map((p) => [p, scorePath(surfaced[p], truth)]));
  const deltas = Object.fromEntries(DELTAS.map(([name, x, y]) => [name, {
    recall: sub(paths[x].recall, paths[y].recall),
    fp: rat(paths[x].counts.fp - paths[y].counts.fp),
    f1: sub(paths[x].f1, paths[y].f1),
    severe_missed: rat(paths[x].counts.severe_missed - paths[y].counts.severe_missed),
  }]));
  const transitions = ids.map((id) => {
    const { cls, text } = truth.labels.get(id);
    const a = armA.decisions.get(id).audit;
    const x = armX.decisions.get(id);
    return {
      claim_id: id, origin_seat: claims.get(id).seat, truth: text, in_U: true, exchange: x.exchange, audit_A: a, audit_X: x.audit,
      event_A: claimEvent(cls, 'none', a), event_X: claimEvent(cls, x.exchange, x.audit),
    };
  });
  return { paths, deltas, transitions };
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// cases: [{ family, value }]; whole families are resampled, the statistic is the mean over the drawn cases.
export function familyBootstrap(cases, seed, resamples = RESAMPLES) {
  const families = [...new Set(cases.map((c) => c.family))].sort(byText).map((f) => cases.filter((c) => c.family === f));
  if (cases.length < MIN_CASES || families.length < 2) {
    return { note: `too few cases for an interval (needs ${MIN_CASES} eligible defect cases in at least 2 families; has ${cases.length} in ${families.length})` };
  }
  const rand = mulberry32(seed);
  const means = [];
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0, n = 0;
    for (let i = 0; i < families.length; i += 1) {
      for (const c of families[Math.floor(rand() * families.length)]) { sum += c.value; n += 1; }
    }
    means.push(sum / n);
  }
  means.sort((a, b) => a - b);
  return {
    lower: round(means[Math.floor(0.05 * resamples)]), upper: round(means[Math.ceil(0.95 * resamples) - 1]),
    confidence: 0.9, resamples, seed, cases: cases.length, families: families.length,
  };
}

// ---- loading ----
async function readJson(file, synthetic) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return undefined;
    throw new InputError(`cannot read ${file}: ${err.message}`);
  }
  let value;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new InputError(`${file} is not valid JSON: ${err.message}`);
  }
  check(synthetic !== false || value?.synthetic !== true, `${file} is marked synthetic but plan.json is not`);
  return value;
}

async function subfolders(dir) {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort(byText);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new InputError(`cannot list ${dir}: ${err.message}`);
  }
}

export async function loadExperiment(runDir) {
  const planFile = path.join(runDir, 'plan.json');
  const raw = await readJson(planFile);
  check(raw !== undefined, `no plan.json in ${runDir}`);
  const plan = validatePlan(raw);
  const casesDir = path.join(runDir, 'cases');
  const planned = new Map(plan.cases.map((c) => [c.case_id, c]));
  for (const id of await subfolders(casesDir)) {
    check(planned.has(id), `cases/${id} is not in plan.json`);
    const trials = Array.from({ length: planned.get(id).trials }, (_, i) => `trial-${i + 1}`);
    for (const t of await subfolders(path.join(casesDir, id))) check(trials.includes(t), `cases/${id}/${t} is not in plan.json`);
  }
  const cells = [];
  for (const c of [...plan.cases].sort((a, b) => byText(a.case_id, b.case_id))) {
    for (let trial = 1; trial <= c.trials; trial += 1) {
      const rel = `cases/${c.case_id}/trial-${trial}`;
      const read = (name) => readJson(path.join(casesDir, c.case_id, `trial-${trial}`, name), plan.synthetic);
      const cell = { case_id: c.case_id, trial, family: c.family, split: c.split, kind: c.kind, reasons: [], arms: {} };
      const phase1 = await read('phase1.json');
      cells.push(cell);
      if (phase1 === undefined) { cell.reasons.push('phase1 missing'); continue; }
      cell.claims = validateClaims(phase1, `${rel}/phase1.json`);
      for (const name of ARMS) {
        const arm = await read(`arm-${name}.json`);
        if (arm !== undefined) cell.arms[name] = validateArm(arm, name, cell.claims, phase1.target_digest, `${rel}/arm-${name}.json`);
        const status = cell.arms[name]?.status ?? 'missing';
        if (status !== 'completed') cell.reasons.push(`arm-${name} ${status}`);
      }
      const truth = await read('truth.json');
      if (truth !== undefined) cell.truth = validateTruth(truth, cell.claims, c.kind, `${rel}/truth.json`);
      else check(cell.reasons.length > 0, `${rel}/truth.json is missing`);
    }
  }
  return { plan, cells };
}

// ---- aggregation ----
function costSummary(cells, scored) {
  const out = {};
  for (const name of ARMS) {
    const records = cells.map((c) => c.arms[name]).filter(Boolean);
    out[name] = { records: records.length, models: [...new Set(records.map((r) => r.model ?? 'unknown'))].sort(byText) };
    for (const k of USAGE_KEYS) {
      const known = records.map((r) => r.usage[k]).filter((v) => v !== null);
      out[name][k] = { sum: known.length ? round(known.reduce((a, b) => a + b, 0)) : null, metered: known.length };
    }
  }
  out['X-A'] = {};
  for (const k of USAGE_KEYS) {
    const diffs = scored.filter((c) => ARMS.every((n) => c.arms[n].usage[k] !== null)).map((c) => c.arms.X.usage[k] - c.arms.A.usage[k]);
    out['X-A'][k] = { sum: diffs.length ? round(diffs.reduce((a, b) => a + b, 0)) : null, metered_pairs: diffs.length, pairs: scored.length };
  }
  return out;
}

export async function buildReport(runDir) {
  const { plan, cells } = await loadExperiment(runDir);
  const scored = cells.filter((c) => c.reasons.length === 0).map((c) => ({ ...c, score: scoreCell({ claims: c.claims, truth: c.truth, armA: c.arms.A, armX: c.arms.X }) }));
  const caseIds = [...new Set(scored.map((c) => c.case_id))];
  // Mean over trials inside a case first, then over cases. Recall, F1 and severe misses use defect cases only.
  const perCase = (pick, kinds) => caseIds
    .map((id) => scored.filter((c) => c.case_id === id && kinds.includes(c.kind)))
    .filter((group) => group.length > 0)
    .map((group) => ({ family: group[0].family, mean: meanRat(group.map(pick)) }))
    .filter((c) => c.mean);
  const meanDeltas = Object.fromEntries(DELTAS.map(([name]) => [name, Object.fromEntries(['recall', 'fp', 'f1', 'severe_missed'].map((metric) => {
    const values = perCase((c) => c.score.deltas[name][metric], metric === 'fp' ? ['defect', 'clean'] : ['defect']);
    return [metric, { mean: shown(meanRat(values.map((v) => v.mean))), cases: values.length }];
  }))]));
  const sums = Object.fromEntries(PATHS.map((p) => {
    const total = {};
    for (const c of scored) for (const [k, v] of Object.entries(c.score.paths[p].counts)) total[k] = (total[k] ?? 0) + v;
    return [p, total];
  }));
  const printable = (s) => ({ ...s.counts, recall: shown(s.recall), precision: shown(s.precision), f1: shown(s.f1), actionable_precision: shown(s.actionable_precision) });
  const interval = familyBootstrap(perCase((c) => c.score.deltas['X-A'].recall, ['defect']).map((c) => ({ family: c.family, value: toNumber(c.mean) })), plan.seed);
  return {
    experiment_id: plan.experiment_id,
    seed: plan.seed,
    synthetic: plan.synthetic,
    notice: plan.synthetic ? 'synthetic data: scripted decisions, proves plumbing only, says nothing about model quality' : null,
    cells: scored.map((c) => ({
      case_id: c.case_id, trial: c.trial, family: c.family, split: c.split, kind: c.kind,
      paths: Object.fromEntries(PATHS.map((p) => [p, printable(c.score.paths[p])])),
      deltas: Object.fromEntries(DELTAS.map(([name]) => [name, Object.fromEntries(Object.entries(c.score.deltas[name]).map(([k, v]) => [k, shown(v)]))])),
      transitions: c.score.transitions,
      notes: c.claims.size === 0 ? ['no-finding run: blind-audit branch not simulated'] : [],
    })),
    excluded: cells.filter((c) => c.reasons.length > 0).map((c) => ({ case_id: c.case_id, trial: c.trial, reasons: c.reasons })),
    aggregate: {
      planned_cells: cells.length,
      completed_cells: scored.length,
      sums,
      mean_deltas: meanDeltas,
      clean_false_alarms: scored.filter((c) => c.kind === 'clean').map((c) => ({ case_id: c.case_id, trial: c.trial, U: c.score.paths.U.counts.fp, A: c.score.paths.A.counts.fp, X: c.score.paths.X.counts.fp })),
      x_minus_a_recall_interval: interval,
      cost: costSummary(cells, scored),
    },
  };
}

// ---- rendering ----
const stable = (value) => `${JSON.stringify(value, (_, v) => (isObject(v) ? Object.fromEntries(Object.keys(v).sort(byText).map((k) => [k, v[k]])) : v), 2)}\n`;
const frac = (v) => (v ? v.fraction : 'n/a');
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`), ''];

export function renderMarkdown(r) {
  const g = r.aggregate;
  const out = [`# Evolution Lab report: ${r.experiment_id}`, ''];
  if (r.synthetic) out.push(`**SYNTHETIC.** ${r.notice}.`, '');
  out.push(`Seed ${r.seed}. Completed paired cells: ${g.completed_cells} of ${g.planned_cells}.`, '');
  out.push('TP, FP, FN, extra and unresolved count distinct units; "claims" and "duplicates" are the raw report burden.', '');
  out.push('## Sums over completed cells', '');
  const columns = ['tp', 'fp', 'fn', 'extra', 'unresolved', 'severe_missed', 'surfaced_claims', 'duplicate_claims'];
  out.push(...table(['path', 'TP', 'FP', 'FN', 'extra', 'unresolved', 'severe missed', 'claims', 'duplicates'], PATHS.map((p) => [p, ...columns.map((k) => g.sums[p][k] ?? 0)])));
  out.push('## Mean deltas (case-weighted; X-A is primary)', '', 'Recall, F1 and severe misses: defect cases. FP: all cases.', '');
  out.push(...table(['delta', 'recall', 'FP', 'F1', 'severe missed'], DELTAS.map(([n]) => [n, ...['recall', 'fp', 'f1', 'severe_missed'].map((m) => `${frac(g.mean_deltas[n][m].mean)} (${g.mean_deltas[n][m].cases} cases)`)])));
  const i = g.x_minus_a_recall_interval;
  out.push(`X-A recall interval: ${i.note ?? `90% family bootstrap ${i.lower} to ${i.upper} (${i.cases} cases, ${i.families} families, ${i.resamples} resamples, seed ${i.seed})`}.`, '');
  out.push('## Clean cases: false alarms', '');
  out.push(...(g.clean_false_alarms.length ? table(['case', 'trial', 'U', 'A', 'X'], g.clean_false_alarms.map((c) => [c.case_id, c.trial, c.U, c.A, c.X])) : ['none', '']));
  out.push('## Excluded cells', '');
  out.push(...(r.excluded.length ? table(['case', 'trial', 'reason'], r.excluded.map((c) => [c.case_id, c.trial, c.reasons.join('; ')])) : ['none', '']));
  out.push('## Cost (all recorded arm runs; unknown is not zero; shared Phase 1 not included)', '');
  const usd = (v, n) => `${v.sum ?? 'unknown'} (metered ${v.metered}/${n})`;
  out.push(...table(['arm', 'input tokens', 'output tokens', 'cost USD', 'observed models'], ARMS.map((a) => [a, ...USAGE_KEYS.map((k) => usd(g.cost[a][k], g.cost[a].records)), g.cost[a].models.join(', ')])));
  out.push(`Incremental X-A, pairs metered in both arms: ${USAGE_KEYS.map((k) => { const v = g.cost['X-A'][k]; return `${k} ${v.sum ?? 'unknown'} (${v.metered_pairs}/${v.pairs})`; }).join(', ')}.`, '');
  out.push('## Cells', '');
  for (const c of r.cells) {
    out.push(`### ${c.case_id} trial ${c.trial} (${c.kind}, ${c.split}, family ${c.family})`, '', ...c.notes.flatMap((n) => [`Note: ${n}.`, '']));
    out.push(...table(['path', 'TP/FP/FN', 'recall', 'precision', 'F1', 'actionable precision', 'extra', 'unresolved', 'claims', 'duplicates'], PATHS.map((p) => {
      const s = c.paths[p];
      return [p, `${s.tp}/${s.fp}/${s.fn}`, frac(s.recall), frac(s.precision), frac(s.f1), frac(s.actionable_precision), s.extra, s.unresolved, s.surfaced_claims, s.duplicate_claims];
    })));
    out.push(...table(['delta', 'recall', 'FP', 'F1', 'severe missed'], DELTAS.map(([n]) => [n, ...['recall', 'fp', 'f1', 'severe_missed'].map((m) => frac(c.deltas[n][m]))])));
    if (c.transitions.length) {
      out.push(...table(['claim', 'seat', 'truth', 'in U', 'exchange (X)', 'audit A', 'audit X', 'event A', 'event X'],
        c.transitions.map((t) => [t.claim_id, t.origin_seat, t.truth.replaceAll('|', '/'), 'yes', t.exchange, t.audit_A, t.audit_X, t.event_A, t.event_X])));
    }
  }
  return `${out.join('\n').trimEnd()}\n`;
}

// ---- commands ----
async function report({ run, out = run }) {
  const result = await buildReport(run);
  const json = stable(result);
  const markdown = renderMarkdown(result);
  await mkdir(out, { recursive: true });
  await writeFile(path.join(out, 'report.json'), json);
  await writeFile(path.join(out, 'report.md'), markdown);
  return { json, markdown };
}

export async function writeDemo(out, seed) {
  const demo = await readJson(path.join(FIXTURES, 'demo.json'));
  const existing = await readJson(path.join(out, 'plan.json'));
  check(existing === undefined || existing.synthetic === true, `${out} holds a non-synthetic experiment; not overwriting it`);
  const put = async (file, value) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, stable({ ...value, synthetic: true }));
  };
  await put(path.join(out, 'plan.json'), { ...demo.plan, seed });
  for (const cell of demo.cells) {
    for (const name of ['phase1', 'arm-A', 'arm-X', 'truth']) {
      if (cell[name]) await put(path.join(out, 'cases', cell.case_id, `trial-${cell.trial}`, `${name}.json`), cell[name]);
    }
  }
}

export async function buildPlan(suite, seed) {
  if (!NAME.test(suite)) throw new UsageError(`unknown suite ${suite}`);
  const def = await readJson(path.join(FIXTURES, 'suites', `${suite}.json`));
  if (def === undefined) throw new UsageError(`unknown suite ${suite}`);
  const cases = def.cases;
  const cells = cases.flatMap((c) => Array.from({ length: c.trials }, (_, i) => ({ case_id: c.case_id, trial: i + 1 })));
  const perCell = Object.values(CALLS).reduce((a, b) => a + b, 0);
  return {
    experiment_id: `${suite}-seed-${seed}`, seed, synthetic: false, cases, cells, arms: ['U', 'A', 'X'],
    model_calls_estimate: { note: 'estimated upper bound for a live run, without retries; this command makes no call', per_cell: CALLS, per_cell_total: perCell, cells: cells.length, total: perCell * cells.length },
  };
}

const HELP = {
  plan: 'Usage: node bench/evolution.mjs plan --suite pilot --seed N [--out <dir>]\nPrints a plan and an estimate of model calls; --out writes <dir>/plan.json. Makes no call.\n',
  demo: 'Usage: node bench/evolution.mjs demo --seed N --out <dir>\nWrites a synthetic experiment folder, then scores it like report.\n',
  report: 'Usage: node bench/evolution.mjs report --run <dir> [--out <dir>] [--json]\nValidates and scores; writes report.json and report.md (default: into the run folder).\n',
};
const FLAGS = { plan: ['suite', 'seed', 'out'], demo: ['seed', 'out'], report: ['run', 'out', 'json'] };
const REQUIRED = { plan: ['suite', 'seed'], demo: ['seed', 'out'], report: ['run'] };
const TOP_HELP = `${Object.values(HELP).join('\n')}\nExit codes: 0 ok, 1 invalid input, 2 usage error.\n`;

function parse(command, argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i].startsWith('--') ? argv[i].slice(2) : null;
    if (!FLAGS[command].includes(name)) throw new UsageError(`unknown argument ${argv[i]}`);
    if (name === 'json') { args.json = true; continue; }
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`--${name} requires a value`);
    args[name] = value;
  }
  for (const name of REQUIRED[command]) if (args[name] === undefined) throw new UsageError(`--${name} is required`);
  if (args.seed !== undefined) {
    if (!/^\d{1,9}$/.test(args.seed)) throw new UsageError('--seed must be a non-negative integer');
    args.seed = Number(args.seed);
  }
  return args;
}

export async function main(argv) {
  const [command, ...rest] = argv;
  if (command === '--help') return TOP_HELP;
  if (!Object.hasOwn(HELP, command ?? '')) throw new UsageError(command ? `unknown command ${command}` : 'a command is required');
  if (rest.includes('--help')) return `${HELP[command]}Exit codes: 0 ok, 1 invalid input, 2 usage error.\n`;
  const args = parse(command, rest);
  if (command === 'plan') {
    const text = stable(await buildPlan(args.suite, args.seed));
    if (args.out) {
      await mkdir(args.out, { recursive: true });
      await writeFile(path.join(args.out, 'plan.json'), text, { flag: 'wx' });
    }
    return text;
  }
  if (command === 'demo') {
    await writeDemo(args.out, args.seed);
    return (await report({ run: args.out })).markdown;
  }
  const result = await report(args);
  return args.json ? result.json : result.markdown;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (text) => process.stdout.write(text),
    (err) => {
      process.stderr.write(`evolution: ${err.message}\n${err instanceof UsageError ? TOP_HELP : ''}`);
      process.exitCode = err instanceof UsageError ? 2 : 1;
    },
  );
}
