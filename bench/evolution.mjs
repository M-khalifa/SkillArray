#!/usr/bin/env node
// Evolution Lab v0: scores one frozen pair of Phase 1 seat outputs along three paths: U (union), A (audit, no
// exchange) and X (exchange, then audit). Offline and deterministic: no model or network call. Format: bench/README.md.

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { manifestUsage, newTokens } from './tokens.mjs';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'evolution-fixtures');
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KINDS = ['defect', 'clean', 'unlabelled'];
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
// The values a review run writes; import refuses any other.
const MODES = ['adversarial', 'collaborate', 'none'];
const FINAL_STATES = ['settled-agree', 'settled-refuted', 'unresolved-low-stakes', 'unresolved-high-stakes', 'dropped-speculative'];
const RESPONSES = ['unaddressed', 'conceded', 'disputed-no-counter-fact', 'disputed-with-counter-fact'];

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
    check(KINDS.includes(c.kind), `plan.json: case ${c.case_id}: kind must be defect, clean or unlabelled`);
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
      check((c.file === null || (typeof c.file === 'string' && c.file)) && typeof c.title === 'string' && c.title, `${at}: ${c.id}: title is required, file is a path or null`);
      check(c.line === null || (Number.isInteger(c.line) && c.line >= 1), `${at}: ${c.id}: line must be a positive integer or null`);
      check(SEVERITIES.includes(c.severity), `${at}: ${c.id}: severity must be one of ${SEVERITIES.join(', ')}`);
      claims.set(c.id, { ...c, seat });
    }
  }
  return claims;
}

function validateUsage(usage, at) {
  check(usage === undefined || usage === null || isObject(usage), `${at}: usage must be an object or null`);
  const out = {};
  for (const k of USAGE_KEYS) {
    const v = usage?.[k] ?? null;
    check(v === null || (Number.isFinite(v) && v >= 0), `${at}: usage.${k} must be a number or null`);
    out[k] = v;
  }
  return out;
}

// A list of { claim_id, ... } that must cover every claim exactly once.
function coverage(list, claims, at, what, partial = false) {
  check(Array.isArray(list), `${at}: ${what} must be a list`);
  const out = new Map();
  for (const row of list) {
    check(isObject(row) && claims.has(row.claim_id), `${at}: unknown claim id ${row?.claim_id}`);
    check(!out.has(row.claim_id), `${at}: duplicate claim id ${row.claim_id}`);
    out.set(row.claim_id, row);
  }
  for (const id of claims.keys()) check(partial || out.has(id), `${at}: claim ${id} is missing`);
  return out;
}

// A case that is not scored (kind unlabelled) may label only some claims, such as those the two arms decide differently.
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
  const partial = kind === 'unlabelled';
  check(partial || (kind === 'clean' ? defects.size === 0 : defects.size > 0), `${at}: a ${kind} case needs ${kind === 'clean' ? 'no' : 'at least one'} planted defect`);
  const rows = coverage(truth.claims, claims, at, 'claims', partial);
  const labels = new Map();
  for (const [id, row] of rows) {
    if (partial && row.label === null) continue;
    const m = typeof row.label === 'string' ? /^(false|extra|unresolved)(?::(.+))?$/.exec(row.label) : null;
    check(m || defects.has(row.label), `${at}: claim ${id} has a missing or unknown label`);
    // A bare label is its own item; its key holds a NUL where a typed label has ":", so the two never merge.
    if (m) labels.set(id, { cls: m[1], unit: m[2] === undefined ? `${m[1]}\0${id}` : `${m[1]}:${m[2]}`, text: row.label });
    else labels.set(id, { cls: 'valid', unit: row.label, text: row.label });
  }
  return { defects, labels };
}

