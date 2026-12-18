import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { AuditorStageError, LEAK_RE, anonymize, buildAuditResult, candidatePlan, checkStage1, checkTwoCalls, leakScan, recordCandidateDecision, sealText, stage1Brief, stage1Items, stage2Brief, stageSources, toReadinessInput, unansweredObligations, validateStage2 } from '../auditor-stage.mjs';
import { INPUTS, GOOD_STAGE1, CHANGE_INVENTORY, goodStage2, listTree, tmp, writeTree } from './preflight-harness.mjs';
import { reduceReadiness } from '../preflight-readiness.mjs';

const H = sealText(GOOD_STAGE1).sha256;
const TWO_CALLS = [{ stage: 1, resultPath: '/r/1' }, { stage: 2, resultPath: '/r/2' }];
const built = (doc = goodStage2(H), over = {}) => buildAuditResult({ stage1: { sha256: H }, doc, calls: TWO_CALLS, expected: CHANGE_INVENTORY, ...over });

test('the auditor folder holds the neutral sources only; run files and peer files never reach it', async (t) => {
  const base = await tmp(t);
  await writeTree(path.join(base, 'seat'), { ...INPUTS, 'policy/preflight-policy.json': '{}', 'notes/other.md': 'not a source kind', 'run.json': '{}' });
  const dest = path.join(base, 'audit', 'inputs');
  await stageSources({ fromDir: path.join(base, 'seat'), dest });
  assert.deepEqual(await listTree(dest), [...Object.keys(INPUTS), 'policy/preflight-policy.json'].sort());
  assert.deepEqual(await leakScan(dest), []);
});

test('the leak scan finds CONCEDE, DISPUTE, Peer response, seat A/B, forbidden names and seat model names', async (t) => {
  const dir = await tmp(t);
  await writeTree(dir, { 'plan/a.md': 'fine\nthe reviewer said CONCEDE here\n', 'plan/b.md': 'Peer response: ok\nDISPUTE\nask seat B\n', 'phase2/x.md': 'x', 'evidence/run.json': '{}', 'evidence/a.refused.md': 'x', 'evidence/tool.log': 'x', 'plan/c.md': 'OPUS wrote this\n' });
  const hits = await leakScan(dir, { extraTokens: ['opus'] });
  const by = (f) => hits.filter((h) => h.file === f).map((h) => h.why);
  assert.deepEqual(by('plan/a.md'), ['CONCEDE']);
  assert.deepEqual(by('plan/b.md'), ['Peer response', 'DISPUTE', 'seat B']);
  assert.deepEqual(by('plan/c.md'), ['identity opus']);
  for (const name of ['phase2/x.md', 'evidence/run.json', 'evidence/a.refused.md', 'evidence/tool.log']) assert.deepEqual(by(name).includes('name'), true, name);
  assert.deepEqual(await leakScan(dir.replace(/$/, '')).then((h) => h.length > 0), true);
});

test('pass-1 files are anonymized: claim ids follow the coin flip, other text is untouched', () => {
  assert.equal(anonymize('A1 and B22, but not AB3 or CA4 or A', { A: 'Y', B: 'X' }), 'Y1 and X22, but not AB3 or CA4 or A');
  assert.equal(anonymize('A1', {}), 'A1');
});

test('briefs: stage 1 names no peer, stage 2 quotes the sealed hash and lists the repair reasons', () => {
  const one = stage1Brief({ outFile: '/o/stage1.md' });
  assert.match(one, /^PREFLIGHT AUDITOR STAGE 1/);
  for (const s of ['Missing obligations', 'Unexamined areas']) assert.match(one, new RegExp(s));
  assert.doesNotMatch(one, /pass-1|claims\/|stage1\/stage1\.md/);
  const two = stage2Brief({ outFile: '/o/stage2.json', stage1Sha256: H, repairProblems: ['version must be 1'] });
  assert.match(two, new RegExp(`Stage 1 sha256: ${H}`));
  assert.match(two, /earlier file was refused for: version must be 1/);
  assert.doesNotMatch(stage2Brief({ outFile: 'x', stage1Sha256: H }), /refused for/);
});

test('stage 2 brief names earlier-findings.md as context, not evidence', () => {
  const two = stage2Brief({ outFile: '/o/stage2.json', stage1Sha256: H });
  assert.match(two, /earlier-findings\.md/);
  assert.match(two, /context, not evidence/);
  assert.match(two, /only if the fix is wrong or incomplete/);
});

