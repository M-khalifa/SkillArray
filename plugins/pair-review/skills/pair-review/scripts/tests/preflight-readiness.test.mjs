import { test } from 'node:test';
import assert from 'node:assert/strict';

import { loadPolicy, obligationsFor } from '../preflight-policy.mjs';
import {
  INCOMPLETE,
  INSUFFICIENT,
  NO_GO,
  READY,
  STALE,
  STATES,
  UNKNOWN,
  checkValidity,
  headlineOf,
  normalizeState,
  reduceReadiness,
  renderHeadline,
  vendorLayoutLabel,
} from '../preflight-readiness.mjs';

const policy = loadPolicy();
const BINDING = { planDigest: 'p1', basisDigest: 'b1', evidenceDigest: 'e1', policyVersion: policy.policyVersion };
const EXPIRY = '2026-12-20T10:00:00.000Z';

const satisfiedFor = (planType, effects) =>
  obligationsFor({ planType, effects }, policy).map((o) => ({ id: o.id, state: 'SATISFIED' }));

// A fully satisfied change plan, two vendors, human writer.
function base(over = {}) {
  const effects = ['runs-in-production'];
  return {
    planType: 'change',
    policy,
    effects: { declared: effects },
    obligationStates: satisfiedFor('change', effects),
    findings: [],
    protocolFailures: [],
    openCandidates: [],
    questions: [],
    basisChanged: false,
    writer: { kind: 'human' },
    vendors: ['anthropic', 'openai'],
    binding: BINDING,
    evidenceExpiries: [EXPIRY],
    ...over,
  };
}

const withState = (input, id, state, extra = {}) => ({
  ...input,
  obligationStates: input.obligationStates.map((o) => (o.id === id ? { id, state, ...extra } : o)),
});
const kinds = (r) => r.reasons.map((x) => x.kind);

test('all satisfied gives READY FOR APPROVAL with label and valid-until line', () => {
  const r = reduceReadiness(base());
  assert.equal(r.headline, READY);
  assert.deepEqual(r.reasons, []);
  assert.equal(r.headlineLine, 'READY FOR APPROVAL - two vendors');
  assert.equal(r.validUntil, EXPIRY);
  assert.equal(renderHeadline(r, BINDING, new Date('2026-12-15T00:00:00Z')), `READY FOR APPROVAL - two vendors\nvalid until ${EXPIRY}`);
});

// One test per state.
const STATE_EXPECT = {
  SATISFIED: null,
  FAILED: NO_GO,
  MISSING: INSUFFICIENT,
  EXPIRED: INSUFFICIENT,
  MISMATCHED: INSUFFICIENT,
  CONTRADICTORY: INSUFFICIENT,
  PARTIAL: INSUFFICIENT,
  NOT_CHECKED: INSUFFICIENT,
  NOT_APPLICABLE: INSUFFICIENT, // no exclusion recorded here, so invalid
};
for (const state of STATES) {
  test(`state ${state} on one obligation`, () => {
    const r = reduceReadiness(withState(base(), 'blast-radius', state));
    const want = STATE_EXPECT[state];
    if (want === null) assert.equal(r.headline, READY);
    else {
      assert.equal(r.headline, want);
      assert.equal(r.reasons.length, 1);
      assert.equal(r.reasons[0].subject, 'blast-radius');
    }
    if (state === 'FAILED') assert.equal(r.reasons[0].kind, 'check failed: fix the plan');
    if (state === 'MISSING') assert.equal(r.reasons[0].kind, 'MISSING');
  });
}

test('NOT_APPLICABLE with a permitted exclusion is accepted', () => {
  const ex = { id: 'no-user-visible-impact', reason: 'batch job', evidence: 'ticket note', auditorVisible: true };
  const r = reduceReadiness(withState(base(), 'communication', 'NOT_APPLICABLE', { exclusion: ex }));
  assert.equal(r.headline, READY);
});