function validateArm(arm, name, claims, digest, at) {
  check(isObject(arm) && STATUSES.includes(arm.status), `${at}: status must be one of ${STATUSES.join(', ')}`);
  check(arm.target_digest === undefined || arm.target_digest === digest, `${at}: target_digest differs from phase1.json`);
  check(arm.model === undefined || arm.model === null || (typeof arm.model === 'string' && NAME.test(arm.model)), `${at}: model must be a model id or null`);
  const usage = validateUsage(arm.usage, at);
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
  if (new Set(cases.map((c) => c.value)).size === 1) {
    return { degenerate: true, cases: cases.length, families: families.length,
      note: `no interval: every case has X-A recall ${round(cases[0].value)}, so a bootstrap has no width; that shows no case differed, not evidence of equivalence` };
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

// Exact two-sided sign test on discordant counts (McNemar's exact test); null when nothing is discordant.
export function signTest(a, b) {
  const n = a + b;
  if (n === 0) return null;
  let c = 1n, tail = 0n;
  for (let i = 0; i <= Math.min(a, b); i += 1) {
    tail += c;
    c = (c * BigInt(n - i)) / BigInt(i + 1);
  }
  // 2 * tail / 2^n from the top 53 bits of the tail, so a small value is never rounded to 0.
  const shift = Math.max(0, tail.toString(2).length - 53);
  return Math.min(1, Number(tail >> BigInt(shift)) * 2 ** (shift + 1 - n));
}

// Each distinct truth item counts once per case. In one paired cell a path keeps it when it keeps any of its claims;
// over trials, when it keeps it in more than half of the cells that hold the item.
function unitDiscordance(scored) {
  const out = { cells: scored.length };
  for (const cls of ['valid', 'false', 'unresolved']) out[cls] = { both: 0, A_only: 0, X_only: 0, neither: 0 };
  const items = new Map();
  for (const c of scored) {
    const units = new Map();
    for (const [id, l] of c.truth.labels) {
      const cls = l.cls === 'extra' ? 'valid' : l.cls;
      const u = units.get(l.unit) ?? { cls, A: false, X: false };
      u.A ||= c.arms.A.decisions.get(id).audit === 'keep';
      u.X ||= c.arms.X.decisions.get(id).audit === 'keep';
      units.set(l.unit, u);
    }
    for (const [unit, u] of units) {
      // A bare label's claim id means nothing outside its own trial.
      const key = JSON.stringify([c.case_id, unit, unit.includes('\0') ? c.trial : null]);
      const item = items.get(key) ?? { cls: u.cls, cells: 0, A: 0, X: 0 };
      item.cells += 1;
      item.A += u.A ? 1 : 0;
      item.X += u.X ? 1 : 0;
      items.set(key, item);
    }
  }
  for (const item of items.values()) {
    const [a, x] = [2 * item.A > item.cells, 2 * item.X > item.cells];
    out[item.cls][a && x ? 'both' : a ? 'A_only' : x ? 'X_only' : 'neither'] += 1;
  }
  for (const cls of ['valid', 'false', 'unresolved']) out[cls].sign_test_p = signTest(out[cls].A_only, out[cls].X_only);
  return out;
}

const pairedCells = (cells) => cells.filter((c) => c.claims && ARMS.every((n) => c.arms[n]?.status === 'completed'));

// Claims the two arms decide differently, over every paired cell. No labels are needed; a label is shown when present.
function decisionDifferences(cells) {
  const paired = pairedCells(cells);
  const out = { pairs: paired.length, informative_pairs: 0, pairs_with_no_difference: 0, downgrades: 0, rows: [] };
  for (const c of paired) {
    if (c.claims.size === 0) continue;
    out.informative_pairs += 1;
    const before = out.rows.length;
    const downgraded = new Set();
    for (const [id, claim] of c.claims) {
      const [a, x] = [c.arms.A.decisions.get(id), c.arms.X.decisions.get(id)];
      if (a.audit !== x.audit) {
        out.rows.push({ case_id: c.case_id, trial: c.trial, claim_id: id, severity: claim.severity, audit_A: a.audit, audit_X: x.audit,
          final_state_A: a.final_state ?? null, final_state_X: x.final_state ?? null, label: c.truth?.labels.get(id)?.text ?? null });
      }
      if ((claim.severity === 'CRITICAL' || claim.severity === 'HIGH') && /^settled-/.test(x.final_state ?? '') && /^unresolved-/.test(a.final_state ?? '')) downgraded.add(x.finding ?? id);
    }
    out.downgrades += downgraded.size;
    if (out.rows.length === before) out.pairs_with_no_difference += 1;
  }
  return out;
}

// Label-free counts over every cell with Phase 1 and a completed arm, scored or not.
function activity(cells) {
  const out = {};
  for (const name of ARMS) {
    const rows = cells.filter((c) => c.claims && c.arms[name]?.status === 'completed');
    const a = { cells: rows.length, claims: 0, keep: 0, reject: 0 };
    if (name === 'X') { a.exchange = { agreed: 0, disputed: 0, none: 0 }; a.rejected_by_exchange = { agreed: 0, disputed: 0, none: 0 }; }
    for (const c of rows) {
      for (const d of c.arms[name].decisions.values()) {
        a.claims += 1;
        a[d.audit] += 1;
        if (name === 'X') {
          a.exchange[d.exchange] += 1;
          if (d.audit === 'reject') a.rejected_by_exchange[d.exchange] += 1;
        }
      }
    }
    out[name] = a;
  }
  return out;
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
      cell.phase1Usage = validateUsage(phase1.usage, `${rel}/phase1.json`);
      for (const name of ARMS) {
        const arm = await read(`arm-${name}.json`);
        if (arm !== undefined) cell.arms[name] = validateArm(arm, name, cell.claims, phase1.target_digest, `${rel}/arm-${name}.json`);
        const status = cell.arms[name]?.status ?? 'missing';
        if (status !== 'completed') cell.reasons.push(`arm-${name} ${status}`);
      }
      // An unlabelled case (an imported run before a person labels it) is never scored; its labels only annotate differences.
      const unlabelled = c.kind === 'unlabelled';
      if (unlabelled) cell.reasons.push('unlabelled');
      const truth = await read('truth.json');
      if (truth !== undefined) cell.truth = validateTruth(truth, cell.claims, c.kind, `${rel}/truth.json`);
      else check(unlabelled || cell.reasons.length > 0, `${rel}/truth.json is missing`);
    }
  }
  return { plan, cells };
}