test('stage 1 must have every section before it is sealed', () => {
  assert.deepEqual(checkStage1(GOOD_STAGE1), []);
  assert.deepEqual(checkStage1(GOOD_STAGE1.replace('## Unexamined areas', '## Other')), ['stage 1 has no "## Unexamined areas" section']);
});

test('stage 2 validation: one final state per obligation, a known effect per finding, sets-state matches, hash quoted', () => {
  const expected = CHANGE_INVENTORY;
  assert.deepEqual(validateStage2(goodStage2(H), { stage1Sha256: H, expected }), []);
  const bad = (over, ex = expected) => validateStage2(goodStage2(H, over), { stage1Sha256: H, expected: ex });
  assert.match(bad({ stage1Sha256: 'f'.repeat(64) }).join('|'), /stage1Sha256 does not match/);
  assert.match(bad({ obligationStates: [{ id: 'a', state: 'SATISFIED' }, { id: 'a', state: 'FAILED' }] }).join('|'), /a has more than one final state/);
  assert.match(bad({ obligationStates: [{ id: 'a', state: 'GREEN' }] }).join('|'), /not a known state/);
  assert.match(bad({ findings: [{ id: 'F1', effect: 'maybe' }] }).join('|'), /effect "maybe"/);
  assert.match(bad({ findings: [{ id: 'F1', effect: 'sets-state', obligationId: 'scope', state: 'SATISFIED' }] }).join('|'), /sets-state does not match the final state/);
  assert.match(bad({ findings: [{ id: 'F1', effect: 'defect' }, { id: 'F1', effect: 'editorial' }] }).join('|'), /F1 is used twice/);
  assert.match(bad({ candidates: [{ id: 'C1', material: 'yes', status: 'open' }] }).join('|'), /material must be true or false/);
  assert.match(bad({ candidates: [{ id: 'C1', material: true, status: 'confirmed' }] }).join('|'), /stays open/);
  assert.match(validateStage2({ version: 1, stage1Sha256: H }, { stage1Sha256: H, expected }).join('|'), /obligationStates must be a list/);
  assert.match(bad({}, { ...expected, obligations: [...expected.obligations, 'x.y'] }).join('|'), /obligation x\.y has no final state/);
  assert.deepEqual(validateStage2([], { stage1Sha256: H, expected }), ['the output is not a JSON object']);
  // #7: with no inventory, nothing can be judged complete; missing claim and gap dispositions are listed
  assert.match(validateStage2(goodStage2(H), { stage1Sha256: H }).join('|'), /expected inventory .* is missing/);
  assert.match(bad({}, { ...expected, claims: ['X1'], gaps: ['X-R1'] }).join('|'), /claim X1 has no disposition.*gap X-R1 has no disposition/);
  assert.match(bad({ claims: [{ id: 'X1', disposition: 'confirmed' }] }, { ...expected, claims: ['X1'] }).join('|'), /X1 is confirmed but no finding cites it/);
  assert.deepEqual(bad({ claims: [{ id: 'X1', disposition: 'unverified' }] }, { ...expected, claims: ['X1'] }), []);
  // #16: malformed shapes are named, not thrown
  assert.match(bad({ findings: { id: 'F1' } }).join('|'), /findings must be a list/);
  assert.match(bad({ claims: { id: 'X1' } }, { ...expected, claims: ['X1'] }).join('|'), /claims must be a list/);
  assert.match(validateStage2(goodStage2(H), { stage1Sha256: undefined, expected }).join('|'), /sealed stage 1 hash is missing/);
  assert.match(validateStage2({ ...goodStage2(H), stage1Sha256: undefined }, { stage1Sha256: undefined, expected }).join('|'), /sealed stage 1 hash is missing/);
});

