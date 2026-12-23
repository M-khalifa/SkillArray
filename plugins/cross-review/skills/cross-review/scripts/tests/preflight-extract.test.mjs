import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkProposedStates, extractNewEvidence, proposedStates, reconcile, renderNewEvidence, sealObligations, verifySeal } from '../preflight-extract.mjs';

const OBL = '## Obligations\n- O1: the basis is approved | source: basis/basis.md:2 | "approved"\n- O2: step 1 exists | source: plan/plan.md:2 | "step 1"\n';
const REC = '## Reconciliation\n| Direction | From | To | Explanation |\n|---|---|---|---|\n| source->plan | O1 | S1 | |\n| source->plan | O2 | S1 | |\n| plan->source | S1 | O2 | |\n';
const file = (...parts) => `${parts.join('\n')}\n`;

test('the sealed list is the first "## " section; its hash covers its exact text and ignores everything below it', () => {
  const a = sealObligations(file(OBL, REC, '## A1 finding', 'body one'));
  const b = sealObligations(file(OBL, REC, '## A1 finding', 'a different review part'));
  assert.equal(a.ok, true, a.problems.join('|'));
  assert.equal(a.sha256, b.sha256);
  assert.deepEqual(a.obligations.map((o) => [o.id, o.source, o.quote]), [['O1', 'basis/basis.md:2', 'approved'], ['O2', 'plan/plan.md:2', 'step 1']]);
  const edited = sealObligations(file(OBL.replace('approved"', 'approved by Bob"'), REC));
  assert.notEqual(edited.sha256, a.sha256);
  const bare = sealObligations(file(OBL, REC));
  assert.equal(verifySeal(file(OBL, REC), bare).ok, true);
  const changed = verifySeal(file(OBL.replace('O2', 'O3'), REC), bare);
  assert.equal(changed.ok, false);
  assert.match(changed.reason, /changed after it was sealed/);
});

test('a missing, late, empty or malformed obligation list is not sealed', () => {
  assert.match(sealObligations(file(REC)).problems[0], /no "## Obligations" section/);
  assert.match(sealObligations(file(REC, OBL)).problems[0], /not the first/);
  assert.match(sealObligations(file('## Obligations', 'none yet', REC)).problems.join('|'), /not in the form/);
  assert.match(sealObligations(file('## Obligations', '', REC)).problems.join('|'), /lists no obligation/);
  const noLine = sealObligations(file('## Obligations', '- O1: x | source: basis/basis.md | "q"'));
  assert.match(noLine.problems.join('|'), /no :line/);
  const dup = sealObligations(file(OBL, '- O1: again | source: a:1 | "q"'));
  assert.match(dup.problems.join('|'), /O1 is listed twice/);
  assert.equal(sealObligations(file('```', '## Obligations', '```', OBL)).ok, true, 'a fenced heading is not a section');
});

test('the reconciliation covers both directions; an unexplained gap is a finding, an explained one is only listed', () => {
  const { obligations } = sealObligations(file(OBL));
  const clean = reconcile(file(OBL, REC), obligations);
  assert.deepEqual([clean.ok, clean.gaps.length, clean.explained.length], [true, 0, 0]);
  const gappy = file(OBL, '## Reconciliation', '| Direction | From | To | Explanation |', '|---|---|---|---|',
    '| source->plan | O1 | none | |', '| source->plan | O2 | none | not in scope: owner confirmed |', '| plan->source | S1 | NONE | |');
  const r = reconcile(gappy, obligations);
  assert.deepEqual(r.gaps.map((g) => [g.id, g.direction, g.item]), [['R1', 'source->plan', 'O1'], ['R2', 'plan->source', 'S1']]);
  assert.deepEqual(r.explained.map((g) => g.item), ['O2']);
  const oneWay = reconcile(file(OBL, '## Reconciliation', '| Direction | From | To | Explanation |', '|---|---|---|---|', '| source->plan | O1 | S1 | |', '| source->plan | O2 | S1 | |'), obligations);
  assert.equal(oneWay.ok, false);
  assert.match(oneWay.problems[0], /no plan->source row/);
  const unmapped = reconcile(file(OBL, '## Reconciliation', '| Direction | From | To | Explanation |', '|---|---|---|---|', '| source->plan | O1 | S1 | |', '| plan->source | S1 | O1 | |'), obligations);
  assert.deepEqual(unmapped.gaps.map((g) => [g.item, g.kind]), [['O2', 'obligation not reconciled']]);
  assert.equal(reconcile(file(OBL), obligations).ok, false);
});