// ---- aggregation ----
function costSummary(cells) {
  const withPhase1 = cells.filter((c) => c.phase1Usage);
  const out = { phase1: { records: withPhase1.length } };
  for (const k of USAGE_KEYS) {
    const known = withPhase1.map((c) => c.phase1Usage[k]).filter((v) => v !== null);
    out.phase1[k] = { sum: known.length ? round(known.reduce((a, b) => a + b, 0)) : null, metered: known.length };
  }
  for (const name of ARMS) {
    const records = cells.map((c) => c.arms[name]).filter(Boolean);
    out[name] = { records: records.length, models: [...new Set(records.map((r) => r.model ?? 'unknown'))].sort(byText) };
    for (const k of USAGE_KEYS) {
      const known = records.map((r) => r.usage[k]).filter((v) => v !== null);
      out[name][k] = { sum: known.length ? round(known.reduce((a, b) => a + b, 0)) : null, metered: known.length };
    }
  }
  out['X-A'] = {};
  const paired = pairedCells(cells);
  for (const k of USAGE_KEYS) {
    const diffs = paired.filter((c) => ARMS.every((n) => c.arms[n].usage[k] !== null)).map((c) => c.arms.X.usage[k] - c.arms.A.usage[k]);
    out['X-A'][k] = { sum: diffs.length ? round(diffs.reduce((a, b) => a + b, 0)) : null, metered_pairs: diffs.length, pairs: paired.length };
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
      unit_discordance: unitDiscordance(scored),
      activity: activity(cells),
      decision_differences: decisionDifferences(cells),
      cost: costSummary(cells),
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
  out.push(`X-A recall interval: ${i.note ?? `90% family bootstrap ${i.lower} to ${i.upper} (${i.cases} cases, ${i.families} families, ${i.resamples} resamples, seed ${i.seed}; descriptive only, coverage with few families not checked)`}.`, '');
  const u = g.unit_discordance;
  out.push(`## Distinct items kept, A against X (${u.cells} paired cells)`, '', 'Valid includes extra. Each item counts once per case. The sign test uses only the discordant items; items in one case are not independent.', '');
  const p = (v) => (v === null ? 'n/a' : v < 1e-6 ? '< 0.000001' : round(v));
  out.push(...table(['truth', 'both kept', 'A only', 'X only', 'neither', 'sign test p'], ['valid', 'false', 'unresolved'].map((k) => [k, u[k].both, u[k].A_only, u[k].X_only, u[k].neither, p(u[k].sign_test_p)])));
  const d = g.decision_differences;
  out.push('## Decision differences (no labels needed; every paired cell)', '');
  out.push(`Paired cells ${d.pairs}, with at least one claim ${d.informative_pairs}, of which ${d.pairs_with_no_difference} have no different keep or reject. HIGH or CRITICAL findings settled in X and unresolved in A: ${d.downgrades}.`, '');
  if (d.rows.length) {
    out.push(...table(['case', 'trial', 'claim', 'severity', 'audit A', 'audit X', 'final state A', 'final state X', 'label'],
      d.rows.map((r) => [r.case_id, r.trial, r.claim_id, r.severity, r.audit_A, r.audit_X, r.final_state_A ?? 'n/a', r.final_state_X ?? 'n/a', (r.label ?? '').replaceAll('|', '/')])));
  }
  const act = g.activity;
  out.push('## Activity (no labels needed; every cell with Phase 1 and a completed arm)', '');
  out.push(...table(['arm', 'cells', 'claims', 'kept', 'rejected'], ARMS.map((a) => [a, act[a].cells, act[a].claims, act[a].keep, act[a].reject])));
  out.push(`Exchange answers in X: agreed ${act.X.exchange.agreed}, disputed ${act.X.exchange.disputed}, none ${act.X.exchange.none}; rejected after each: agreed ${act.X.rejected_by_exchange.agreed}, disputed ${act.X.rejected_by_exchange.disputed}, none ${act.X.rejected_by_exchange.none}.`, '');
  out.push('## Clean cases: false alarms', '');
  out.push(...(g.clean_false_alarms.length ? table(['case', 'trial', 'U', 'A', 'X'], g.clean_false_alarms.map((c) => [c.case_id, c.trial, c.U, c.A, c.X])) : ['none', '']));
  out.push('## Excluded cells', '');
  out.push(...(r.excluded.length ? table(['case', 'trial', 'reason'], r.excluded.map((c) => [c.case_id, c.trial, c.reasons.join('; ')])) : ['none', '']));
  out.push('## Cost (all recorded runs; unknown is not zero; arm rows leave out the shared Phase 1)', '');
  const usd = (v, n) => `${v.sum ?? 'unknown'} (metered ${v.metered}/${n})`;
  out.push(...table(['arm', 'input tokens', 'output tokens', 'cost USD', 'observed models'], [
    ['Phase 1 (shared)', ...USAGE_KEYS.map((k) => usd(g.cost.phase1[k], g.cost.phase1.records)), ''],
    ...ARMS.map((a) => [a, ...USAGE_KEYS.map((k) => usd(g.cost[a][k], g.cost[a].records)), g.cost[a].models.join(', ')])]));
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
async function report({ run, out = run, flag = 'w' }) {
  const result = await buildReport(run);
  const json = stable(result);
  const markdown = renderMarkdown(result);
  await mkdir(out, { recursive: true });
  await writeFile(path.join(out, 'report.json'), json, { flag });
  await writeFile(path.join(out, 'report.md'), markdown, { flag });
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

// ---- import from stored review runs ----
export const inside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === '' || (rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel));
};

// The real path of a file that may not exist yet: links in its nearest existing ancestor are followed.
export async function realish(file) {
  let current = path.resolve(file);
  const rest = [];
  for (;;) {
    try {
      return path.join(await realpath(current), ...rest);
    } catch (err) {
      if (err.code !== 'ENOENT') throw new InputError(`cannot resolve ${current}: ${err.message}`);
      if (path.dirname(current) === current) return path.join(current, ...rest);
      rest.unshift(path.basename(current));
      current = path.dirname(current);
    }
  }
}

// Level-two headings outside fenced blocks, with their offsets.
function sectionHeadings(text) {
  const out = [];
  let fence = null;
  let at = 0;
  for (const line of text.split('\n')) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== null) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = null;
    } else if (mark) fence = mark;
    else if (/^##(?!#)/.test(line)) out.push({ at, line: line.replace(/\r$/, '') });
    at += line.length + 1;
  }
  return out;
}