test('two calls: separate result files and sessions, stage 2 after stage 1 and quoting its hash; a combined call is not two', () => {
  const c1 = { stage: 1, resultPath: '/r/s1/result.json', sessionId: 's1', startedAt: '2026-12-15T10:00:00Z', finishedAt: '2026-12-15T10:05:00Z' };
  const c2 = { stage: 2, resultPath: '/r/s2/result.json', sessionId: 's2', startedAt: '2026-12-15T10:06:00Z', finishedAt: '2026-12-15T10:09:00Z' };
  const doc = goodStage2(H);
  assert.deepEqual(checkTwoCalls([c1, c2], { stage1Sha256: H, doc }), []);
  assert.match(checkTwoCalls([c1], { stage1Sha256: H, doc })[0], /did not make both calls/);
  assert.match(checkTwoCalls([c1, { ...c2, sessionId: 's1' }], { stage1Sha256: H, doc }).join('|'), /one session: a combined call does not count as two/);
  assert.match(checkTwoCalls([c1, { ...c2, resultPath: c1.resultPath }], { stage1Sha256: H, doc }).join('|'), /share one result file/);
  assert.match(checkTwoCalls([c1, { ...c2, startedAt: '2026-12-15T10:01:00Z' }], { stage1Sha256: H, doc }).join('|'), /before stage 1 finished/);
  assert.match(checkTwoCalls([c1, c2], { stage1Sha256: H, doc: goodStage2('0'.repeat(64)) }).join('|'), /does not quote the sealed stage 1 hash/);
});

test('the machine-readable result feeds the readiness reducer; open material candidates block, non-material ones do not', () => {
  const result = buildAuditResult({ stage1: { sha256: H }, doc: goodStage2(H), calls: TWO_CALLS, expected: CHANGE_INVENTORY });
  assert.deepEqual(result.openCandidates, ['C1']);
  assert.equal(result.complete, true);
  assert.deepEqual(Object.keys(toReadinessInput(result)), ['obligationStates', 'findings', 'openCandidates', 'protocolFailures', 'gaps', 'calls', 'seals', 'complete', 'unverifiedClaims', 'unresolvedGaps']);
  const reduced = reduceReadiness({ planType: 'change', policyError: new Error('n/a'), ...toReadinessInput(result), effects: { declared: [] } });
  assert.ok(reduced.reasons.some((r) => r.kind === 'open candidate' && r.subject === 'C1'));
  assert.ok(!reduced.reasons.some((r) => r.subject === 'C2'));
  const failed = buildAuditResult({ protocolFailures: ['leak scan hit'] });
  assert.deepEqual([failed.complete, failed.protocolFailures], [false, ['leak scan hit']]);
});

test('#7 a result without the inventory, the two calls or full coverage is incomplete, not a gap for the reducer', () => {
  assert.match(built(goodStage2(H), { expected: null }).protocolFailures.join('|'), /expected inventory/);
  assert.match(built(goodStage2(H), { calls: [] }).protocolFailures.join('|'), /fewer than two auditor calls/);
  const short = built(goodStage2(H, { obligationStates: [{ id: 'scope', state: 'MISSING' }] }));
  assert.equal(short.complete, false);
  assert.match(short.protocolFailures.join('|'), /obligation owners has no final state/);
  const gappy = built(goodStage2(H), { expected: { ...CHANGE_INVENTORY, gaps: ['X-R1'] } });
  assert.match(gappy.protocolFailures.join('|'), /gap X-R1 has no disposition/);
  const reduced = reduceReadiness({ planType: 'change', policyError: new Error('n/a'), ...toReadinessInput(short), effects: { declared: [] } });
  assert.ok(reduced.reasons.some((r) => r.kind === 'protocol failure'), JSON.stringify(reduced.reasons));
});

test('#7 gaps, calls, seals and unverified claims reach the readiness input; an unverified claim is never a finding', () => {
  const doc = goodStage2(H, { claims: [{ id: 'X1', disposition: 'unverified' }, { id: 'X2', disposition: 'refuted' }], gaps: [{ id: 'X-R1', disposition: 'confirmed' }], findings: [{ id: 'F1', claims: ['X-R1'], summary: 'gap is real', severity: 'HIGH', origin: 'reconciliation', effect: 'defect' }] });
  const r = built(doc, { expected: { ...CHANGE_INVENTORY, claims: ['X1', 'X2'], gaps: ['X-R1'] }, gaps: [{ id: 'R1', seat: 'X' }], seals: { X: { sha256: 'a' } } });
  assert.deepEqual(r.protocolFailures, []);
  const input = toReadinessInput(r);
  assert.deepEqual([input.unverifiedClaims, input.unresolvedGaps, input.gaps.length, input.calls.length, Object.keys(input.seals)], [['X1'], ['X-R1'], 1, 2, ['X']]);
  assert.equal(r.findings.some((f) => f.id === 'X1'), false);
});

