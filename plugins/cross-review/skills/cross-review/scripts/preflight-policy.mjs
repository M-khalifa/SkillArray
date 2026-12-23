// Preflight effects, word table, indicators and the fixed versioned evidence policy (design v4 section 3).
// Pure functions; the only I/O is loading the policy data file.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_POLICY_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'references',
  'preflight-policy.json',
);

export const EFFECTS = Object.freeze([
  'runs-in-production',
  'data-bearing',
  'destructive',
  'irreversible',
  'destination-dependent',
  'replication-dependent',
  'service-affecting',
  'access-affecting',
  'recovery',
]);

export const PLAN_TYPES = Object.freeze(['implementation', 'change']);

// One shared word table: plan type and declared effects per word.
export const WORDS = Object.freeze({
  implementation: { planType: 'implementation', effects: [] },
  change: { planType: 'change', effects: ['runs-in-production'] },
  migration: {
    planType: 'change',
    effects: ['runs-in-production', 'data-bearing', 'destination-dependent'],
    conditionalEffects: { syncsData: ['replication-dependent'] },
  },
  recovery: { planType: 'change', effects: ['runs-in-production', 'data-bearing', 'recovery'] },
  recheck: { planType: null, effects: null, fromEarlierRun: true },
});

export class PolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PolicyError';
  }
}

export function declaredEffectsForWord(word, options = {}) {
  const entry = Object.hasOwn(WORDS, word) ? WORDS[word] : null;
  if (!entry) throw new PolicyError(`unknown preflight word: ${String(word)}`);
  if (entry.fromEarlierRun) return { planType: null, effects: null, fromEarlierRun: true };
  const effects = [...entry.effects];
  for (const [flag, extra] of Object.entries(entry.conditionalEffects ?? {})) {
    if (options[flag] === true) for (const e of extra) if (!effects.includes(e)) effects.push(e);
  }
  return { planType: entry.planType, effects, fromEarlierRun: false };
}

const sortKeys = (value) => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortKeys(value[k])]));
  }
  return value;
};

export const canonicalJson = (value) => JSON.stringify(sortKeys(value));

export const sha256Hex = (text) => createHash('sha256').update(text).digest('hex');

const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';

function validatePolicyShape(data) {
  const fail = (m) => {
    throw new PolicyError(`policy unreadable: ${m}`);
  };
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('not an object');
  if (!isNonEmptyString(data.policyVersion)) fail('policyVersion missing');
  if (!Array.isArray(data.effects) || data.effects.some((e) => !EFFECTS.includes(e))) fail('effects invalid');
  if (!Array.isArray(data.rows) || data.rows.length === 0) fail('rows missing');
  const ids = new Set();
  for (const row of data.rows) {
    if (!isNonEmptyString(row?.id) || !row.appliesTo || typeof row.appliesTo !== 'object') fail('row malformed');
    const a = row.appliesTo;
    if (!(a.always === true || a.planType || Array.isArray(a.effectsAny))) fail(`row ${row.id} has no applies-to rule`);
    if (Array.isArray(a.effectsAny) && a.effectsAny.some((e) => !EFFECTS.includes(e))) fail(`row ${row.id} names an unknown effect`);
    if (!Array.isArray(row.obligations) || row.obligations.length === 0) fail(`row ${row.id} has no obligations`);
    for (const o of row.obligations) {
      if (!isNonEmptyString(o?.id)) fail(`row ${row.id} has an obligation without id`);
      if (ids.has(o.id)) fail(`duplicate obligation id ${o.id}`);
      ids.add(o.id);
      for (const x of o.exclusions ?? []) {
        if (!isNonEmptyString(x?.id) || typeof x.requiresEvidence !== 'boolean') fail(`obligation ${o.id} exclusion malformed`);
      }
    }
  }
  const ex = data.effectExclusions ?? {};
  for (const [effect, list] of Object.entries(ex)) {
    if (!EFFECTS.includes(effect) || !Array.isArray(list)) fail('effectExclusions malformed');
    for (const x of list) {
      if (!isNonEmptyString(x?.id) || typeof x.requiresEvidence !== 'boolean') fail('effectExclusions malformed');
      if (x.requiresEvidence !== true) fail(`effect exclusion ${x.id} must require evidence: every effect removal does`);
    }
  }
  for (const effect of data.effects) {
    if (!data.rows.some((r) => r.appliesTo.effectsAny?.includes(effect))) fail(`effect ${effect} has no policy row`);
  }
}

export function parsePolicy(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new PolicyError(`policy unreadable: ${err.message}`);
  }
  validatePolicyShape(data);
  const digest = sha256Hex(canonicalJson(data));
  return Object.freeze({ ...data, policyDigest: digest });
}

export function loadPolicy(file = DEFAULT_POLICY_FILE) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new PolicyError(`policy unreadable: ${err.message}`);
  }
  return parsePolicy(text);
}

