// blueprint-trace: requirement-to-step trace, both directions, structure only (no model).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { traceBlueprint, compareToPrevious, formatText } from '../blueprint-trace.mjs';
import { checkPlan } from '../plan-check.mjs';

const CLI = fileURLToPath(new URL('../blueprint-trace.mjs', import.meta.url));
const nl = '\n';

const REQ_HEAD = '| Id | Requirement | Source |\n|---|---|---|\n';
const STEP_HEAD = '| Id | Step | Reason | Check | Expected result | Recovery strategy | Depends on | Paths | Serves |\n|---|---|---|---|---|---|---|---|---|\n';
const reqRow = (id, text = `the system does ${id}`, src = 'design.md:3-4') => `| ${id} | ${text} | ${src} |`;
const stepRow = (id, serves, dep = 'none') => `| ${id} | do ${id} | why | cmd | ok | Reverse | ${dep} | NEW:src/${id}.js | ${serves} |`;

function plan({ reqs = [reqRow('R1'), reqRow('R2')], steps = [stepRow('1', 'R1'), stepRow('2', 'R2', '1')], reqIntro = '', stepsIntro = '' } = {}) {
  return [
    '# Implementation plan: sample', '', 'Plan kind: implementation', '',
    '## Scope', 'Build the sample.', '', '## Owners', 'Team A.', '',
    '## Requirements', reqIntro, reqs.length ? REQ_HEAD + reqs.join(nl) : '', '',
    '## Revisions', 'design r1', '', '## Prerequisites', 'node --version', '', '## Assumptions', 'none made', '', '## Open risks', 'none known', '',
    '## Steps', stepsIntro, steps.length ? STEP_HEAD + steps.join(nl) : '', '',
  ].join(nl);
}
const errs = (r, code) => r.problems.filter((p) => p.severity === 'error' && (!code || p.code === code));
const tmp = () => mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'bp-trace-'));

test('full coverage passes and lists each requirement with its steps', () => {
  const r = traceBlueprint(plan());
  assert.deepEqual(errs(r), []);
  assert.equal(r.ok, true);
  assert.deepEqual(r.requirements.map((q) => [q.id, q.steps]), [['R1', ['1']], ['R2', ['2']]]);
  assert.deepEqual(r.steps.map((s) => [s.id, s.serves]), [['1', ['R1']], ['2', ['R2']]]);
});

test('a requirement with no step fails', () => {
  const r = traceBlueprint(plan({ reqs: [reqRow('R1'), reqRow('R2'), reqRow('R3')] }));
  assert.equal(r.ok, false);
  assert.deepEqual(errs(r, 'req-uncovered').map((p) => p.requirement), ['R3']);
});

test('a step with no Serves entry fails', () => {
  const r = traceBlueprint(plan({ steps: [stepRow('1', 'R1'), stepRow('2', '<R-ids>', '1'), stepRow('3', 'none', '2')] }));
  assert.deepEqual(errs(r, 'step-serves-empty').map((p) => p.step), ['2', '3']);
});

test('Serves naming an unknown id fails', () => {
  const r = traceBlueprint(plan({ steps: [stepRow('1', 'R1, R9'), stepRow('2', 'R2', '1')] }));
  assert.deepEqual(errs(r, 'serves-unknown-id').map((p) => p.token), ['R9']);
});

test('Serves token that is not an R-id fails the same way', () => {
  const r = traceBlueprint(plan({ steps: [stepRow('1', 'R1 and speed'), stepRow('2', 'R2', '1')] }));
  assert.ok(errs(r, 'serves-unknown-id').length >= 1);
});

test('duplicate requirement id fails', () => {
  const r = traceBlueprint(plan({ reqs: [reqRow('R1'), reqRow('R1', 'again'), reqRow('R2')] }));
  assert.equal(errs(r, 'req-id-duplicate').length, 1);
});

test('requirement id that is not R<number> fails', () => {
  const r = traceBlueprint(plan({ reqs: [reqRow('R1'), reqRow('REQ-2')] }));
  assert.equal(errs(r, 'req-id-invalid').length, 1);
});

test('requirement with an empty source span fails', () => {
  const r = traceBlueprint(plan({ reqs: [reqRow('R1', 'text', ''), reqRow('R2')] }));
  assert.equal(errs(r, 'req-source-missing').length, 1);
});