test('proposed obligation states are read from their section only', () => {
  const text = file(OBL, '## Obligation states', '- basis.approved: SATISFIED - basis/basis.md:2', '- plan.rollback: MISSING', 'prose line', '## A1', '- not.a.state: FAILED');
  assert.deepEqual(proposedStates(text), [{ id: 'basis.approved', state: 'SATISFIED', evidence: 'basis/basis.md:2' }, { id: 'plan.rollback', state: 'MISSING', evidence: '' }]);
});

const REBUTTAL = [
  '## Rebuttals (from A) of B claims', '',
  '### B1', 'Action: DISPUTE', 'The claim is wrong because the plan covers it.', '',
  'New evidence:', 'File: plan/plan.md:12', 'Command: grep -n rollback plan/plan.md', 'Output: 12: rollback by snapshot', '  13: restore time 10 min', '',
  '### B2', 'Action: CONCEDE', 'You are right.', '',
  'Re: B3', 'New evidence:', 'File: plan/plan.md', 'Command: x', 'Output: y', '',
  '### B4', 'Action: DISPUTE', 'Peer response says nothing new.', 'New evidence:', 'File: evidence/ev-1.md:1', 'Command: cat evidence/ev-1.md', 'Output: ', '',
].join('\n');

test('only New evidence blocks are extracted; Action, Concede, Dispute and prose never come back', () => {
  const { blocks, malformed } = extractNewEvidence(REBUTTAL);
  assert.deepEqual(blocks, [{ claim: 'B1', file: 'plan/plan.md:12', command: 'grep -n rollback plan/plan.md', output: '12: rollback by snapshot\n13: restore time 10 min' }]);
  assert.deepEqual(malformed.map((m) => [m.claim, m.problem]), [['B3', 'File must be <path>:<line>'], ['B4', 'Output is empty']]);
  const rendered = renderNewEvidence(blocks, { A: 'X', B: 'Y' });
  assert.match(rendered, /^## NE1 \(claim Y1\)$/m);
  assert.doesNotMatch(rendered, /CONCEDE|DISPUTE|Action|You are right|wrong because|Rebuttals|from A/);
  assert.match(renderNewEvidence([], {}), /None\./);
  assert.match(renderNewEvidence([{ claim: null, file: 'a:1', command: 'c', output: 'o' }], { A: 'X' }), /claim unlinked/);
  assert.deepEqual(extractNewEvidence('```\nNew evidence:\nFile: a:1\nCommand: c\nOutput: o\n```\n').blocks, [], 'a fenced example is not a block');
});

test('#13 a rebuttal "### P<n>" block is tied back to the peer claim before the auditor copy relabels it', () => {
  const text = '### P1\nAction: DISPUTE\nNew evidence:\nFile: plan/plan.md:3\nCommand: grep x\nOutput: hit\n';
  assert.equal(extractNewEvidence(text).blocks[0].claim, null);
  const got = extractNewEvidence(text, { peer: 'B' }).blocks[0];
  assert.equal(got.claim, 'B1');
  assert.match(renderNewEvidence([got], { A: 'X', B: 'Y' }), /^## NE1 \(claim Y1\)$/m);
  assert.equal(extractNewEvidence(text.replace('P1', 'Re: P12'), { peer: 'A' }).blocks[0].claim, 'A12');
});

test('#3 an indented Action or Concede line ends the evidence block and never reaches the auditor copy', () => {
  const text = '### B1\nNew evidence:\nFile: p:1\nCommand: check\nOutput: ok\n  Action: Concede\n  - Dispute: yes\n';
  const { blocks } = extractNewEvidence(text);
  assert.equal(blocks[0].output, 'ok');
  assert.doesNotMatch(renderNewEvidence(blocks, { A: 'X', B: 'Y' }), /Concede|Dispute|Action/i);
});

test('#14 the seal also covers the claim ids and the claims text; a later edit or a dropped claim is caught', () => {
  const states = '## Obligation states\n- basis.approved: SATISFIED - basis/basis.md:2\n';
  const text = file(OBL, REC, states, '## A1 first claim', 'body', '## A2 second claim', 'more');
  const sealed = sealObligations(text);
  assert.deepEqual(sealed.claimIds, ['A1', 'A2']);
  assert.equal(verifySeal(text, sealed).ok, true);
  assert.match(verifySeal(text.replace('body', 'softened'), sealed).reason, /claims were changed after they were sealed/);
  assert.match(verifySeal(text.replace('## A2 second claim', '## A9 other'), sealed).reason, /claim list was changed/);
  assert.match(verifySeal(text, { sha256: sealed.sha256 }).reason, /no claims hash/);
  assert.match(verifySeal(text.replace(states, ''), sealed).reason, /claims were changed after they were sealed/, 'F5: the states and reconciliation sections are sealed too');
  assert.match(verifySeal(text.replace('| source->plan | O1 | S1 | |', '| source->plan | O1 | S9 | |'), sealed).reason, /claims were changed after they were sealed/);
});

test('F11 a reconciliation row whose To cell is a placeholder or names no known id is a gap, not a mapping', () => {
  const sealed = sealObligations(file(OBL));
  const table = (...rows) => file(OBL, '## Reconciliation', '| Direction | From | To | Explanation |', '|---|---|---|---|', ...rows);
  const r = reconcile(table('| source->plan | O1 | TBD | |', '| source->plan | O2 | todo | |', '| plan->source | S1 | ... | |', '| plan->source | S2 | … | |', '| plan->source | S3 | <obligation> | |', '| plan->source | S4 | Z9 | |'), sealed.obligations, { planSteps: ['S1', 'S2', 'S3', 'S4'] });
  assert.deepEqual(r.gaps.map((g) => g.item).sort(), ['O1', 'O2', 'S1', 'S2', 'S3', 'S4']);
  const unknownStep = reconcile(table('| source->plan | O1 | S7 | |', '| source->plan | O2 | S1 | |', '| plan->source | S1 | O1, O2 | |'), sealed.obligations, { planSteps: ['S1'] });
  assert.deepEqual(unknownStep.gaps.map((g) => [g.direction, g.item]), [['source->plan', 'O1']]);
  assert.deepEqual(reconcile(table('| source->plan | O1 | S1 | |', '| source->plan | O2 | S1 | |', '| plan->source | S1 | O1, O2 | |'), sealed.obligations, { planSteps: ['S1'] }).gaps, []);
});

test('F9 a states section counts only lines with a known state for a policy obligation', () => {
  const ids = ['scope', 'owners'];
  const only = (...lines) => file(OBL, '## Obligation states', ...lines);
  assert.deepEqual(checkProposedStates(only('- scope: SATISFIED - x'), { ids }), []);
  assert.match(checkProposedStates(only('- scope: GREEN - x'), { ids }).join('|'), /unknown state "GREEN" for scope/);
  assert.match(checkProposedStates(only('- other.id: SATISFIED - x'), { ids }).join('|'), /proposes no state for a policy obligation/);
  assert.match(checkProposedStates(only('- scope: NOTE - x', '- owners: SATISFIED - x'), { ids }).join('|'), /unknown state "NOTE"/);
});

test('F4 a heading without a claim id, or the prose "Result matches", does not keep the earlier claim for the next evidence block', () => {
  const block = 'New evidence:\nFile: p:1\nCommand: c\nOutput: o\n';
  assert.equal(extractNewEvidence(`### B1\nAction: DISPUTE\n## Closing notes\n${block}`).blocks[0].claim, null);
  assert.equal(extractNewEvidence(`### B1\nResult matches what A2 saw\n${block}`).blocks[0].claim, 'B1');
  assert.equal(extractNewEvidence(`Re: B3\n${block}`).blocks[0].claim, 'B3');
  assert.equal(extractNewEvidence(`Rebuttal to A5: x\n${block}`).blocks[0].claim, null);
});

test('F2 evidence blocks are relabelled to the anonymous ids in File, Command and Output too', () => {
  const out = renderNewEvidence([{ claim: 'A1', file: 'plan/plan.md:3', command: 'grep A1 plan.md', output: 'B2 says A1 is wrong' }], { A: 'Y', B: 'X' });
  assert.match(out, /claim Y1/);
  assert.doesNotMatch(out, /\b[AB]\d/);
  assert.match(out, /Output: X2 says Y1 is wrong/);
});

test('#14 plan steps without a plan->source row are gaps; a table that names them all is clean', () => {
  const sealed = sealObligations(file(OBL, REC));
  assert.deepEqual(reconcile(file(OBL, REC), sealed.obligations, { planSteps: ['S1'] }).gaps, []);
  const gaps = reconcile(file(OBL, REC), sealed.obligations, { planSteps: ['S1', 'S2', 'S3'] }).gaps;
  assert.deepEqual(gaps.map((g) => [g.id, g.item, g.kind]), [['R1', 'S2', 'plan step not reconciled'], ['R2', 'S3', 'plan step not reconciled']]);
  assert.deepEqual(reconcile(file(OBL, REC), sealed.obligations, { planSteps: null }).gaps, [], 'a free-text plan has no step inventory');
});

test('#14 an empty or missing "## Obligation states" section is a problem, not an empty proposal', () => {
  assert.deepEqual(checkProposedStates(file(OBL, REC, '## Obligation states', '- scope: SATISFIED - x')), []);
  assert.match(checkProposedStates(file(OBL, REC, '## Obligation states', 'nothing here')).join('|'), /proposes no state/);
  assert.match(checkProposedStates(file(OBL, REC)).join('|'), /no "## Obligation states" section/);
});
