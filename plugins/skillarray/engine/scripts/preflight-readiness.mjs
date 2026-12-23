// Preflight evidence states, finding effects, the readiness reducer, headline label and validity (design v4 sections 5-8).
// Pure functions; no file or process I/O.
import {
  isQuestionOpen,
  loadPolicy,
  obligationsFor,
  PolicyError,
  questionEffects,
  resolveEffects,
  validateExclusion,
} from './preflight-policy.mjs';

export const STATES = Object.freeze([
  'SATISFIED',
  'FAILED',
  'MISSING',
  'EXPIRED',
  'MISMATCHED',
  'CONTRADICTORY',
  'PARTIAL',
  'NOT_CHECKED',
  'NOT_APPLICABLE',
]);
export const UNKNOWN = 'UNKNOWN';
export const FINDING_EFFECTS = Object.freeze(['sets-state', 'defect', 'evidence-gap', 'editorial']);

export const NO_GO = 'NO GO';
export const INCOMPLETE = 'INCOMPLETE';
export const INSUFFICIENT = 'INSUFFICIENT EVIDENCE';
export const READY = 'READY FOR APPROVAL';
export const STALE = 'STALE';
const PRECEDENCE = [NO_GO, INCOMPLETE, INSUFFICIENT];

export const normalizeState = (s) => (typeof s === 'string' && STATES.includes(s) ? s : UNKNOWN);

const reason = (headline, kind, subject, detail) => ({ headline, kind, subject: subject ?? null, detail: detail ?? null });
const nogo = (kind, subject, detail) => reason(NO_GO, kind, subject, detail);
const incomplete = (kind, subject, detail) => reason(INCOMPLETE, kind, subject, detail);
const insufficient = (kind, subject, detail) => reason(INSUFFICIENT, kind, subject, detail);

export function headlineOf(reasons) {
  for (const h of PRECEDENCE) if (reasons.some((r) => r.headline === h)) return h;
  return READY;
}

const vendorWord = (n) => ({ 1: 'one', 2: 'two', 3: 'three' }[n] ?? String(n));

// Layout label next to every headline, e.g. "one vendor (writer same vendor)" or "two vendors".
export function vendorLayoutLabel({ vendors = [], writer = {} } = {}) {
  const set = new Set(vendors.filter((v) => typeof v === 'string' && v !== ''));
  const n = set.size;
  if (n === 0) return 'vendors unknown';
  if (n > 1) return `${vendorWord(n)} vendors`;
  let w;
  if (writer.kind === 'human') w = 'writer human';
  else if (writer.kind === 'ai' && typeof writer.vendor === 'string' && writer.vendor !== '') {
    w = set.has(writer.vendor) ? 'writer same vendor' : 'writer other vendor';
  } else w = 'writer unknown';
  return `one vendor (${w})`;
}

const isDigest = (v) => typeof v === 'string' && v.trim() !== '';
const BINDING_KEYS = ['planDigest', 'basisDigest', 'evidenceDigest', 'policyVersion'];

// Earliest evidence expiry (ms epoch) or null; unreadable values are reported, never ignored.
function earliestExpiry(expiries) {
  let min = null;
  const bad = [];
  for (const e of expiries ?? []) {
    const t = e instanceof Date ? e.getTime() : Date.parse(e);
    if (Number.isNaN(t)) bad.push(String(e));
    else if (min === null || t < min) min = t;
  }
  return { min, bad };
}

// One entry per obligation id. A repeated id is a protocol failure, and a FAILED entry among the repeats is the one kept.
function finalStates(entries, reasons) {
  const list = Array.isArray(entries) ? entries : Object.entries(entries ?? {}).map(([id, v]) => ({ id, ...(typeof v === 'string' ? { state: v } : v) }));
  const all = new Map();
  for (const e of list) {
    if (!all.has(e?.id)) all.set(e?.id, []);
    all.get(e?.id).push(e);
  }
  const map = new Map();
  for (const [id, group] of all) {
    if (group.length > 1) reasons.push(incomplete('duplicate final state', id));
    map.set(id, group.find((e) => e?.state === 'FAILED') ?? group[0]);
  }
  return map;
}