test('invalid exclusions give INSUFFICIENT EVIDENCE "invalid exclusion"', () => {
  const ok = { id: 'no-user-visible-impact', reason: 'batch job', evidence: 'ticket note', auditorVisible: true };
  const cases = [
    { ...ok, id: 'not-in-policy' },
    { ...ok, reason: '' },
    { ...ok, evidence: '' },
    { ...ok, auditorVisible: false },
  ];
  for (const ex of cases) {
    const r = reduceReadiness(withState(base(), 'communication', 'NOT_APPLICABLE', { exclusion: ex }));
    assert.equal(r.headline, INSUFFICIENT);
    assert.equal(r.reasons[0].kind, 'invalid exclusion');
  }
  // an exclusion for a different obligation
  const r = reduceReadiness(withState(base(), 'scope', 'NOT_APPLICABLE', { exclusion: ok }));
  assert.equal(r.reasons[0].kind, 'invalid exclusion');
});

test('unknown or malformed state is UNKNOWN, never SATISFIED', () => {
  for (const bad of ['satisfied', 'OK', '', null, undefined, 7, {}, ['SATISFIED']]) {
    assert.equal(normalizeState(bad), UNKNOWN);
    const r = reduceReadiness(withState(base(), 'scope', bad));
    assert.equal(r.headline, INSUFFICIENT);
    assert.equal(r.reasons[0].kind, UNKNOWN);
    assert.equal(r.obligations.find((o) => o.id === 'scope').state, UNKNOWN);
  }
});

test('an obligation with no final state is UNKNOWN; a second final state for one obligation is INCOMPLETE', () => {
  const input = base();
  const missing = { ...input, obligationStates: input.obligationStates.filter((o) => o.id !== 'scope') };
  assert.equal(reduceReadiness(missing).reasons[0].kind, UNKNOWN);
  const dup = { ...input, obligationStates: [...input.obligationStates, { id: 'scope', state: 'SATISFIED' }] };
  const r = reduceReadiness(dup);
  assert.equal(r.headline, INCOMPLETE);
  assert.equal(r.reasons[0].kind, 'duplicate final state');
});

test('confirmed defect with every obligation SATISFIED gives NO GO (the F1 case)', () => {
  const r = reduceReadiness(base({ findings: [{ id: 'F1', effect: 'defect', severity: 'HIGH' }] }));
  assert.equal(r.headline, NO_GO);
  assert.deepEqual(kinds(r), ['confirmed defect']);
});

test('finding without effect is INCOMPLETE', () => {
  for (const f of [{ id: 'F2' }, { id: 'F2', effect: 'nonsense' }, { id: 'F2', effect: null }]) {
    const r = reduceReadiness(base({ findings: [f] }));
    assert.equal(r.headline, INCOMPLETE);
    assert.deepEqual(kinds(r), ['finding without effect']);
  }
});

test('defect plus missing evidence: NO GO, both reasons listed', () => {
  const input = withState(base({ findings: [{ id: 'F1', effect: 'defect' }] }), 'scope', 'MISSING');
  const r = reduceReadiness(input);
  assert.equal(r.headline, NO_GO);
  assert.deepEqual(kinds(r).sort(), ['MISSING', 'confirmed defect']);
});

test('defect plus interrupted review: NO GO wins over INCOMPLETE', () => {
  const r = reduceReadiness(base({ findings: [{ id: 'F1', effect: 'defect' }], protocolFailures: ['phase 2 missing'] }));
  assert.equal(r.headline, NO_GO);
  assert.deepEqual(kinds(r).sort(), ['confirmed defect', 'protocol failure']);
});

test('evidence-gap finding gives INSUFFICIENT EVIDENCE', () => {
  const r = reduceReadiness(base({ findings: [{ id: 'F3', effect: 'evidence-gap' }] }));
  assert.equal(r.headline, INSUFFICIENT);
  assert.deepEqual(kinds(r), ['confirmed gap']);
});