test('no Steps table fails', () => {
  const r = traceBlueprint(plan({ steps: [] }));
  assert.equal(errs(r, 'steps-table-missing').length, 1);
  assert.equal(r.ok, false);
});

test('Steps table without a Serves column fails', () => {
  const text = plan().replace(' | Serves |', ' |').replace('|---|---|---|---|---|---|---|---|---|', '|---|---|---|---|---|---|---|---|').replace(/ \| R1 \|$/m, ' |').replace(/ \| R2 \|$/m, ' |');
  const r = traceBlueprint(text);
  assert.equal(errs(r, 'serves-column-missing').length, 1);
});

test('no Requirements table fails', () => {
  assert.equal(errs(traceBlueprint(plan({ reqs: [] })), 'requirements-table-missing').length, 1);
  assert.equal(errs(traceBlueprint('# p\n\n## Steps\n\n' + STEP_HEAD + stepRow('1', 'R1')), 'requirements-section-missing').length, 1);
});

test('R-ids inside a fenced block are ignored', () => {
  const text = plan({ reqIntro: '```' + nl + REQ_HEAD + reqRow('R7') + nl + '```' });
  const r = traceBlueprint(text);
  assert.deepEqual(r.requirements.map((q) => q.id), ['R1', 'R2']);
});

test('BOM and CRLF input read the same', () => {
  const a = traceBlueprint(plan());
  const b = traceBlueprint('﻿' + plan().replace(/\n/g, '\r\n'));
  assert.deepEqual(b.requirements, a.requirements);
  assert.deepEqual(b.steps, a.steps);
  assert.equal(b.ok, true);
});

test('a plan with a Serves column still passes plan-check', () => {
  const r = checkPlan(plan(), { kind: 'implementation' });
  assert.deepEqual(r.problems.filter((p) => p.severity === 'error'), []);
});

test('design given: source spans are checked against the design and its digest is recorded', () => {
  const design = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join(nl);
  const ok = traceBlueprint(plan(), { designText: design, designFile: 'design.md' });
  assert.deepEqual(errs(ok), []);
  assert.match(ok.design.sha256, /^[0-9a-f]{64}$/);
  assert.equal(ok.design.lines, 10);
  const far = traceBlueprint(plan({ reqs: [reqRow('R1', 't', 'design.md:40-41'), reqRow('R2')] }), { designText: design });
  assert.equal(errs(far, 'req-source-range').length, 1);
  const vague = traceBlueprint(plan({ reqs: [reqRow('R1', 't', 'section 2'), reqRow('R2')] }), { designText: design });
  assert.equal(errs(vague, 'req-source-span').length, 1);
});

test('the text output says it proves structure only and gives no headline', () => {
  const text = formatText(traceBlueprint(plan()));
  assert.match(text, /structure only/);
  assert.match(text, /cannot see a requirement/);
  assert.doesNotMatch(text, /READY|NO GO|APPROVED/);
});

test('revise: a removed or changed requirement needs a reason; an added one is a note', () => {
  const before = traceBlueprint(plan());
  const after = traceBlueprint(plan({ reqs: [reqRow('R1', 'changed words'), reqRow('R3')], steps: [stepRow('1', 'R1'), stepRow('2', 'R3', '1')] }));
  const bad = compareToPrevious(before, after, '');
  assert.deepEqual(bad.filter((p) => p.severity === 'error').map((p) => [p.code, p.requirement]).sort(), [['req-changed', 'R1'], ['req-removed', 'R2']]);
  assert.ok(bad.some((p) => p.severity === 'note' && p.code === 'req-added' && p.requirement === 'R3'));
  const good = compareToPrevious(before, after, '- R1: reworded after finding F-2\n- R2: dropped, owner agreed\n');
  assert.deepEqual(good.filter((p) => p.severity === 'error'), []);
  const empty = compareToPrevious(before, after, '- R1:\n- R2: \n');
  assert.equal(empty.filter((p) => p.severity === 'error').length, 2);
});

test('revise: stable ids with the same text give no problem', () => {
  const a = traceBlueprint(plan());
  assert.deepEqual(compareToPrevious(a, traceBlueprint(plan()), ''), []);
});