test('#8 an auditor candidate stays open until a distinct verifier or a named human decides it with evidence', () => {
  const result = built();
  const plan = candidatePlan(result);
  assert.deepEqual([plan.material.map((c) => c.id), plan.cap], [['C1'], 1]);
  const human = { kind: 'human', by: 'A. Owner', evidence: 'plan.md:3' };
  assert.throws(() => recordCandidateDecision(result, 'C1', { status: 'confirmed', kind: 'human', by: '', evidence: 'x', effect: 'defect' }), AuditorStageError);
  assert.throws(() => recordCandidateDecision(result, 'C1', { status: 'confirmed', by: 'A. Owner', evidence: 'x', effect: 'defect' }), /named human or a distinct verifier/);
  assert.throws(() => recordCandidateDecision(result, 'C9', { status: 'refuted', ...human }), /no candidate/);
  assert.throws(() => recordCandidateDecision(result, 'C1', { status: 'confirmed', ...human, effect: 'maybe' }), /effect/);
  assert.throws(() => recordCandidateDecision(result, 'C1', { status: 'refuted', kind: 'verifier', by: 'v', evidence: 'e' }), /names the verifier model/);
  assert.throws(() => recordCandidateDecision(result, 'C1', { status: 'refuted', kind: 'verifier', by: 'v', evidence: 'e', verifierModel: 'sonnet', auditorModels: ['sonnet'], seats: [], writer: [] }), /different model than the auditor/);
  assert.throws(() => recordCandidateDecision(result, 'C1', { status: 'refuted', kind: 'verifier', by: 'v', evidence: 'e', verifierModel: 'opus', auditorModels: ['sonnet'], seats: [{ role: 'A', model: 'opus', provider: 'anthropic' }], writer: [] }), /not eligible/);
  const confirmed = recordCandidateDecision(built(), 'C1', { status: 'confirmed', ...human, effect: 'defect' });
  assert.deepEqual(confirmed.openCandidates, []);
  assert.deepEqual(confirmed.findings.filter((f) => f.origin === 'candidate').map((f) => [f.id, f.effect]), [['C1', 'defect']]);
  const refuted = recordCandidateDecision(built(), 'C1', { status: 'refuted', kind: 'verifier', by: 'verifier-1', evidence: 'ran the check', verifierModel: 'haiku', auditorModels: ['sonnet'], seats: [], writer: [] });
  assert.deepEqual([refuted.openCandidates, refuted.findings.filter((f) => f.origin === 'candidate')], [[], []]);
  assert.equal(refuted.complete, true);
});

test('#8 a decision without a kind, a name or evidence, and a self-declared status in the doc, leave the candidate open', () => {
  const doc = goodStage2(H, { candidates: [{ id: 'C1', summary: 's', material: true, status: 'refuted' }] });
  assert.deepEqual(built(doc).openCandidates, ['C1']);
  const weak = built(goodStage2(H), { decisions: [{ id: 'C1', status: 'refuted', by: 'auditor', evidence: 'e' }, { id: 'C1', status: 'confirmed', kind: 'human', by: ' ', evidence: 'e', effect: 'defect' }] });
  assert.deepEqual(weak.openCandidates, ['C1']);
});