test('sets-state must match the final state of its obligation', () => {
  const ok = withState(base({ findings: [{ id: 'F4', effect: 'sets-state', obligationId: 'scope', state: 'PARTIAL' }] }), 'scope', 'PARTIAL');
  const r = reduceReadiness(ok);
  assert.equal(r.headline, INSUFFICIENT);
  assert.deepEqual(kinds(r), ['PARTIAL']);
  for (const f of [
    { id: 'F4', effect: 'sets-state', obligationId: 'scope', state: 'FAILED' },
    { id: 'F4', effect: 'sets-state', obligationId: 'no-such-obligation', state: 'SATISFIED' },
  ]) {
    const bad = reduceReadiness(base({ findings: [f] }));
    assert.equal(bad.headline, INCOMPLETE);
    assert.deepEqual(kinds(bad), ['finding malformed']);
  }
});

test('editorial finding: no reason; HIGH or MEDIUM seat finding is listed as downgraded', () => {
  const findings = [
    { id: 'E1', effect: 'editorial', severity: 'HIGH', origin: 'seat' },
    { id: 'E2', effect: 'editorial', severity: 'medium' },
    { id: 'E3', effect: 'editorial', severity: 'LOW', origin: 'seat' },
    { id: 'E4', effect: 'editorial', severity: 'HIGH', origin: 'auditor' },
  ];
  const r = reduceReadiness(base({ findings }));
  assert.equal(r.headline, READY);
  assert.deepEqual(r.reasons, []);
  assert.deepEqual(r.downgraded.map((f) => f.id), ['E1', 'E2']);
});

test('every protocol failure is INCOMPLETE; a missing policy is a protocol failure', () => {
  const r = reduceReadiness(base({ protocolFailures: ['stage 1 missing', { text: 'secret screen skipped' }] }));
  assert.equal(r.headline, INCOMPLETE);
  assert.equal(r.reasons.length, 2);
  const noPolicy = reduceReadiness({ ...base(), policy: null, policyError: new Error('policy unreadable: x') });
  assert.equal(noPolicy.headline, INCOMPLETE);
  assert.match(noPolicy.reasons[0].detail, /policy unreadable/);
});

test('open candidate, open applicability question and changed basis give INSUFFICIENT EVIDENCE', () => {
  assert.deepEqual(kinds(reduceReadiness(base({ openCandidates: [{ id: 'C1' }] }))), ['open candidate']);
  const q = reduceReadiness(base({ questions: [{ id: 'ind-delete-2' }, { id: 'ind-x', answer: { reason: 'r', evidence: 'e' } }] }));
  assert.deepEqual(kinds(q), ['risk class unresolved']);
  assert.equal(q.reasons[0].subject, 'ind-delete-2');
  const b = reduceReadiness(base({ basisChanged: true }));
  assert.equal(b.headline, INSUFFICIENT);
  assert.deepEqual(kinds(b), ['basis changed']);
});

test('effect union drives obligations: declared + indicator + raised', () => {
  const input = base({
    effects: {
      declared: ['runs-in-production'],
      indicators: [{ effects: ['destructive'] }],
      raised: [{ effect: 'access-affecting', reason: 'LDAP change' }],
    },
  });
  const r = reduceReadiness(input);
  assert.deepEqual(r.effects, ['runs-in-production', 'destructive', 'access-affecting']);
  assert.equal(r.headline, INSUFFICIENT);
  const missing = r.reasons.map((x) => x.subject);
  assert.ok(missing.includes('rollback-failure') && missing.includes('break-glass-path-last-tested'));
  const full = { ...input, obligationStates: satisfiedFor('change', r.effects) };
  assert.equal(reduceReadiness(full).headline, READY);
});