// One claim per "## A<n>" heading of a seat's Phase 1 file: title, severity and the first file:line in its block.
export function parseSeatClaims(text, seat, at) {
  const sections = sectionHeadings(text);
  const claims = sections.flatMap((section, i) => {
    const h = new RegExp(`^##\\s+${seat}(\\d+)\\b(.*)$`).exec(section.line);
    if (!h) return [];
    const block = text.slice(section.at, sections[i + 1]?.at ?? text.length);
    const title = h[2].replace(/^\s*\[[^\]]*\]\s*/, '').replace(/^\s*[\u2014\u2013:-]+\s*/, '').trim();
    const severity = /^Severity:\s*([A-Za-z]+)/m.exec(block)?.[1]?.toUpperCase();
    check(SEVERITIES.includes(severity), `${at}: ${seat}${h[1]} has no Severity line`);
    const loc = /([\w./\\-]+\.[A-Za-z0-9]+):([1-9]\d*)/.exec(block.slice(h[0].length));
    return [{ id: `${seat}:${Number(h[1])}`, file: loc ? loc[1] : null, line: loc ? Number(loc[2]) : null, title: title || `${seat}${h[1]}`, severity }];
  });
  check(claims.length > 0 || sections.some((s) => /^##\s+No findings\b/.test(s.line)), `${at}: ${seat}-findings.md has no claim heading and no "## No findings"`);
  return claims;
}

// Completed calls of one seat in one phase, as the manifest builder counts them.
async function completedCalls(runDir, phase, role) {
  const dir = path.join(runDir, phase, role);
  let count = 0;
  let names = [];
  try {
    names = await readdir(dir);
  } catch (err) {
    if (err.code !== 'ENOENT') throw new InputError(`cannot list ${dir}: ${err.message}`);
  }
  for (const name of names.filter((n) => /^result(\.attempt-\d+)?\.json$/.test(n))) {
    if ((await readJson(path.join(dir, name)))?.status === 'completed') count += 1;
  }
  return count;
}

// A seat's usage per stage, [Phase 1] or [Phase 1, exchange]; null when the calls cannot be assigned to stages.
async function stageUsage(runDir, reviewer) {
  const calls = Array.isArray(reviewer.usage_per_call) ? reviewer.usage_per_call : [reviewer.usage];
  if (calls.length > 2 || await completedCalls(runDir, 'phase1', reviewer.role) !== 1
    || await completedCalls(runDir, 'phase2', reviewer.role) !== calls.length - 1) return null;
  // Entries that add up to more than the seat total are cumulative, so their split is not known.
  const perCall = ['input_tokens', 'output_tokens'].every((k) => calls[0]?.[k] + calls[1]?.[k] <= reviewer.usage?.[k]);
  return calls.length === 2 && !perCall ? null : calls;
}

// New tokens of manifest records split into input (new tokens minus output) and output; null when any record is unmetered.
function sumUsage(records) {
  let input = 0, output = 0;
  for (const { provider, usage, model } of records) {
    const n = newTokens(manifestUsage(provider, usage, model));
    if (n === null) return null;
    input += n - usage.output_tokens;
    output += usage.output_tokens;
  }
  return records.length ? { input_tokens: input, output_tokens: output, cost_usd: null } : null;
}

async function importOne(runDir, at) {
  const text = async (rel) => {
    try { return (await readFile(path.join(runDir, rel), 'utf8')).replace(/^\uFEFF/, ''); } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw new InputError(`cannot read ${path.join(runDir, rel)}: ${err.message}`);
    }
  };
  const json = async (rel) => {
    const t = await text(rel);
    check(t !== null, `${at}: ${rel} is missing`);
    try { return JSON.parse(t); } catch (err) { throw new InputError(`${at}: ${rel} is not valid JSON: ${err.message}`); }
  };
  check((await text('shadow-source.json')) === null || (await json('shadow-source.json')).kind !== 'repeat',
    `${at} is a repeat fork (shadow-fork --repeat): it measures audit-to-audit noise and is not paired as arm A or X; compare its findings with the source run's by hand`);
  // The exchange appends to the Phase 1 files; original/ holds them as the seats wrote them.
  const seatTexts = {};
  for (const s of SEATS) {
    seatTexts[s] = (await text(`phase1/original/${s}-findings.md`)) ?? (await text(`phase1/${s}-findings.md`));
    check(seatTexts[s] !== null, `${at}: phase1/${s}-findings.md is missing`);
  }
  const seats = Object.fromEntries(SEATS.map((s) => [s, parseSeatClaims(seatTexts[s], s, at)]));
  const findings = (await json('phase3/findings.json')).findings;
  check(Array.isArray(findings), `${at}: phase3/findings.json has no findings list`);
  const manifest = await json('manifest.json');
  check(MODES.includes(manifest.mode), `${at}: manifest.json has a missing or unknown mode`);
  check(manifest.status === 'completed', `${at}: manifest.json status is not completed`);
  if (manifest.hashes?.findings_json !== undefined) {
    const bytes = await readFile(path.join(runDir, 'phase3', 'findings.json'));
    check(createHash('sha256').update(bytes).digest('hex') === manifest.hashes.findings_json, `${at}: phase3/findings.json differs from the manifest findings hash`);
  }
  const arm = manifest.mode === 'none' ? 'A' : 'X';
  const byClaim = new Map();
  for (const f of findings) {
    check(FINAL_STATES.includes(f?.final_state), `${at}: finding ${f?.id} has an unknown final_state`);
    check(Array.isArray(f.origins) && f.origins.length > 0, `${at}: finding ${f.id} has no origins`);
    const peers = new Map();
    for (const p of Array.isArray(f.peer_responses ?? []) ? f.peer_responses ?? [] : [f.peer_responses]) {
      check(f.origins.includes(p?.claim) && RESPONSES.includes(p.response) && !peers.has(p.claim), `${at}: finding ${f.id} has an unknown or repeated peer_responses entry`);
      peers.set(p.claim, p.response);
    }
    for (const o of f.origins) {
      const m = /^([AB])(\d+)$/.exec(String(o));
      check(m, `${at}: finding ${f.id} has an origin ${o} that is not a seat claim`);
      const id = `${m[1]}:${Number(m[2])}`;
      check(!byClaim.has(id), `${at}: claim ${o} is in two findings`);
      byClaim.set(id, { finding: f, peer: peers.get(o) ?? 'unaddressed' });
    }
  }
  const claims = SEATS.flatMap((s) => seats[s]);
  check(new Set(claims.map((c) => c.id)).size === claims.length, `${at}: a Phase 1 file repeats a claim heading`);
  for (const c of claims) check(byClaim.has(c.id), `${at}: claim ${c.id.replace(':', '')} is in no finding`);
  for (const id of byClaim.keys()) check(claims.some((c) => c.id === id), `${at}: finding origin ${id.replace(':', '')} is not in Phase 1`);
  const decisions = claims.map((c) => {
    const { finding, peer } = byClaim.get(c.id);
    const audit = ['settled-refuted', 'dropped-speculative'].includes(finding.final_state) ? 'reject' : 'keep';
    const state = { audit, final_state: finding.final_state, finding: finding.id };
    if (arm === 'A') return { claim_id: c.id, ...state };
    return { claim_id: c.id, exchange: peer === 'conceded' ? 'agreed' : peer.startsWith('disputed') ? 'disputed' : 'none', ...state };
  });
  const digest = createHash('sha256').update(seatTexts.A).update('\0').update(seatTexts.B).digest('hex');
  const reviewers = Array.isArray(manifest.reviewers) ? manifest.reviewers : [];
  const auditor = (manifest.actors ?? []).find((a) => a?.role === 'auditor');
  const split = await Promise.all(reviewers.map((r) => stageUsage(runDir, r)));
  const metered = reviewers.length === 2 && split.every(Boolean);
  const modelOf = (entry) => entry.model_resolved ?? entry.model_requested;
  const calls = (i) => split.flatMap((c, seat) => (i < c.length ? [{ provider: reviewers[seat].provider, model: modelOf(reviewers[seat]), usage: c[i] }] : []));
  const auditUsage = auditor ? [{ provider: auditor.provider, model: modelOf(auditor), usage: auditor.usage }] : null;
  const model = typeof auditor?.model_resolved === 'string' && NAME.test(auditor.model_resolved) ? auditor.model_resolved : null;
  // Arm A is the auditor alone; arm X adds the exchange calls.
  const armUsage = auditUsage && (arm === 'A' || metered) ? sumUsage([...(arm === 'X' ? calls(1) : []), ...auditUsage]) : null;
  const phase1 = { target_digest: `sha256:${digest}`, seats, usage: metered ? sumUsage(calls(0)) : null };
  // Checked here, before importRuns writes any file.
  validateClaims(phase1, at);
  return {
    packet: manifest.hashes?.task_packet ?? null,
    phase1,
    arm,
    armDoc: { status: 'completed', model, target_digest: `sha256:${digest}`, usage: armUsage, decisions },
    todo: {
      person_confirmed: false, confirmed_by: null, kind: null, defects: [],
      note: 'Label every claim (false:<id>, extra:<id>, unresolved, or a defect id), set kind in plan.json, save as truth.json. Defects taken from these same claims make U recall 1 by construction: without planted or independently found defects, use kind clean and extra:<id> labels.',
      claims: claims.map((c) => ({ claim_id: c.id, label: null, title: c.title, severity: c.severity, final_state: byClaim.get(c.id).finding.final_state })),
    },
  };
}