test('#3 identity headings are stripped from the claims files, whatever their wording', () => {
  const map = { A: 'Y', B: 'X' };
  for (const h of ['# Seat A findings', '## seat A', '# findings from A', '# Findings by seat A', '# A findings', '# A\'s findings', '# Reviewer A', '#   Seat   A   review']) {
    const out = anonymize(`${h}\n\n## A1 claim\n`, map);
    assert.match(out, /^# Reviewer Y findings\n/, h);
    assert.doesNotMatch(out, /seat\s*a|from a\b|\bA['’]?s? findings/i, h);
  }
  assert.match(anonymize('## Plan B discussion\n## A1 x', map), /^## Plan B discussion\n## Y1 x/);
});

test('#16 stage 1 sections need real findings or None: free prose and mixed bodies are refused', () => {
  assert.deepEqual(checkStage1(GOOD_STAGE1), []);
  assert.match(checkStage1(GOOD_STAGE1.replace('- S1-1: no rollback step | source: plan/plan.md:2', 'we looked and it seems fine')).join('|'), /Missing recovery steps" line is not/);
  assert.match(checkStage1(GOOD_STAGE1.replace('## Narrowed requirements\nNone.', '## Narrowed requirements\nNone.\n- S1-2: x | source: plan/plan.md:1')).join('|'), /mixes "None." with findings/);
  assert.match(checkStage1(GOOD_STAGE1.replace(/None\./g, '')).join('|'), /section is empty/);
});


const verifier = { status: 'refuted', kind: 'verifier', by: 'v', evidence: 'ran the check', auditorModels: ['sonnet'] };

test('F1 a verifier decision is refused when the seat and writer models are not supplied, or when it names the writer or a seat model', () => {
  assert.throws(() => recordCandidateDecision(built(), 'C1', { ...verifier, verifierModel: 'haiku' }), /needs the seat and writer models/);
  assert.throws(() => recordCandidateDecision(built(), 'C1', { ...verifier, verifierModel: 'haiku', seats: [] }), /needs the seat and writer models/);
  assert.throws(() => recordCandidateDecision(built(), 'C1', { ...verifier, verifierModel: 'haiku', seats: [], writer: [{ model: 'haiku', provider: 'anthropic' }] }), /not eligible: it resolved to .*the plan's writer/);
  assert.throws(() => recordCandidateDecision(built(), 'C1', { ...verifier, verifierModel: 'opus', seats: [{ role: 'B', model: 'opus', provider: 'anthropic' }], writer: [] }), /seat B/);
  assert.equal(recordCandidateDecision(built(), 'C1', { ...verifier, verifierModel: 'haiku', seats: [{ role: 'A', model: 'opus', provider: 'anthropic' }], writer: [{ model: 'opus', provider: 'anthropic' }] }).openCandidates.length, 0);
  assert.equal(recordCandidateDecision(built(), 'C1', { status: 'refuted', kind: 'human', by: 'M', evidence: 'e' }).openCandidates.length, 0, 'a named human needs no model context');
});

test('F3 seat and reviewer identity forms with punctuation or prose are rewritten on any line and caught by the leak scan', async (t) => {
  const map = { A: 'Y', B: 'X' };
  for (const text of ['# Seat-A findings', '# Seat: A findings', '## Seat (A) review', 'Reviewer A thinks the plan is thin', 'as seat_A noted', 'we asked Seat-B', 'the *Reviewer: B* said']) {
    const out = anonymize(`${text}\n`, map);
    assert.doesNotMatch(out, /(?:seat|reviewer)[\s:()_*-]*[AB]\b/i, `${text} -> ${out}`);
    assert.match(out, /Reviewer [XY]/);
  }
  assert.equal(anonymize('select a seat. A new plan, the reviewer a human', map), 'select a seat. A new plan, the reviewer a human');
  const dir = await tmp(t);
  await writeTree(dir, { 'plan/a.md': '# Seat-A findings\n', 'plan/b.md': 'Seat: B said no\n', 'plan/c.md': 'Reviewer (A) objected\n', 'plan/ok.md': 'a seat. A plan\n' });
  const hits = await leakScan(dir);
  assert.deepEqual([...new Set(hits.map((h) => h.file))].sort(), ['plan/a.md', 'plan/b.md', 'plan/c.md']);
  assert.match('seat-A', LEAK_RE);
});

test('F3b the article "a" after seat or reviewer is not a seat label; uppercase A/B and lowercase b are', async (t) => {
  const dir = await tmp(t);
  const clean = ['gives the profile seat a throwaway copy', 'the Codex seat a writable copy', 'the reviewer a human'];
  const leaks = ['seat A wrote', 'Reviewer B:', 'seat (A)', 'seat-B', 'seat b said', 'REVIEWER B said'];
  await writeTree(dir, Object.fromEntries([...clean.map((x, i) => [`ok${i}.md`, `${x}\n`]), ...leaks.map((x, i) => [`bad${i}.md`, `${x}\n`])]));
  const hits = await leakScan(dir);
  assert.deepEqual([...new Set(hits.map((h) => h.file))].sort(), leaks.map((_, i) => `bad${i}.md`).sort());
});

test('F2 a raw seat claim id in the stage 2 claim files is a leak hit; sources are not scanned for it', async (t) => {
  const dir = await tmp(t);
  await writeTree(dir, { 'new-evidence.md': 'Output: A1 and X2\n', 'claims/Y-pass1.md': 'ok X1\n', 'plan/plan.md': 'table cell A1\n' });
  const hits = await leakScan(dir, { rawClaimIdFiles: ['new-evidence.md', 'claims/'] });
  assert.deepEqual(hits.map((h) => [h.file, h.why]), [['new-evidence.md', 'seat claim id A1']]);
});

test('F8 a stage 2 value whose own toString is not callable is a named problem, not a throw', () => {
  const evil = { toString: 1 };
  const bad = (over) => validateStage2(goodStage2(H, over), { stage1Sha256: H, expected: CHANGE_INVENTORY });
  assert.match(bad({ obligationStates: [{ id: 'scope', state: evil }] }).join('|'), /not a known state/);
  assert.match(bad({ findings: [{ id: 'F1', effect: evil }] }).join('|'), /not one of/);
  assert.match(bad({ findings: [{ id: 'F1', claims: [], effect: 'sets-state', obligationId: evil, state: 'MISSING', summary: 's', severity: 'HIGH', origin: 'seat' }] }).join('|'), /sets-state does not match/);
  assert.match(bad({ stage1Sha256: evil }).join('|'), /stage1Sha256 does not match/);
  assert.match(bad({ claims: [{ id: 'X1', disposition: evil }] }).join('|'), /disposition must be/);
});

test('F12 findings need a text summary, a severity and an origin from their lists; candidates need a text summary', () => {
  const ok = { id: 'F1', claims: ['X1'], summary: 's', severity: 'HIGH', origin: 'seat', effect: 'defect' };
  const exp = { ...CHANGE_INVENTORY, claims: ['X1'] };
  const bad = (f, over = {}) => validateStage2(goodStage2(H, { claims: [{ id: 'X1', disposition: 'confirmed' }], findings: [{ ...ok, ...f }], ...over }), { stage1Sha256: H, expected: exp });
  assert.deepEqual(bad({}), []);
  assert.match(bad({ summary: 5 }).join('|'), /F1: summary must be non-empty text/);
  assert.match(bad({ summary: '  ' }).join('|'), /F1: summary must be non-empty text/);
  assert.match(bad({ severity: 'URGENT' }).join('|'), /F1: severity must be HIGH, MEDIUM or LOW/);
  assert.match(bad({ severity: 3 }).join('|'), /F1: severity must be/);
  assert.match(bad({ origin: 7 }).join('|'), /F1: origin must be seat or reconciliation/);
  assert.match(bad({ origin: 'auditor-stage1' }).join('|'), /F1: origin must be seat or reconciliation/);
  assert.match(bad({}, { candidates: [{ id: 'C1', summary: 9, material: true, status: 'open', stage1: ['S1-1'] }] }).join('|'), /C1: summary must be non-empty text/);
});

test('F10 every stage 1 item is a seat-claim or gap finding or an open candidate; a finding that only the auditor found is refused', () => {
  const claims = [{ id: 'X1', disposition: 'confirmed' }];
  const exp = { ...CHANGE_INVENTORY, claims: ['X1'] };
  const fin = { id: 'F1', claims: ['X1'], summary: 's', severity: 'HIGH', origin: 'seat', effect: 'defect' };
  const run = (over) => validateStage2(goodStage2(H, { claims, ...over }), { stage1Sha256: H, expected: exp });
  assert.deepEqual(run({ findings: [fin] }), []);
  assert.match(run({ candidates: [] }).join('|'), /stage 1 item S1-1 is not linked/);
  assert.deepEqual(run({ findings: [{ ...fin, stage1: ['S1-1'] }], candidates: [] }), [], 'a finding that cites a seat claim links the item');
  assert.match(run({ findings: [{ ...fin, claims: [], origin: 'auditor-stage1', stage1: ['S1-1'] }], candidates: [], claims: [] }).join('|'), /F1: origin must be seat or reconciliation/);
  assert.match(run({ findings: [{ ...fin, claims: [] }] }).join('|'), /F1 cites no seat claim or gap/);
  assert.match(run({ findings: [fin], candidates: [{ id: 'C1', summary: 's', material: true, status: 'open', stage1: ['S1-9'] }] }).join('|'), /stage 1 item S1-9 is not in the sealed stage 1 output/);
  assert.deepEqual(stage1Items(GOOD_STAGE1), ['S1-1']);
  assert.deepEqual(stage1Items(GOOD_STAGE1.replace('None.\n\n## Narrowed', '- S1-2: x | source: a:1\n\n## Narrowed')), ['S1-2', 'S1-1']);
});

test('F7 an obligation the result step requires but the audit never answered is listed as a protocol failure', () => {
  const audit = { obligationStates: [{ id: 'scope', state: 'SATISFIED' }], expected: { obligations: ['scope'] } };
  assert.deepEqual(unansweredObligations(audit, ['scope']), []);
  assert.deepEqual(unansweredObligations(audit, ['scope', 'owners']), ['obligation owners is required now but the auditor never answered it']);
  assert.deepEqual(unansweredObligations({ obligationStates: [] }, ['scope']), ['obligation scope is required now but the auditor never answered it']);
});