export function rowApplies(row, { planType, effects }) {
  const a = row.appliesTo;
  if (a.always === true) return true;
  if (a.planType) return a.planType === planType;
  if (Array.isArray(a.effectsAny)) return a.effectsAny.some((e) => effects.includes(e));
  return false;
}

// Obligations for a plan type and effective effects, each with its row id; ids are unique.
export function obligationsFor({ planType, effects }, policy) {
  const out = [];
  for (const row of policy.rows) {
    if (!rowApplies(row, { planType, effects })) continue;
    for (const o of row.obligations) {
      if ((o.skipWhenEffects ?? []).some((e) => effects.includes(e))) continue;
      if (Array.isArray(o.onlyWithEffects) && !o.onlyWithEffects.some((e) => effects.includes(e))) continue;
      out.push({ id: o.id, row: row.id, exclusions: o.exclusions ?? [] });
    }
  }
  return out;
}

// An exclusion is valid only when the policy permits it for this item, with a reason, evidence where asked, and auditor visibility.
export function validateExclusion(permitted, exclusion, { alwaysEvidence = false } = {}) {
  if (!exclusion || typeof exclusion !== 'object') return { valid: false, why: 'no exclusion recorded' };
  const rule = (permitted ?? []).find((x) => x.id === exclusion.id);
  if (!rule) return { valid: false, why: `exclusion ${String(exclusion.id)} is not permitted by the policy` };
  if (!isNonEmptyString(exclusion.reason)) return { valid: false, why: 'exclusion has no reason' };
  const ev = exclusion.evidence;
  const hasEvidence = isNonEmptyString(ev) || (ev && typeof ev === 'object' && Object.keys(ev).length > 0);
  if ((rule.requiresEvidence || alwaysEvidence) && !hasEvidence) return { valid: false, why: 'exclusion needs evidence' };
  if (exclusion.auditorVisible !== true) return { valid: false, why: 'exclusion is not visible to the auditor' };
  return { valid: true, why: null };
}

export const validExclusion = (obligation, exclusion) => validateExclusion(obligation.exclusions, exclusion).valid;

const INDICATOR_RULES = Object.freeze([
  { id: 'delete', test: /\b(delete|drop|purge|wipe|destroy|truncate|overwrite)\b/i, effects: ['destructive'] },
  { id: 'move', test: /\b(move|relocate)\b/i, effects: ['destination-dependent'] },
  { id: 'cut-over', test: /\bcut[\s-]?over\b/i, effects: ['destination-dependent'] },
  { id: 're-point-writes', test: /\bre-?point(ing)?\b/i, effects: ['data-bearing', 'destination-dependent'] },
  { id: 'change-retention', test: /\bretention\b/i, effects: ['destructive'] },
  { id: 'change-replication', test: /\breplicat\w*/i, effects: ['replication-dependent'] },
  {
    id: 'deploy-to-production',
    test: /\bdeploy\w*\b[^.\n]*\bprod(uction)?\b|\bprod(uction)?\b[^.\n]*\bdeploy\w*\b/i,
    effects: ['runs-in-production'],
  },
]);

// Steps are strings or { text, systems?: string[], targetHoldsData?: boolean }; each hit opens one question.
export function detectIndicators(steps) {
  const found = [];
  const systems = new Set();
  steps.forEach((step, i) => {
    const text = typeof step === 'string' ? step : String(step?.text ?? '');
    const n = i + 1;
    for (const rule of INDICATOR_RULES) {
      if (rule.test.test(text)) {
        found.push({ id: `ind-${rule.id}-${n}`, indicator: rule.id, step: n, effects: [...rule.effects] });
      }
    }
    if (typeof step === 'object' && step?.targetHoldsData === true) {
      found.push({ id: `ind-target-holds-data-${n}`, indicator: 'target-holds-data', step: n, effects: ['data-bearing'] });
    }
    for (const s of (typeof step === 'object' && Array.isArray(step?.systems)) ? step.systems : []) systems.add(String(s));
  });
  if (systems.size > 1) {
    found.push({ id: 'ind-multiple-systems', indicator: 'multiple-systems', step: null, effects: [] });
  }
  return found.map((f) => ({
    ...f,
    question: `Indicator "${f.indicator}"${f.step ? ` in step ${f.step}` : ''}: does it add ${f.effects.join(', ') || 'a cross-system ordering obligation'}? Answer with a reason and evidence.`,
  }));
}

// A question is closed only by an answer that carries both reason and evidence; a conditional one also needs applies as an explicit boolean.
export function isQuestionOpen(q) {
  const a = q?.answer;
  if (q?.conditional === true && typeof a?.applies !== 'boolean') return true;
  return !(a && isNonEmptyString(a.reason) && (isNonEmptyString(a.evidence) || (a.evidence && typeof a.evidence === 'object' && Object.keys(a.evidence).length > 0)));
}

