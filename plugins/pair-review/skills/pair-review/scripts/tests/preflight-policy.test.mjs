import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  EFFECTS,
  WORDS,
  PolicyError,
  declaredEffectsForWord,
  detectIndicators,
  isQuestionOpen,
  loadPolicy,
  obligationsFor,
  parsePolicy,
  resolveEffects,
  validExclusion,
  validateExclusion,
} from '../preflight-policy.mjs';

const policy = loadPolicy();
const ids = (list) => list.map((o) => o.id);

test('policy loads with version, digest and a row for every effect', () => {
  assert.equal(policy.policyVersion, 'preflight-policy-1');
  assert.match(policy.policyDigest, /^[0-9a-f]{64}$/);
  assert.deepEqual([...policy.effects], [...EFFECTS]);
  for (const e of EFFECTS) assert.ok(policy.rows.some((r) => r.appliesTo.effectsAny?.includes(e)), e);
});

test('policy digest changes with any content change and ignores key order', () => {
  const text = JSON.stringify(policy, (k, v) => (k === 'policyDigest' ? undefined : v));
  assert.equal(parsePolicy(text).policyDigest, policy.policyDigest);
  const reordered = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(text)).reverse()));
  assert.equal(parsePolicy(reordered).policyDigest, policy.policyDigest);
  const changed = JSON.parse(text);
  changed.rows[0].obligations.push({ id: 'extra' });
  assert.notEqual(parsePolicy(JSON.stringify(changed)).policyDigest, policy.policyDigest);
});

test('unreadable or malformed policy throws PolicyError', async (t) => {
  assert.throws(() => parsePolicy('{nope'), PolicyError);
  assert.throws(() => parsePolicy('[]'), PolicyError);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pf-policy-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  assert.throws(() => loadPolicy(path.join(dir, 'missing.json')), PolicyError);
  const dup = JSON.parse(JSON.stringify(policy));
  dup.rows[1].obligations.push({ id: 'scope' });
  assert.throws(() => parsePolicy(JSON.stringify(dup)), /duplicate obligation id scope/);
  const noRow = JSON.parse(JSON.stringify(policy));
  noRow.rows = noRow.rows.filter((r) => r.id !== 'access-affecting');
  assert.throws(() => parsePolicy(JSON.stringify(noRow)), /no policy row/);
});

test('word table: planType and declared effects per section 3', () => {
  assert.deepEqual(declaredEffectsForWord('implementation'), { planType: 'implementation', effects: [], fromEarlierRun: false });
  assert.deepEqual(declaredEffectsForWord('change').effects, ['runs-in-production']);
  assert.deepEqual(declaredEffectsForWord('migration').effects, ['runs-in-production', 'data-bearing', 'destination-dependent']);
  assert.deepEqual(declaredEffectsForWord('migration', { syncsData: true }).effects.at(-1), 'replication-dependent');
  assert.deepEqual(declaredEffectsForWord('recovery').effects, ['runs-in-production', 'data-bearing', 'recovery']);
  assert.equal(declaredEffectsForWord('recheck').fromEarlierRun, true);
  assert.throws(() => declaredEffectsForWord('bogus'), PolicyError);
  assert.throws(() => declaredEffectsForWord('toString'), PolicyError);
  assert.equal(WORDS.change.planType, 'change');
});

test('all-plans and implementation rows apply by plan type', () => {
  const impl = ids(obligationsFor({ planType: 'implementation', effects: [] }, policy));
  assert.ok(impl.includes('scope') && impl.includes('test-or-characterization-first'));
  assert.ok(!impl.includes('blast-radius'));
  const change = ids(obligationsFor({ planType: 'change', effects: [] }, policy));
  assert.ok(change.includes('scope') && !change.includes('test-or-characterization-first'));
});

test('an implementation plan that deploys to production gets the production rows', () => {
  const got = ids(obligationsFor({ planType: 'implementation', effects: ['runs-in-production'] }, policy));
  for (const id of ['blast-radius', 'schedule-check', 'approval-authority', 'critical-path-timing', 'test-or-characterization-first']) {
    assert.ok(got.includes(id), id);
  }
});

test('each effect row adds its obligations; recovery drops window and adds data-bearing', () => {
  const only = (e) => ids(obligationsFor({ planType: 'change', effects: [e] }, policy));
  assert.ok(only('service-affecting').includes('alerts-routed-to-responder-on-duty'));
  assert.ok(only('access-affecting').includes('break-glass-path-last-tested'));
  assert.ok(only('irreversible').includes('point-of-no-return-go-no-go-check'));
  assert.ok(only('destructive').includes('rollback-failure'));
  assert.ok(only('replication-dependent').includes('lag-bound'));
  assert.ok(only('destination-dependent').includes('headroom-in-comparable-units'));
  const rec = ids(obligationsFor({ planType: 'change', effects: ['runs-in-production', 'data-bearing', 'recovery'] }, policy));
  assert.ok(!rec.includes('window'));
  assert.ok(rec.includes('rpo-rto') && rec.includes('last-dr-test-date-and-result') && rec.includes('critical-path-timing'));
  const prod = ids(obligationsFor({ planType: 'change', effects: ['runs-in-production'] }, policy));
  assert.ok(prod.includes('window'));
});

