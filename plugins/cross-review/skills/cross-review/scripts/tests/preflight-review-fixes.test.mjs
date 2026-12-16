import { test } from 'node:test';
import assert from 'node:assert/strict';

import { indicatorQuestions, isQuestionOpen, loadPolicy, obligationsFor, parsePolicy, questionEffects, resolveEffects, timingToObligations } from '../preflight-policy.mjs';
import { INCOMPLETE, INSUFFICIENT, NO_GO, READY, reduceReadiness, renderHeadline } from '../preflight-readiness.mjs';

const policy = loadPolicy();
const BINDING = { planDigest: 'p1', basisDigest: 'b1', evidenceDigest: 'e1', policyVersion: policy.policyVersion };
const satisfied = (planType, effects) => obligationsFor({ planType, effects }, policy).map((o) => ({ id: o.id, state: 'SATISFIED' }));

function base(over = {}) {
  return {
    planType: 'change', policy, effects: { declared: ['runs-in-production'] }, obligationStates: satisfied('change', ['runs-in-production']),
    findings: [], protocolFailures: [], openCandidates: [], questions: [], basisChanged: false, writer: { kind: 'human' },
    vendors: ['anthropic', 'openai'], binding: BINDING, evidenceExpiries: [], ...over,
  };
}
const kinds = (r) => r.reasons.map((x) => x.kind);

test('#9 an obligation outside the policy list with a FAILED state counts', () => {
  const r = reduceReadiness(base({ obligationStates: [...base().obligationStates, { id: 'packet-extra', state: 'FAILED' }] }));
  assert.equal(r.headline, NO_GO);
  assert.deepEqual(r.reasons.map((x) => [x.kind, x.subject]), [['check failed: fix the plan', 'packet-extra']]);
  assert.equal(r.obligations.find((o) => o.id === 'packet-extra').extra, true);
  const open = reduceReadiness(base({ obligationStates: [...base().obligationStates, { id: 'packet-extra', state: 'MISSING' }] }));
  assert.equal(open.headline, INSUFFICIENT);
  const ok = reduceReadiness(base({ obligationStates: [...base().obligationStates, { id: 'packet-extra', state: 'SATISFIED' }] }));
  assert.equal(ok.headline, READY);
});

test('#9 repeated entries for one obligation: FAILED wins wherever it sits, and the repeat is a protocol failure', () => {
  const states = base().obligationStates;
  for (const dup of [[...states, { id: 'scope', state: 'FAILED' }], [{ id: 'scope', state: 'FAILED' }, ...states]]) {
    const r = reduceReadiness(base({ obligationStates: dup }));
    assert.equal(r.headline, NO_GO);
    assert.deepEqual(kinds(r).sort(), ['check failed: fix the plan', 'duplicate final state']);
  }
});

test('#9 a valid defect stays NO GO next to a malformed finding', () => {
  const r = reduceReadiness(base({ findings: [{ id: 'F1', effect: 'defect' }, { id: 'F2' }] }));
  assert.equal(r.headline, NO_GO);
  assert.deepEqual(kinds(r).sort(), ['confirmed defect', 'finding without effect']);
});

test('#10 recovery cannot be removed without evidence; every effect removal needs it', () => {
  const claim = { id: 'not-a-recovery-runbook', reason: 'claimed', auditorVisible: true };
  const r = reduceReadiness(base({ effects: { declared: ['runs-in-production', 'recovery'], removals: [{ effect: 'recovery', exclusion: claim }] }, obligationStates: satisfied('change', ['runs-in-production', 'recovery']) }));
  assert.equal(r.headline, INSUFFICIENT);
  assert.deepEqual(kinds(r), ['invalid exclusion']);
  assert.ok(r.effects.includes('recovery'));
  const withEvidence = resolveEffects({ declared: ['recovery'], removals: [{ effect: 'recovery', exclusion: { ...claim, evidence: 'runbook index' } }] }, policy);
  assert.deepEqual(withEvidence.effects, []);
  const loose = { ...policy, effectExclusions: { recovery: [{ id: 'x', requiresEvidence: false }] } };
  const res = resolveEffects({ declared: ['recovery'], removals: [{ effect: 'recovery', exclusion: { id: 'x', reason: 'r', auditorVisible: true } }] }, loose);
  assert.deepEqual(res.effects, ['recovery']);
});

test('#10 a policy whose effect exclusion does not require evidence is refused', () => {
  const doc = JSON.parse(JSON.stringify(policy));
  delete doc.policyDigest;
  doc.effectExclusions.recovery[0].requiresEvidence = false;
  assert.throws(() => parsePolicy(JSON.stringify(doc)), /must require evidence/);
  for (const list of Object.values(policy.effectExclusions)) for (const x of list) assert.equal(x.requiresEvidence, true);
});