// plan-check's derived states only lower an auditor state: FAILED always wins, UNKNOWN replaces a pass.
function applyDerived(finals, derived) {
  for (const d of Array.isArray(derived) ? derived : []) {
    const cur = finals.get(d?.id);
    if (d?.state === 'FAILED') finals.set(d.id, { id: d.id, state: 'FAILED' });
    else if (d?.state === UNKNOWN && (cur === undefined || ['SATISFIED', 'NOT_APPLICABLE'].includes(cur.state))) finals.set(d.id, { id: d.id, state: UNKNOWN });
  }
}

/**
 * Section 7 reducer. input:
 *  planType, policy (loaded) or policyError, effects {declared, indicators, raised, removals},
 *  obligationStates [{id, state, exclusion?}], findings [{id, effect, obligationId?, state?, severity?, origin?}],
 *  protocolFailures [string|{text}], openCandidates [], unverifiedClaims [id], unresolvedGaps [id] (each an INSUFFICIENT EVIDENCE reason), complete (false without a protocol failure is INCOMPLETE), basisChanged,
 *  questions: indicatorQuestions() output with answers set [{id, effects, conditional?, answer?: {reason, evidence, applies?}}]:
 *    an unanswered one is INSUFFICIENT EVIDENCE "risk class unresolved"; its effects join the effect union
 *    (a conditional one only when answer.applies is true),
 *  derivedStates: timingToObligations() output [{id, state}]: FAILED always wins, UNKNOWN lowers a pass,
 *  assurance 'advisory'|'full', writer {kind:'human'|'ai'|'mixed'|'unknown', vendor?, attested?},
 *  vendors [], binding {planDigest, basisDigest, evidenceDigest, policyVersion}, evidenceExpiries [].
 */