test('an effect is removed only with a permitted exclusion; otherwise it stays and is reported', () => {
  const declared = ['runs-in-production', 'data-bearing'];
  const effectsAll = ['runs-in-production', 'data-bearing'];
  const good = { id: 'target-holds-no-data', reason: 'scratch', evidence: 'inv', auditorVisible: true };
  const removed = reduceReadiness(base({
    effects: { declared, removals: [{ effect: 'data-bearing', exclusion: good }] },
    obligationStates: satisfiedFor('change', ['runs-in-production']),
  }));
  assert.equal(removed.headline, READY);
  assert.deepEqual(removed.effects, ['runs-in-production']);
  const kept = reduceReadiness(base({
    effects: { declared, removals: [{ effect: 'data-bearing', exclusion: { ...good, evidence: '' } }] },
    obligationStates: satisfiedFor('change', effectsAll),
  }));
  assert.equal(kept.headline, INSUFFICIENT);
  assert.deepEqual(kinds(kept), ['invalid exclusion']);
  assert.deepEqual(kept.effects, effectsAll);
});

test('effect without a policy row and a raised effect without reason', () => {
  const r = reduceReadiness(base({ effects: { declared: ['runs-in-production', 'configuration-only'] } }));
  assert.equal(r.headline, INCOMPLETE);
  assert.deepEqual(kinds(r), ['effect without policy row']);
  const q = reduceReadiness(base({
    effects: { declared: ['runs-in-production'], raised: [{ effect: 'destructive' }] },
    obligationStates: satisfiedFor('change', ['runs-in-production', 'destructive']),
  }));
  assert.equal(q.headline, INSUFFICIENT);
  assert.deepEqual(kinds(q), ['raised effect without reason']);
});

test('section 4 example: critical-path timing FAILED gives NO GO naming the obligation', () => {
  const r = reduceReadiness(withState(base(), 'critical-path-timing', 'FAILED'));
  assert.equal(r.headline, NO_GO);
  assert.equal(r.reasons[0].subject, 'critical-path-timing');
});

test('advisory assurance and unattested AI authorship can never give READY', () => {
  const adv = reduceReadiness(base({ assurance: 'advisory' }));
  assert.equal(adv.headline, INSUFFICIENT);
  assert.equal(adv.assurance, 'advisory');
  for (const kind of ['unknown', 'mixed', undefined]) {
    const r = reduceReadiness(base({ writer: { kind } }));
    assert.notEqual(r.headline, READY);
    assert.deepEqual(kinds(r), ['writer authorship unattested']);
  }
  assert.equal(reduceReadiness(base({ writer: { kind: 'unknown', attested: true } })).headline, READY);
  assert.equal(reduceReadiness(base({ writer: { kind: 'ai', vendor: 'anthropic' } })).headline, READY);
});

test('vendor layout label', () => {
  assert.equal(vendorLayoutLabel({ vendors: ['anthropic', 'anthropic'], writer: { kind: 'ai', vendor: 'anthropic' } }), 'one vendor (writer same vendor)');
  assert.equal(vendorLayoutLabel({ vendors: ['anthropic'], writer: { kind: 'ai', vendor: 'openai' } }), 'one vendor (writer other vendor)');
  assert.equal(vendorLayoutLabel({ vendors: ['openai'], writer: { kind: 'human' } }), 'one vendor (writer human)');
  assert.equal(vendorLayoutLabel({ vendors: ['openai'], writer: { kind: 'unknown' } }), 'one vendor (writer unknown)');
  assert.equal(vendorLayoutLabel({ vendors: ['anthropic', 'openai'], writer: { kind: 'ai', vendor: 'anthropic' } }), 'two vendors');
  assert.equal(vendorLayoutLabel({ vendors: [] }), 'vendors unknown');
  const r = reduceReadiness(base({ vendors: ['anthropic', 'anthropic', 'anthropic'], writer: { kind: 'ai', vendor: 'anthropic' } }));
  assert.equal(r.headlineLine, 'READY FOR APPROVAL - one vendor (writer same vendor)');
  const nogo = reduceReadiness(base({ findings: [{ id: 'F1', effect: 'defect' }] }));
  assert.equal(nogo.headlineLine, 'NO GO - two vendors');
});