export async function importRuns(runDirs, out, { repoRoot = REPO_ROOT } = {}) {
  const dest = path.resolve(out);
  const realDest = await realish(dest);
  check(!inside(realDest, await realish(repoRoot)), `--out ${dest} is inside the SkillArray repository; imported runs hold review targets and findings that may be private. Write it elsewhere`);
  const dirs = runDirs.map((d) => path.resolve(d));
  for (const dir of dirs) {
    const real = await realish(dir);
    check(!inside(realDest, real) && !inside(real, realDest), `--out ${dest} overlaps the run folder ${dir}; a run folder is only read`);
  }
  let present = [];
  try {
    present = await readdir(dest);
  } catch (err) {
    if (err.code !== 'ENOENT') throw new InputError(`cannot list ${dest}: ${err.message}`);
  }
  check(present.length === 0, `${dest} is not empty; import writes only a new or empty folder`);
  const common = dirs.length === 1 ? path.dirname(dirs[0]) : dirs.reduce((a, b) => {
    const pa = a.split(path.sep), pb = b.split(path.sep);
    let i = 0;
    while (i < pa.length && i < pb.length && pa[i].toLowerCase() === pb[i].toLowerCase()) i += 1;
    return pa.slice(0, i).join(path.sep);
  });
  const ids = new Set();
  // A full run and its lite fork share their Phase 1 files and task packet; together they are one case.
  const groups = new Map();
  for (const dir of dirs) {
    const id = path.relative(common, dir).split(path.sep).join('.').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '') || 'run';
    check(!ids.has(id.toLowerCase()), `two runs map to case ${id}`);
    ids.add(id.toLowerCase());
    const run = { id, dir, ...(await importOne(dir, dir)) };
    const key = `${run.phase1.target_digest} ${run.packet}`;
    const group = groups.get(key) ?? [];
    const twin = group.find((other) => other.arm === run.arm);
    check(!twin, `two ${run.arm === 'A' ? 'lite' : 'full'} runs share one Phase 1 pair: ${twin?.dir} and ${dir}; import one of them`);
    groups.set(key, [...group, run]);
  }
  const cases = [];
  const docs = [];
  for (const group of groups.values()) {
    const [main, other] = [...group].sort((a, b) => byText(b.arm, a.arm));
    // The labelling sheet of a pair shows neither arm's result, only which claims the arms decided differently.
    if (other) {
      const decided = group.map((run) => new Map(run.armDoc.decisions.map((d) => [d.claim_id, d.audit])));
      for (const claim of main.todo.claims) {
        delete claim.final_state;
        claim.differs = decided[0].get(claim.claim_id) !== decided[1].get(claim.claim_id);
      }
      main.todo.note = `Only claims with "differs": true need a label (false:<id>, extra:<id>, unresolved:<id> or a defect id). ${main.todo.note}`;
    }
    docs.push({ ...main, arms: group });
    cases.push({ case_id: main.id, family: main.id, split: 'historical', kind: 'unlabelled', trials: 1, source_run: main.dir, ...(other ? { lite_run: other.dir } : {}) });
  }
  const put = async (file, value) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, stable(value), { flag: 'wx' });
  };
  for (const d of docs) {
    const cell = path.join(dest, 'cases', d.id, 'trial-1');
    await put(path.join(cell, 'phase1.json'), d.phase1);
    for (const run of d.arms) await put(path.join(cell, `arm-${run.arm}.json`), run.armDoc);
    await put(path.join(cell, 'truth.todo.json'), d.todo);
  }
  const name = path.basename(dest).replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '') || 'import';
  await put(path.join(dest, 'plan.json'), { experiment_id: name, seed: 0, synthetic: false, imported: true, cases });
}