export function reduceReadiness(input) {
  const reasons = [];
  const downgraded = [];
  let policy = input.policy ?? null;
  if (!policy) {
    reasons.push(incomplete('protocol failure', null, input.policyError ? String(input.policyError.message ?? input.policyError) : 'policy unreadable'));
  }
  for (const p of input.protocolFailures ?? []) {
    reasons.push(incomplete('protocol failure', null, typeof p === 'string' ? p : String(p?.text ?? p?.kind ?? 'protocol failure')));
  }

  if (input.complete === false && (input.protocolFailures ?? []).length === 0) reasons.push(incomplete('protocol failure', null, 'the audit is not marked complete'));

  let effects = [];
  let obligations = [];
  const states = [];
  if (policy) {
    const resolved = resolveEffects(
      {
        declared: input.effects?.declared,
        indicators: [...(input.effects?.indicators ?? []), { effects: (input.questions ?? []).flatMap((q) => questionEffects(q)) }],
        raised: input.effects?.raised,
        removals: input.effects?.removals,
      },
      policy,
    );
    effects = resolved.effects;
    for (const i of resolved.issues) {
      if (i.kind === 'effect-without-row') reasons.push(incomplete('effect without policy row', i.effect));
      else reasons.push(insufficient('raised effect without reason', i.effect));
    }
    for (const r of resolved.rejectedRemovals) reasons.push(insufficient('invalid exclusion', r.effect, r.why));

    obligations = obligationsFor({ planType: input.planType, effects }, policy);
    const finals = finalStates(input.obligationStates, reasons);
    applyDerived(finals, input.derivedStates);
    const policyIds = new Set(obligations.map((o) => o.id));
    // Every obligation with a final state counts, also one the policy does not list: a FAILED extra is still a failed check.
    const judged = [...obligations, ...[...finals.keys()].filter((id) => !policyIds.has(id)).map((id) => ({ id, exclusions: [], extra: true }))];
    for (const o of judged) {
      const entry = finals.get(o.id);
      const s = normalizeState(entry?.state);
      states.push({ id: o.id, state: s, ...(o.extra ? { extra: true } : {}) });
      if (s === 'FAILED') reasons.push(nogo('check failed: fix the plan', o.id));
      else if (s === 'NOT_APPLICABLE') {
        const v = validateExclusion(o.exclusions, entry?.exclusion);
        if (!v.valid) reasons.push(insufficient('invalid exclusion', o.id, v.why));
      } else if (s !== 'SATISFIED') reasons.push(insufficient(s, o.id));
    }
  }

  const stateById = new Map(states.map((s) => [s.id, s.state]));
  for (const f of input.findings ?? []) {
    const eff = f?.effect;
    if (eff === 'defect') reasons.push(nogo('confirmed defect', f.id));
    else if (eff === 'evidence-gap') reasons.push(insufficient('confirmed gap', f.id));
    else if (eff === 'sets-state') {
      if (!stateById.has(f.obligationId) || stateById.get(f.obligationId) !== f.state) {
        reasons.push(incomplete('finding malformed', f.id, 'sets-state does not match the final state'));
      }
    } else if (eff === 'editorial') {
      if (['HIGH', 'MEDIUM'].includes(String(f.severity).toUpperCase()) && (f.origin ?? 'seat') === 'seat') downgraded.push(f);
    } else reasons.push(incomplete('finding without effect', f?.id));
  }

  for (const c of input.openCandidates ?? []) reasons.push(insufficient('open candidate', c?.id ?? String(c)));
  for (const id of input.unverifiedClaims ?? []) reasons.push(insufficient('unverified claim', String(id)));
  for (const id of input.unresolvedGaps ?? []) reasons.push(insufficient('confirmed gap', String(id)));
  for (const q of input.questions ?? []) if (isQuestionOpen(q)) reasons.push(insufficient('risk class unresolved', q?.id ?? String(q)));
  if (input.basisChanged) reasons.push(insufficient('basis changed', null));

  const writer = input.writer ?? {};
  if (writer.kind !== 'human' && writer.kind !== 'ai' && writer.attested !== true) {
    reasons.push(insufficient('writer authorship unattested', null, 'mixed or unknown AI authorship needs a human attestation'));
  }
  if (input.assurance === 'advisory') reasons.push(insufficient('advisory assurance', null, 'advisory review can never give READY'));

  const binding = {};
  for (const k of BINDING_KEYS) {
    const v = input.binding?.[k];
    if (!isDigest(v)) reasons.push(incomplete('result binding incomplete', k));
    binding[k] = isDigest(v) ? v : null;
  }
  const { min, bad } = earliestExpiry(input.evidenceExpiries);
  for (const b of bad) reasons.push(insufficient('evidence expiry unreadable', null, b));
  const validUntil = min === null ? null : new Date(min).toISOString();

  const headline = headlineOf(reasons);
  const layout = vendorLayoutLabel({ vendors: input.vendors, writer });
  return {
    headline,
    layout,
    headlineLine: `${headline} - ${layout}`,
    reasons,
    downgraded,
    effects,
    obligations: states,
    assurance: input.assurance === 'advisory' ? 'advisory' : 'full',
    binding,
    validUntil,
  };
}

// Section 7 validity: a result is bound to four values and to the earliest evidence expiry.
export function checkValidity(result, current, now = new Date()) {
  const causes = [];
  for (const k of BINDING_KEYS) {
    if (result.binding?.[k] == null || current?.[k] !== result.binding[k]) causes.push(`${k} changed`);
  }
  if (result.validUntil != null) {
    const t = Date.parse(result.validUntil);
    const n = now instanceof Date ? now.getTime() : Date.parse(now);
    if (Number.isNaN(t) || Number.isNaN(n) || n >= t) causes.push('evidence expired');
  }
  return { stale: causes.length > 0, causes };
}

// The text shown to the reader: STALE replaces the headline; READY always carries a validity line.
export function renderHeadline(result, current, now = new Date()) {
  const v = checkValidity(result, current, now);
  if (v.stale) return `${STALE} - ${v.causes.join('; ')}; run /preflight recheck`;
  if (result.headline !== READY) return result.headlineLine;
  const until = result.validUntil ?? 'the plan, basis or evidence changes';
  return `${result.headlineLine}\nvalid until ${until}`;
}

export { loadPolicy, PolicyError };