test('each shipped template has the Requirements table and Serves column the trace reads', () => {
  const dir = fileURLToPath(new URL('../../references/plan-templates/', import.meta.url));
  for (const name of ['implementation', 'change', 'recovery']) {
    const text = readFileSync(path.join(dir, `${name}.md`), 'utf8').replace(/<R1>/g, 'R1').replace(/<R-ids>/g, 'R1').replace(/<design file:lines>/g, 'design.md:1').replace(/<requirement>/g, 'a requirement');
    const r = traceBlueprint(text);
    assert.deepEqual(r.requirements.map((q) => q.id), ['R1'], name);
    assert.deepEqual(r.steps.map((s) => s.serves), [['R1'], ['R1']], name);
    assert.equal(errs(r).length, 0, `${name}: ${JSON.stringify(errs(r))}`);
  }
});

test('CLI: exit 0 clean, 1 with errors, 2 usage; writes json and text', () => {
  const dir = tmp();
  try {
    const good = path.join(dir, 'good.md');
    const bad = path.join(dir, 'bad.md');
    writeFileSync(good, plan());
    writeFileSync(bad, plan({ reqs: [reqRow('R1'), reqRow('R2'), reqRow('R3')] }));
    const json = path.join(dir, 'trace.json');
    const txt = path.join(dir, 'trace.txt');
    const ok = spawnSync(process.execPath, [CLI, good, '--json', json, '--text', txt, '--quiet'], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(readFileSync(json, 'utf8')).ok, true);
    assert.match(readFileSync(txt, 'utf8'), /structure only/);
    assert.equal(spawnSync(process.execPath, [CLI, bad], { encoding: 'utf8' }).status, 1);
    assert.equal(spawnSync(process.execPath, [CLI], { encoding: 'utf8' }).status, 2);
    assert.equal(spawnSync(process.execPath, [CLI, path.join(dir, 'missing.md')], { encoding: 'utf8' }).status, 2);
    const prev = path.join(dir, 'prev.md');
    writeFileSync(prev, plan({ reqs: [reqRow('R1'), reqRow('R2'), reqRow('R3')], steps: [stepRow('1', 'R1'), stepRow('2', 'R2', '1'), stepRow('3', 'R3', '2')] }));
    assert.equal(spawnSync(process.execPath, [CLI, good, '--previous', prev], { encoding: 'utf8' }).status, 1);
    const reasons = path.join(dir, 'questions.md');
    writeFileSync(reasons, '- R3: dropped by owner decision\n');
    assert.equal(spawnSync(process.execPath, [CLI, good, '--previous', prev, '--reasons', reasons], { encoding: 'utf8' }).status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a requirement written in prose outside the table fails', () => {
  const r = traceBlueprint(plan({ reqIntro: 'R3: the system must also do R3 (not in the table).' }));
  assert.equal(r.ok, false);
  assert.equal(errs(r, 'requirements-id-outside-table').length, 1);
});

test('R-ids inside an HTML comment or a fence in Requirements are ignored', () => {
  const r = traceBlueprint(plan({ reqIntro: '<!-- R1, R2, R9 are examples -->' + nl + '```' + nl + 'R8' + nl + '```' }));
  assert.deepEqual(errs(r), []);
});

test('a second requirements table, also under a subheading, fails', () => {
  const second = '### More' + nl + REQ_HEAD + reqRow('R3') + nl;
  const r = traceBlueprint(plan({ reqIntro: second }));
  assert.equal(r.ok, false);
  assert.equal(errs(r, 'requirements-table-multiple').length, 1);
});

test('a second Steps table fails in the trace too', () => {
  const r = traceBlueprint(plan({ stepsIntro: STEP_HEAD + stepRow('9', 'R1') + nl }));
  assert.equal(errs(r, 'steps-table-multiple').length, 1);
});

test('source span: the file name must be the design file', () => {
  const design = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join(nl);
  const wrong = traceBlueprint(plan({ reqs: [reqRow('R1', 't', 'unrelated.md:2'), reqRow('R2')] }), { designText: design, designFile: 'C:\\work\\design.md' });
  assert.equal(errs(wrong, 'req-source-file').length, 1);
  const right = traceBlueprint(plan({ reqs: [reqRow('R1', 't', 'design.md:2'), reqRow('R2')] }), { designText: design, designFile: 'C:\\work\\design.md' });
  assert.deepEqual(errs(right), []);
});

test('source span: the end line is checked, not only the start', () => {
  const design = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join(nl);
  const r = traceBlueprint(plan({ reqs: [reqRow('R1', 't', 'design.md:9-40'), reqRow('R2')] }), { designText: design, designFile: 'design.md' });
  assert.equal(errs(r, 'req-source-range').length, 1);
  const backwards = traceBlueprint(plan({ reqs: [reqRow('R1', 't', 'design.md:6-4'), reqRow('R2')] }), { designText: design, designFile: 'design.md' });
  assert.equal(errs(backwards, 'req-source-range').length, 1);
});

test('step ids that differ only in case are duplicates', () => {
  const r = traceBlueprint(plan({ steps: [stepRow('S1', 'R1'), stepRow('s1', 'R2')] }));
  assert.equal(errs(r, 'step-id-duplicate').length, 1);
});

test('an empty Requirements table is an error', () => {
  const r = traceBlueprint(plan({ reqs: [] }).replace('## Requirements', '## Requirements' + nl + REQ_HEAD));
  assert.equal(r.ok, false);
  assert.equal(errs(r, 'requirements-empty').length, 1);
});

// A design whose "Proposed change" lists numbered obligations: line 4 is obligation 1, line 5 is 2, line 6 is 3.
const OBLIGATIONS = ['# Design', '', '## Proposed change', '1. Correct the vendor wording.', '2. Keep the unknown-outcome warning.', '3. Keep the rollback.', '', '## Risks', 'none'].join(nl);
const traceWith = (reqs, designText = OBLIGATIONS) => traceBlueprint(plan({ reqs, steps: reqs.map((_, i) => stepRow(String(i + 1), `R${i + 1}`)) }), { designText, designFile: 'design.md' });

test('obligations: each numbered obligation with its own requirement passes', () => {
  const r = traceWith([reqRow('R1', 'fix wording', 'design.md:4'), reqRow('R2', 'keep warning', 'design.md:5'), reqRow('R3', 'keep rollback', 'design.md:6')]);
  assert.deepEqual(errs(r), []);
  assert.deepEqual(r.obligations.map((o) => [o.n, o.requirements]), [[1, ['R1']], [2, ['R2']], [3, ['R3']]]);
});

test('obligations: a numbered obligation no requirement cites is an error', () => {
  const r = traceWith([reqRow('R1', 'fix wording', 'design.md:4'), reqRow('R2', 'keep warning', 'design.md:5')]);
  assert.deepEqual(errs(r, 'design-obligation-uncovered').map((p) => p.obligation), [3]);
  assert.equal(r.ok, false);
});

test('obligations: one broad span over several obligations does not cover them', () => {
  const r = traceWith([reqRow('R1', 'fix wording', 'design.md:4-6')]);
  assert.equal(errs(r, 'req-span-several-obligations').length, 1);
  assert.deepEqual(errs(r, 'design-obligation-uncovered').map((p) => p.obligation), [1, 2, 3]);
});

test('obligations: one requirement may cover several when it names each one', () => {
  const r = traceWith([reqRow('R1', 'fix wording, keep warning and rollback (obligations 1, 2, 3)', 'design.md:4-6')]);
  assert.deepEqual(errs(r), []);
  const partial = traceWith([reqRow('R1', 'fix wording (obligations 1, 2)', 'design.md:4-6')]);
  assert.equal(errs(partial, 'req-span-several-obligations').length, 1);
});

test('obligations: numbers that repeat (lists that restart at 1) are not checked and never count as covered', () => {
  const restart = ['# Design', '## Proposed change', '### Part A', '1. one', '2. two', '### Part B', '1. three'].join(nl);
  const r = traceWith([reqRow('R1', 'all of it (obligations 1, 2)', 'design.md:4-7')], restart);
  assert.deepEqual(errs(r), []);
  assert.equal(r.obligations, null);
  assert.match(r.problems.find((p) => p.code === 'design-obligations-unchecked').message, /repeat/);
});

test('obligations: a design with no numbered Proposed change list is not checked, and says so', () => {
  const r = traceWith([reqRow('R1', 'fix wording', 'design.md:2')], ['# Design', 'line 2', 'line 3'].join(nl));
  assert.deepEqual(errs(r), []);
  assert.equal(r.problems.filter((p) => p.code === 'design-obligations-unchecked').length, 1);
  assert.equal(r.obligations, null);
  assert.match(formatText(r), /completeness .*not checked/i);
});