const HELP = {
  plan: 'Usage: node bench/evolution.mjs plan --suite pilot --seed N [--out <dir>]\nPrints a plan and an estimate of model calls; --out writes <dir>/plan.json. Makes no call.\n',
  demo: 'Usage: node bench/evolution.mjs demo --seed N --out <dir>\nWrites a synthetic experiment folder, then scores it like report.\n',
  report: 'Usage: node bench/evolution.mjs report --run <dir> [--out <dir>] [--json]\nValidates and scores; writes report.json and report.md (default: into the run folder).\n',
  import: 'Usage: node bench/evolution.mjs import --run-dir <review run> [--run-dir ...] --out <new dir>\nReads stored review runs (never changes them) into a new unlabelled experiment, then reports it. Makes no call.\n',
};
const FLAGS = { plan: ['suite', 'seed', 'out'], demo: ['seed', 'out'], report: ['run', 'out', 'json'], import: ['run-dir', 'out'] };
const REQUIRED = { plan: ['suite', 'seed'], demo: ['seed', 'out'], report: ['run'], import: ['run-dir', 'out'] };
const TOP_HELP = `${Object.values(HELP).join('\n')}\nExit codes: 0 ok, 1 invalid input, 2 usage error.\n`;

function parse(command, argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i].startsWith('--') ? argv[i].slice(2) : null;
    if (!FLAGS[command].includes(name)) throw new UsageError(`unknown argument ${argv[i]}`);
    if (name === 'json') { args.json = true; continue; }
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`--${name} requires a value`);
    if (name === 'run-dir') (args[name] ??= []).push(value);
    else args[name] = value;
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
  if (command === 'import') {
    await importRuns(args['run-dir'], args.out);
    return (await report({ run: args.out, flag: 'wx' })).markdown;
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