test('validity: READY shows valid-until; past expiry prints STALE in place of the headline', () => {
  const r = reduceReadiness(base({ evidenceExpiries: ['2026-12-25T00:00:00Z', EXPIRY, '2026-12-30T00:00:00Z'] }));
  assert.equal(r.validUntil, EXPIRY);
  const before = new Date('2026-12-20T09:59:59Z');
  assert.equal(checkValidity(r, BINDING, before).stale, false);
  const after = new Date('2026-12-20T10:00:00Z');
  const text = renderHeadline(r, BINDING, after);
  assert.ok(text.startsWith(STALE));
  assert.ok(!text.startsWith(READY));
  assert.match(text, /evidence expired/);
});

test('validity: any changed digest or policy version makes the result STALE', () => {
  const r = reduceReadiness(base());
  const now = new Date('2026-12-15T00:00:00Z');
  for (const k of Object.keys(BINDING)) {
    const text = renderHeadline(r, { ...BINDING, [k]: 'changed' }, now);
    assert.ok(text.startsWith(STALE), k);
    assert.match(text, new RegExp(`${k} changed`));
  }
  assert.equal(checkValidity(r, BINDING, now).stale, false);
});

test('validity: no expiry recorded still binds digests; bad expiry is reported; missing digest is INCOMPLETE', () => {
  const none = reduceReadiness(base({ evidenceExpiries: [] }));
  assert.equal(none.validUntil, null);
  assert.match(renderHeadline(none, BINDING), /valid until the plan, basis or evidence changes$/);
  const bad = reduceReadiness(base({ evidenceExpiries: ['not a date'] }));
  assert.deepEqual(kinds(bad), ['evidence expiry unreadable']);
  const nod = reduceReadiness(base({ binding: { ...BINDING, basisDigest: '' } }));
  assert.equal(nod.headline, INCOMPLETE);
  assert.deepEqual(kinds(nod), ['result binding incomplete']);
});

test('256-row precedence table', () => {
  // Eight independent reason sources; headline is the first of NO GO, INCOMPLETE, INSUFFICIENT, else READY.
  const sources = [
    { name: 'failed', headline: NO_GO, apply: (i) => withState(i, 'scope', 'FAILED') },
    { name: 'defect', headline: NO_GO, apply: (i) => ({ ...i, findings: [...i.findings, { id: 'D', effect: 'defect' }] }) },
    { name: 'protocol', headline: INCOMPLETE, apply: (i) => ({ ...i, protocolFailures: ['phase missing'] }) },
    { name: 'no-effect', headline: INCOMPLETE, apply: (i) => ({ ...i, findings: [...i.findings, { id: 'N' }] }) },
    { name: 'missing', headline: INSUFFICIENT, apply: (i) => withState(i, 'owners', 'MISSING') },
    { name: 'gap', headline: INSUFFICIENT, apply: (i) => ({ ...i, findings: [...i.findings, { id: 'G', effect: 'evidence-gap' }] }) },
    { name: 'candidate', headline: INSUFFICIENT, apply: (i) => ({ ...i, openCandidates: [{ id: 'C' }] }) },
    { name: 'basis', headline: INSUFFICIENT, apply: (i) => ({ ...i, basisChanged: true }) },
  ];
  assert.equal(sources.length, 8);
  let rows = 0;
  const counts = { [NO_GO]: 0, [INCOMPLETE]: 0, [INSUFFICIENT]: 0, [READY]: 0 };
  for (let mask = 0; mask < 256; mask += 1) {
    let input = base();
    const on = sources.filter((_, bit) => (mask >> bit) & 1);
    for (const s of on) input = s.apply(input);
    const heads = on.map((s) => s.headline);
    const want = [NO_GO, INCOMPLETE, INSUFFICIENT].find((h) => heads.includes(h)) ?? READY;
    const r = reduceReadiness(input);
    assert.equal(r.headline, want, `mask ${mask}`);
    assert.equal(headlineOf(r.reasons), want);
    assert.equal(r.reasons.length, on.length, `mask ${mask}: one reason per source`);
    counts[want] += 1;
    rows += 1;
  }
  assert.equal(rows, 256);
  assert.deepEqual(counts, { [NO_GO]: 192, [INCOMPLETE]: 48, [INSUFFICIENT]: 15, [READY]: 1 });
});