test('#11 indicatorQuestions: structured plan-check indicators, free text, and the migration sync question', () => {
  const structured = { structured: true, indicators: [{ id: 'delete-or-overwrite', step: '2', question: 'Step 2: delete?' }, { id: 'delete-or-overwrite', step: '2', question: 'again' }, { id: 'multi-system', step: null, question: 'Order?' }, { id: 'holds-data', step: '3', question: 'Data?' }] };
  const q = indicatorQuestions('ignored', structured);
  assert.deepEqual(q.map((x) => x.id), ['ind-delete-or-overwrite-2', 'ind-multi-system-plan', 'ind-holds-data-3']);
  assert.deepEqual(q[0].effects, ['destructive']);
  assert.deepEqual(q[1].effects, []);
  assert.equal(q[0].question, 'Step 2: delete?');
  const free = indicatorQuestions('Drop the old LUN\nRead the dashboard', { structured: false, indicators: [] });
  assert.equal(free.length, 1);
  assert.deepEqual(free[0].effects, ['destructive']);
  assert.deepEqual(indicatorQuestions('Read the dashboard', null), []);
  const mig = indicatorQuestions('Read the dashboard', null, { word: 'migration' });
  assert.deepEqual(mig.map((x) => x.id), ['ind-migration-sync']);
  assert.equal(mig[0].conditional, true);
  assert.deepEqual(questionEffects(mig[0]), []);
  assert.deepEqual(questionEffects({ ...mig[0], answer: { applies: true, reason: 'r', evidence: 'e' } }), ['replication-dependent']);
  assert.deepEqual(questionEffects({ ...mig[0], answer: { applies: false, reason: 'r', evidence: 'e' } }), []);
});

test('result F10: a conditional question without an explicit boolean applies stays open and adds no effect', () => {
  const [sync] = indicatorQuestions('Read the dashboard', null, { word: 'migration' });
  const noApplies = { ...sync, answer: { reason: 'we looked', evidence: 'ticket' } };
  const stringy = { ...sync, answer: { applies: 'true', reason: 'we looked', evidence: 'ticket' } };
  assert.equal(isQuestionOpen(noApplies), true);
  assert.equal(isQuestionOpen(stringy), true);
  assert.equal(isQuestionOpen({ ...sync, answer: { applies: false, reason: 'r', evidence: 'e' } }), false);
  assert.equal(isQuestionOpen({ ...sync, answer: { applies: true, reason: 'r', evidence: 'e' } }), false);
  assert.ok(reduceReadiness(base({ questions: [noApplies] })).reasons.some((r) => r.kind === 'risk class unresolved' && r.subject === sync.id));
});

test('result F11: a structured retention step opens destructive, a replication step replication-dependent, as free text does', () => {
  const structured = { structured: true, indicators: [{ id: 'retention', step: '4', question: 'q' }, { id: 'replication', step: '5', question: 'q' }] };
  const [ret, rep] = indicatorQuestions('', structured);
  assert.deepEqual(ret.effects, ['destructive']);
  assert.deepEqual(rep.effects, ['replication-dependent']);
  assert.deepEqual(indicatorQuestions('shorten the retention window', null)[0].effects, ['destructive']);
});

test('#11 an unanswered indicator question is INSUFFICIENT EVIDENCE; answered, it is closed and its effects join', () => {
  const [q] = indicatorQuestions('Drop the old LUN', null);
  const open = reduceReadiness(base({ questions: [q] }));
  assert.equal(open.headline, INSUFFICIENT);
  assert.deepEqual(open.reasons.map((x) => [x.kind, x.subject]).filter(([k]) => k === 'risk class unresolved'), [['risk class unresolved', q.id]]);
  assert.ok(open.effects.includes('destructive'));
  const answered = { ...q, answer: { reason: 'one volume, snapshot taken', evidence: 'snap-17' } };
  const stillMissing = reduceReadiness(base({ questions: [answered] }));
  assert.ok(!kinds(stillMissing).includes('risk class unresolved'));
  assert.ok(stillMissing.reasons.some((x) => x.subject === 'rollback-failure'));
  const full = reduceReadiness(base({ questions: [answered], obligationStates: satisfied('change', ['runs-in-production', 'destructive']) }));
  assert.equal(full.headline, READY);
});