// plan-check.mjs indicator ids and the effects each one opens; an id not listed opens a question with no effect.
const PLAN_CHECK_INDICATOR_EFFECTS = Object.freeze({
  'delete-or-overwrite': ['destructive'],
  move: ['destination-dependent'],
  cutover: ['destination-dependent'],
  'repoint-writes': ['data-bearing', 'destination-dependent'],
  retention: ['destructive'],
  replication: ['replication-dependent'],
  'deploy-production': ['runs-in-production'],
  'holds-data': ['data-bearing'],
  'multi-system': [],
});

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/**
 * Questions that must be answered before READY: { id, indicator, step, effects, conditional, question } (no answer yet).
 * A structured plan (planCheckJson.structured true) uses plan-check's indicators; any other plan is scanned line by line.
 * word "migration" adds the mandatory sync question (conditional: its effect replication-dependent applies only when answered applies: true).
 * The caller sets question.answer = { reason, evidence, applies? }; the reducer treats a question without reason and evidence as open.
 */
export function indicatorQuestions(planText, planCheckJson = null, { word = null } = {}) {
  let found;
  if (planCheckJson?.structured === true && Array.isArray(planCheckJson.indicators)) {
    found = planCheckJson.indicators.map((i) => ({
      id: `ind-${slug(i.id)}-${i.step ?? 'plan'}`, indicator: String(i.id), step: i.step ?? null,
      effects: [...(PLAN_CHECK_INDICATOR_EFFECTS[i.id] ?? [])], question: String(i.question ?? `Indicator ${i.id}: answer with a reason and evidence.`),
    }));
  } else {
    found = detectIndicators(String(planText ?? '').split(/\r?\n/).filter((l) => l.trim() !== ''));
  }
  const seen = new Set();
  const out = [];
  for (const q of found) {
    if (seen.has(q.id)) continue;
    seen.add(q.id);
    out.push({ ...q, conditional: false });
  }
  if (word === 'migration') {
    out.push({
      id: 'ind-migration-sync', indicator: 'migration-sync', step: null, effects: ['replication-dependent'], conditional: true,
      question: 'Is data synced or replicated while the migration runs? Answer applies: true or false, with a reason and evidence.',
    });
  }
  return out;
}

// The effects a question contributes: none for a conditional question until it is answered applies: true.
export function questionEffects(q) {
  if (q?.conditional === true && q?.answer?.applies !== true) return [];
  return [...(q?.effects ?? [])];
}

/**
 * Obligation states plan-check's timing table forces: [{ id: 'critical-path-timing', state, source, detail }].
 * A failed rule gives FAILED, an incomplete table gives UNKNOWN, a passing or not-applicable table gives none.
 * Pass the result as the reducer's derivedStates: it can only lower an auditor state (FAILED always wins).
 */
export function timingToObligations(planCheckJson) {
  const t = planCheckJson?.timing;
  if (!t || t.applicable !== true) return [];
  const id = 'critical-path-timing';
  if (t.status === 'fail' || t.criticalPathTiming === 'FAILED') {
    return [{ id, state: 'FAILED', source: 'plan-check', detail: 'a timing rule does not hold' }];
  }
  if (t.status === 'pass' && (t.missing ?? []).length === 0) return [];
  return [{ id, state: 'UNKNOWN', source: 'plan-check', detail: (t.missing ?? []).slice(0, 5).join('; ') || 'the timing table is incomplete' }];
}

// Effective effects are the union of declared, indicator-derived and raised effects; a removal needs a permitted exclusion.
export function resolveEffects({ declared = [], indicators = [], raised = [], removals = [] }, policy) {
  const known = new Set(policy.effects);
  const set = new Set();
  const issues = [];
  const add = (effect, source) => {
    if (!known.has(effect)) {
      issues.push({ kind: 'effect-without-row', effect: String(effect), source });
      return;
    }
    set.add(effect);
  };
  for (const e of declared) add(e, 'declared');
  for (const ind of indicators) for (const e of ind.effects ?? []) add(e, 'indicator');
  for (const r of raised) {
    add(r?.effect, 'raised');
    if (known.has(r?.effect) && !isNonEmptyString(r.reason)) issues.push({ kind: 'raised-without-reason', effect: r.effect, source: 'raised' });
  }
  const rejectedRemovals = [];
  for (const rem of removals) {
    const res = validateExclusion(policy.effectExclusions?.[rem?.effect], rem?.exclusion, { alwaysEvidence: true });
    if (res.valid) set.delete(rem.effect);
    else rejectedRemovals.push({ effect: rem?.effect, why: res.why });
  }
  return { effects: EFFECTS.filter((e) => set.has(e)), issues, rejectedRemovals };
}