test('obligation ids are unique for every effect combination', () => {
  const all = obligationsFor({ planType: 'implementation', effects: [...EFFECTS] }, policy);
  assert.equal(new Set(ids(all)).size, all.length);
});

test('effect union: declared + indicator + raised', () => {
  const r = resolveEffects(
    {
      declared: ['runs-in-production'],
      indicators: [{ effects: ['destructive'] }],
      raised: [{ effect: 'access-affecting', reason: 'changes LDAP group' }],
    },
    policy,
  );
  assert.deepEqual(r.effects, ['runs-in-production', 'destructive', 'access-affecting']);
  assert.deepEqual(r.issues, []);
});

test('unknown effect has no row and is reported; raised without reason is reported but kept', () => {
  const r = resolveEffects({ declared: ['configuration-only'], raised: [{ effect: 'recovery' }] }, policy);
  assert.deepEqual(r.effects, ['recovery']);
  assert.deepEqual(r.issues.map((i) => i.kind).sort(), ['effect-without-row', 'raised-without-reason']);
});

test('removing an effect needs a permitted exclusion with reason, evidence and auditor visibility', () => {
  const base = { declared: ['runs-in-production', 'data-bearing'] };
  const good = { id: 'target-holds-no-data', reason: 'scratch volume', evidence: 'inventory.txt', auditorVisible: true };
  const ok = resolveEffects({ ...base, removals: [{ effect: 'data-bearing', exclusion: good }] }, policy);
  assert.deepEqual(ok.effects, ['runs-in-production']);
  for (const bad of [
    undefined,
    { ...good, id: 'made-up' },
    { ...good, reason: '' },
    { ...good, evidence: undefined },
    { ...good, auditorVisible: false },
  ]) {
    const r = resolveEffects({ ...base, removals: [{ effect: 'data-bearing', exclusion: bad }] }, policy);
    assert.deepEqual(r.effects, ['runs-in-production', 'data-bearing']);
    assert.equal(r.rejectedRemovals.length, 1);
  }
});

test('the packet cannot remove an obligation: exclusions are per obligation and must be permitted', () => {
  const lag = obligationsFor({ planType: 'change', effects: ['replication-dependent'] }, policy).find((o) => o.id === 'lag-bound');
  const ex = { id: 'no-replication-involved', reason: 'async copy off', evidence: 'cfg', auditorVisible: true };
  assert.equal(validExclusion(lag, ex), true);
  assert.equal(validExclusion(lag, { ...ex, evidence: '' }), false);
  const scope = obligationsFor({ planType: 'change', effects: [] }, policy).find((o) => o.id === 'scope');
  assert.equal(validExclusion(scope, ex), false);
  assert.match(validateExclusion(scope.exclusions, ex).why, /not permitted/);
});

test('indicators open questions from step text and structure', () => {
  const found = detectIndicators([
    'Drop the old LUN',
    'Cut over hosts and re-point writes',
    'Deploy the build to production',
    'Change replication schedule',
    'Set retention to 7 days',
    { text: 'Copy files', targetHoldsData: true, systems: ['array-a', 'array-b'] },
    'Read the dashboard',
  ]);
  const byIndicator = (name) => found.filter((f) => f.indicator === name);
  assert.deepEqual(byIndicator('delete')[0].effects, ['destructive']);
  assert.equal(byIndicator('cut-over').length, 1);
  assert.deepEqual(byIndicator('re-point-writes')[0].effects, ['data-bearing', 'destination-dependent']);
  assert.deepEqual(byIndicator('deploy-to-production')[0].effects, ['runs-in-production']);
  assert.deepEqual(byIndicator('change-replication')[0].effects, ['replication-dependent']);
  assert.deepEqual(byIndicator('change-retention')[0].effects, ['destructive']);
  assert.equal(byIndicator('target-holds-data')[0].step, 6);
  assert.equal(byIndicator('multiple-systems').length, 1);
  assert.ok(found.every((f) => f.question && f.id));
  assert.equal(new Set(found.map((f) => f.id)).size, found.length);
  assert.deepEqual(detectIndicators(['Read the dashboard']), []);
});

test('a question stays open until answered with reason and evidence', () => {
  assert.equal(isQuestionOpen({ id: 'q' }), true);
  assert.equal(isQuestionOpen({ id: 'q', answer: { reason: 'r' } }), true);
  assert.equal(isQuestionOpen({ id: 'q', answer: { evidence: 'e' } }), true);
  assert.equal(isQuestionOpen({ id: 'q', answer: { reason: 'r', evidence: 'e' } }), false);
});