test('#11 the migration sync question: open blocks READY; applies true adds the replication rows; applies false does not', () => {
  const [sync] = indicatorQuestions('', null, { word: 'migration' });
  const migration = ['runs-in-production', 'data-bearing', 'destination-dependent'];
  const states = (extra = []) => satisfied('change', [...migration, ...extra]);
  const input = (q, extra) => base({ effects: { declared: migration }, questions: [q], obligationStates: states(extra) });
  assert.deepEqual(kinds(reduceReadiness(input(sync))), ['risk class unresolved']);
  const no = reduceReadiness(input({ ...sync, answer: { applies: false, reason: 'copy is one-way and offline', evidence: 'design 4.2' } }));
  assert.equal(no.headline, READY);
  const yesInput = base({ effects: { declared: migration }, questions: [{ ...sync, answer: { applies: true, reason: 'async copy', evidence: 'cfg' } }], obligationStates: states() });
  const yes = reduceReadiness(yesInput);
  assert.ok(yes.effects.includes('replication-dependent'));
  assert.equal(yes.headline, INSUFFICIENT);
  assert.ok(yes.reasons.some((x) => x.subject === 'lag-bound'));
});

test('#11 timingToObligations: failed gives FAILED, incomplete gives UNKNOWN, pass or not applicable gives none', () => {
  const t = (timing) => timingToObligations({ timing });
  assert.deepEqual(t({ applicable: true, status: 'fail', criticalPathTiming: 'FAILED' }).map((x) => [x.id, x.state]), [['critical-path-timing', 'FAILED']]);
  assert.deepEqual(t({ applicable: true, status: 'incomplete', missing: ['no per-step timing table'] }).map((x) => [x.id, x.state]), [['critical-path-timing', 'UNKNOWN']]);
  assert.equal(t({ applicable: true, status: 'incomplete', missing: ['no per-step timing table'] })[0].detail, 'no per-step timing table');
  assert.deepEqual(t({ applicable: true, status: 'pass', missing: [] }), []);
  assert.deepEqual(t({ applicable: false, status: 'not-applicable' }), []);
  assert.deepEqual(timingToObligations(null), []);
  assert.equal(t({ applicable: true, status: 'strange' })[0].state, 'UNKNOWN');
});

test('#11 derivedStates: FAILED beats an auditor SATISFIED, UNKNOWN lowers a pass, neither raises a failure', () => {
  const failed = timingToObligations({ timing: { applicable: true, status: 'fail' } });
  const r = reduceReadiness(base({ derivedStates: failed }));
  assert.equal(r.headline, NO_GO);
  assert.equal(r.obligations.find((o) => o.id === 'critical-path-timing').state, 'FAILED');
  const incomplete = timingToObligations({ timing: { applicable: true, status: 'incomplete', missing: ['x'] } });
  const u = reduceReadiness(base({ derivedStates: incomplete }));
  assert.equal(u.headline, INSUFFICIENT);
  assert.deepEqual(u.reasons.map((x) => [x.kind, x.subject]), [['UNKNOWN', 'critical-path-timing']]);
  const stays = reduceReadiness(base({ derivedStates: incomplete, obligationStates: base().obligationStates.map((o) => (o.id === 'critical-path-timing' ? { id: o.id, state: 'FAILED' } : o)) }));
  assert.equal(stays.headline, NO_GO);
  assert.equal(reduceReadiness(base({ derivedStates: [] })).headline, READY);
});

test('#17 READY always has a validity line; STALE does not repeat the old headline', () => {
  const r = reduceReadiness(base());
  assert.equal(r.validUntil, null);
  assert.equal(renderHeadline(r, BINDING, new Date('2026-12-15T00:00:00Z')), 'READY FOR APPROVAL - two vendors\nvalid until the plan, basis or evidence changes');
  const stale = renderHeadline(r, { ...BINDING, planDigest: 'other' }, new Date('2026-12-15T00:00:00Z'));
  assert.equal(stale, 'STALE - planDigest changed; run /preflight recheck');
  assert.ok(!/READY|earlier result|\(/.test(stale));
  const dated = reduceReadiness(base({ evidenceExpiries: ['2026-12-20T10:00:00Z'] }));
  assert.match(renderHeadline(dated, BINDING, new Date('2026-12-15T00:00:00Z')), /valid until 2026-12-20T10:00:00.000Z$/);
  assert.ok(!/READY|\(/.test(renderHeadline(dated, BINDING, new Date('2026-12-21T00:00:00Z'))));
  assert.equal(reduceReadiness(base({ findings: [{ id: 'F', effect: 'defect' }] })).headline, NO_GO);
  assert.equal(reduceReadiness(base({ protocolFailures: ['x'] })).headline, INCOMPLETE);
});

test('#18 an advisory assurance can never give READY', () => {
  const r = reduceReadiness(base({ assurance: 'advisory' }));
  assert.equal(r.headline, INSUFFICIENT);
  assert.equal(r.assurance, 'advisory');
});
