// plan-check: structure, paths, cycles, indicators and the section 4 timing rules, including the worked example.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPlan, formatText, parseMinutes, parseTime, requiredSections } from '../plan-check.mjs';

const CLI = fileURLToPath(new URL('../plan-check.mjs', import.meta.url));
const TEMPLATES = fileURLToPath(new URL('../../references/plan-templates/', import.meta.url));
const nl = '\n';

const SECTION_TEXT = 'Filled in with real text.';
const sectionsFor = (kind, skip = []) => requiredSections(kind).filter((n) => n !== 'Steps' && n !== 'Timing' && !skip.includes(n)).map((n) => `## ${n}${nl}${SECTION_TEXT}${nl}`).join(nl);
const table = (header, rows) => [`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join(nl);

const stepRow = (id, o = {}) => [id, o.step ?? `do ${id}`, o.reason ?? 'because', o.check ?? 'cmd', o.expected ?? 'ok', o.rec ?? 'Reverse', o.dep ?? 'none', o.target ?? 'sys'];
const STEP_HEAD = ['Id', 'Step', 'Reason', 'Check', 'Expected result', 'Recovery strategy', 'Depends on', 'Target'];

// The section 4 worked example: window 22:00-03:00, outage 01:00 + 90 min, E 8, V 15, C 10.
const WORKED = {
  windowStart: '22:00', windowEnd: '03:00', outageStart: '01:00', allowed: '90', other: 'none', start: '23:30', E: '8', V: '15', Vf: '10', C: '10', go: 'none', obsDefault: '01:00',
  steps: [{ id: '1', d: 40, R: 5 }, { id: '2', d: 40, R: 10 }, { id: '3', d: 35, R: 35 }],
};

function changePlan(o = {}) {
  const w = { ...WORKED, ...o };
  const steps = w.steps.map((s) => stepRow(s.id, { rec: s.rec, dep: s.dep }));
  const params = [['Window start', w.windowStart], ['Window end', w.windowEnd], ['Earliest outage start', w.outageStart], ['Allowed outage (min)', w.allowed],
    ['Other deadlines', w.other], ['Planned start', w.start], ['E (min)', w.E], ['V (min)', w.V], ['Vf (min)', w.Vf], ['C (min)', w.C], ['Go/no-go time', w.go]];
  const perStep = w.steps.map((s) => [s.id, String(s.d), s.R === undefined ? '' : String(s.R), s.obs ?? w.obsDefault]);
  return [`# Change${nl}`, 'Plan kind: change', '', sectionsFor('change'), '## Steps', table(STEP_HEAD, steps), '', '## Timing', table(['Parameter', 'Value'], params), '',
    table(['Step', 'd (min)', 'R (min)', 'Trigger observable by'], perStep), ''].join(nl);
}
const check = (text, opts) => checkPlan(text, opts);
const errors = (r, code) => r.problems.filter((p) => p.severity === 'error' && (!code || p.code === code));

test('section 4 worked example: step 3 FAILED 3 min late, step 2 fits, A(k) 01:47 and 01:22', () => {
  const r = check(changePlan());
  assert.equal(r.timing.D, '02:30');
  const [s1, s2, s3] = r.timing.rules['1'].steps;
  assert.equal(s1.fits, true);
  assert.equal(s2.id, '2');
  assert.equal(s2.T, '00:50');
  assert.equal(s2.sum, '01:33');
  assert.equal(s2.A, '01:47');
  assert.equal(s2.fits, true);
  assert.equal(s3.T, '01:25');
  assert.equal(s3.sum, '02:33');
  assert.equal(s3.A, '01:22');
  assert.equal(s3.fits, false);
  assert.equal(s3.lateByMin, 3);
  assert.equal(r.timing.rules['1'].status, 'fail');
  assert.equal(r.timing.status, 'fail');
  assert.equal(r.timing.criticalPathTiming, 'FAILED');
  assert.equal(errors(r, 'rule-1').length, 1);
  assert.equal(r.noHeadline, true);
  assert.equal(Object.hasOwn(r, 'headline'), false);
});

test('rule 1 passes when the plan starts earlier, and rule 2 passes', () => {
  const r = check(changePlan({ start: '23:00' }));
  assert.deepEqual(errors(r), []);
  assert.equal(r.timing.rules['1'].status, 'pass');
  assert.equal(r.timing.rules['2'].status, 'pass');
  assert.equal(r.timing.status, 'pass');
  assert.equal(r.timing.criticalPathTiming, 'ok');
  assert.equal(r.timing.rules['3'].status, 'not-applicable');
});

test('deadline is the earliest of window end, outage end and other deadlines', () => {
  assert.equal(check(changePlan({ other: '02:00' })).timing.D, '02:00');
  assert.equal(check(changePlan({ outageStart: 'none', allowed: 'none' })).timing.D, '03:00');
  assert.equal(check(changePlan({ other: 'freeze 01:45, 02:10' })).timing.D, '01:45');
  assert.match(check(changePlan()).timing.deadlineSource, /outage/);
});

test('rule 1 abort trigger must be observable by A(k)', () => {
  const steps = [{ id: '1', d: 40, R: 5, obs: '01:00' }, { id: '2', d: 40, R: 10, obs: '01:47' }, { id: '3', d: 35, R: 35, obs: '01:20' }];
  const early = check(changePlan({ start: '23:00', steps }));
  assert.equal(early.timing.rules['1'].status, 'pass');
  assert.equal(early.timing.rules['1'].steps[1].observableBy, '01:47');
  const late = check(changePlan({ start: '23:00', steps: steps.map((s) => (s.id === '2' ? { ...s, obs: '01:48' } : s)) }));
  assert.equal(late.timing.rules['1'].status, 'fail');
  assert.equal(errors(late, 'rule-1-trigger').length, 1);
});

test('rule 2 fails when the forward path with Vf and C ends after D', () => {
  const r = check(changePlan({ start: '23:00', Vf: '90' }));
  assert.equal(r.timing.rules['2'].status, 'fail');
  assert.equal(r.timing.rules['2'].lateByMin, 5);
  assert.equal(errors(r, 'rule-2').length, 1);
});

const withP = (go, overrides = {}) => changePlan({
  start: '23:00', go,
  steps: [{ id: '1', d: 40, R: 5 }, { id: '2', d: 40, R: 10, rec: 'Irreversible' }, { id: '3', d: 20 }],
  ...overrides,
});

test('rule 3: a point of no return with a go/no-go time before it passes; rule 1 stops at P', () => {
  const r = check(withP('23:40'));
  assert.equal(r.timing.P, '2');
  assert.deepEqual(errors(r), []);
  assert.equal(r.timing.rules['3'].status, 'pass');
  assert.equal(r.timing.rules['1'].steps.length, 1);
  assert.equal(r.timing.rules['3'].go, '01:00');
});

test('rule 3: no go/no-go time fails, a late one fails, a go condition that overruns D fails', () => {
  assert.equal(errors(check(withP('none')), 'rule-3-no-go-no-go').length, 1);
  assert.equal(check(withP('none')).timing.rules['3'].status, 'fail');
  assert.equal(errors(check(withP('00:30')), 'rule-3-late').length, 1);
  assert.equal(errors(check(withP('23:39')), 'rule-3-early').length, 1);
  assert.equal(check(withP('23:41')).timing.rules['3'].status, 'fail');
  const overrun = check(withP('23:40', { steps: [{ id: '1', d: 40, R: 5 }, { id: '2', d: 40, R: 10, rec: 'Fail forward' }, { id: '3', d: 140 }], Vf: '5' }));
  assert.equal(errors(overrun, 'rule-3-go-condition').length, 1);
  assert.equal(overrun.timing.P, '2');
});

test('rule 3: first step with Fail forward is the point of no return', () => {
  const r = check(changePlan({ start: '23:00', go: '23:00', steps: [{ id: '1', d: 30, rec: 'Fail forward' }, { id: '2', d: 30 }] }));
  assert.equal(r.timing.P, '1');
  assert.equal(r.timing.rules['1'].status, 'not-applicable');
  assert.equal(r.timing.rules['3'].status, 'pass');
});

const recoveryPlan = ({ rtoA = '60', rtoB = '120', dB = 50 } = {}) => [
  '# Recovery', 'Plan kind: recovery', '', sectionsFor('recovery'),
  '## Steps', table([...STEP_HEAD.slice(0, 2), 'Service', ...STEP_HEAD.slice(2)], [
    ['1', 's1', 'dbA', 'r', 'c', 'e', 'Restore', 'none', 't'], ['2', 's2', 'appA', 'r', 'c', 'e', 'Restore', '1', 't'], ['3', 's3', 'appB', 'r', 'c', 'e', 'Restore', '2', 't']]), '',
  '## Timing', table(['Parameter', 'Value'], [['Declaration time', '10:00'], ['Vf (min)', '5'], ['C (min)', '5']]), '',
  table(['Service', 'RTO (min)', 'RPO (min)'], [['dbA', rtoA, '15'], ['appA', '90', '15'], ['appB', rtoB, '15']]), '',
  table(['Step', 'd (min)'], [['1', '30'], ['2', '30'], ['3', String(dB)]]), ''].join(nl);

test('rule 4: each service is checked against declaration time plus its own RTO, no window needed', () => {
  const ok = check(recoveryPlan());
  assert.deepEqual(errors(ok), []);
  assert.equal(ok.timing.rules['4'].status, 'pass');
  assert.deepEqual(ok.timing.rules['4'].services.map((s) => [s.service, s.D, s.finish]), [['dbA', '11:00', '10:40'], ['appA', '11:30', '11:10'], ['appB', '12:00', '12:00']]);
  const tight = check(recoveryPlan({ dB: 51 }));
  assert.equal(tight.timing.rules['4'].status, 'fail');
  assert.deepEqual(tight.timing.rules['4'].services.map((s) => s.fits), [true, true, false]);
  assert.equal(errors(tight, 'rule-4').length, 1);
  const first = check(recoveryPlan({ rtoA: '39' }));
  assert.deepEqual(first.timing.rules['4'].services.map((s) => s.fits), [false, true, true]);
  assert.equal(first.timing.rules['2'].status, 'not-applicable');
});

test('rule 4: a service with no RTO row or no steps is reported', () => {
  const text = recoveryPlan().replace('| appB | 120 | 15 |', '| other | 120 | 15 |');
  const r = check(text);
  assert.ok(errors(r, 'service-unknown').length === 1);
  assert.ok(errors(r, 'timing-incomplete').length >= 1);
});

test('malformed timing values give incomplete, not a pass or a crash', () => {
  for (const [field, value] of [['E', 'soon'], ['windowEnd', '25:99'], ['allowed', '-5'], ['start', 'noon'], ['Vf', ''], ['go', 'x']]) {
    const r = check(changePlan({ start: '23:00', [field]: value }));
    if (field === 'go') { assert.equal(r.timing.status, 'pass'); continue; }
    assert.equal(r.timing.status, 'incomplete', field);
    assert.ok(errors(r, 'timing-incomplete').length >= 1, field);
    assert.equal(r.timing.criticalPathTiming, 'incomplete');
  }
  const badStep = check(changePlan({ start: '23:00' }).replace('| 2 | 40 | 10 |', '| 2 | forty | 10 |'));
  assert.equal(badStep.timing.status, 'incomplete');
  const missingRow = check(changePlan({ start: '23:00' }).replace(/\| 3 \| 35 \| 35 \| 01:00 \|\n?/, ''));
  assert.equal(missingRow.timing.status, 'incomplete');
  assert.match(missingRow.timing.missing.join(' '), /step 3 has no row/);
});

test('window end equal to window start, and planned start after the window, are refused', () => {
  assert.equal(check(changePlan({ start: '23:00', windowEnd: '22:00' })).timing.status, 'incomplete');
  assert.equal(check(changePlan({ start: '03:30' })).timing.status, 'incomplete');
});

test('ISO date times cross midnight and agree with clock times', () => {
  const r = check(changePlan({ windowStart: '2026-12-15 22:00', windowEnd: '2026-12-16 03:00', outageStart: '2026-12-16 01:00', start: '2026-12-15 23:30', obsDefault: '2026-12-16 01:00' }));
  assert.equal(r.timing.D, '2026-12-16 02:30');
  assert.equal(r.timing.rules['1'].steps[2].lateByMin, 3);
});

test('rollback time that shrinks is a note, not an error', () => {
  const r = check(changePlan({ start: '23:00', steps: [{ id: '1', d: 40, R: 20 }, { id: '2', d: 40, R: 10 }, { id: '3', d: 35, R: 35 }] }));
  assert.equal(r.problems.filter((p) => p.code === 'rollback-shrinks').length, 1);
  assert.deepEqual(errors(r), []);
});

test('parseMinutes and parseTime', () => {
  assert.equal(parseMinutes('35'), 35);
  assert.equal(parseMinutes('35 min'), 35);
  assert.equal(parseMinutes('1h 30m'), 90);
  assert.equal(parseMinutes('2h'), 120);
  assert.equal(parseMinutes('soon'), null);
  assert.equal(parseMinutes(''), null);
  assert.deepEqual(parseTime('01:05'), { tod: 65, days: 0 });
  assert.deepEqual(parseTime('01:05 (+1d)'), { tod: 65, days: 1 });
  assert.equal(parseTime('24:00'), null);
  assert.equal(parseTime('1:7'), null);
});

// ---- structure ----
const implPlan = ({ rows, repo } = {}) => [
  '# Impl', 'Plan kind: implementation', '', sectionsFor('implementation'), '## Steps',
  table([...STEP_HEAD, 'Paths'], rows ?? [[...stepRow('1'), 'NEW:src/a.js'], [...stepRow('2', { dep: '1' }), 'src/b.js']]), ''].join(nl);

test('implementation plan: paths exist or are NEW relative to --repo', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'plancheck-'));
  try {
    mkdirSync(path.join(dir, 'src'));
    writeFileSync(path.join(dir, 'src', 'b.js'), 'x');
    const ok = check(implPlan(), { repo: dir });
    assert.deepEqual(errors(ok), []);
    assert.deepEqual(ok.paths.map((p) => p.status), ['new', 'exists']);
    assert.equal(ok.timing.applicable, false);
    const missing = check(implPlan({ rows: [[...stepRow('1'), 'src/nope.js']] }), { repo: dir });
    assert.equal(errors(missing, 'path-missing').length, 1);
    const outside = check(implPlan({ rows: [[...stepRow('1'), '../escape.js']] }), { repo: dir });
    assert.equal(errors(outside, 'path-outside-repo').length, 1);
    const newButExists = check(implPlan({ rows: [[...stepRow('1'), 'NEW:src/b.js']] }), { repo: dir });
    assert.equal(newButExists.paths[0].status, 'new-but-exists');
    assert.deepEqual(errors(newButExists), []);
    const unchecked = check(implPlan());
    assert.deepEqual(unchecked.paths.map((p) => p.status), ['new', 'unchecked']);
    assert.equal(errors(check(implPlan({ rows: [[...stepRow('1'), '']] })), 'paths-missing').length, 1);
    assert.deepEqual(errors(check(implPlan({ rows: [[...stepRow('1'), 'none']] }))), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('step ids that differ only in case are duplicates', () => {
  const r = check(changePlan().replace(/## Steps[\s\S]*?\n\n## Timing/, `## Steps${nl}${table(STEP_HEAD, [stepRow('S1'), stepRow('s1')])}${nl}${nl}## Timing`));
  assert.equal(errors(r, 'step-id-duplicate').length, 1);
});

test('each step needs id, reason, check, expected result and a known recovery strategy', () => {
  const rows = [stepRow('1', { reason: '' }), stepRow('2', { check: '<cmd>' }), stepRow('3', { expected: 'TBD' }), stepRow('4', { rec: 'Undo' }), stepRow('5', { rec: '' }), stepRow('', {}), stepRow('1')];
  const r = check(changePlan().replace(/## Steps[\s\S]*?\n\n## Timing/, `## Steps${nl}${table(STEP_HEAD, rows)}${nl}${nl}## Timing`));
  assert.equal(errors(r, 'step-field-missing').length, 4);
  assert.equal(errors(r, 'strategy-unknown').length, 1);
  assert.equal(errors(r, 'step-id-missing').length, 1);
  assert.equal(errors(r, 'step-id-duplicate').length, 1);
  assert.match(errors(r, 'strategy-unknown')[0].message, /Reverse, Restore, Reconcile, Fail forward, Irreversible/);
});

test('recovery strategies are accepted in any case and with a hyphen', () => {
  const rows = ['reverse', 'RESTORE', 'Reconcile', 'fail-forward', 'irreversible'].map((rec, i) => stepRow(String(i + 1), { rec }));
  const r = check(implPlan({ rows: rows.map((x) => [...x, 'none']) }));
  assert.deepEqual(r.steps.map((s) => s.recovery), ['Reverse', 'Restore', 'Reconcile', 'Fail forward', 'Irreversible']);
});

test('dependency cycle, unknown dependency and a dependency listed later', () => {
  const run = (rows) => check(implPlan({ rows: rows.map((x) => [...x, 'none']) }));
  const cyc = run([stepRow('1', { dep: '3' }), stepRow('2', { dep: '1' }), stepRow('3', { dep: '2' })]);
  assert.equal(errors(cyc, 'dependency-cycle').length, 1);
  assert.match(errors(cyc, 'dependency-cycle')[0].message, /1 -> 3 -> 2 -> 1|2 -> 1 -> 3 -> 2|3 -> 2 -> 1 -> 3/);
  assert.equal(errors(run([stepRow('1', { dep: '1' })]), 'dependency-cycle').length, 1);
  assert.equal(errors(run([stepRow('1', { dep: '9' })]), 'dependency-unknown').length, 1);
  const later = run([stepRow('1', { dep: '2' }), stepRow('2')]);
  assert.equal(later.problems.filter((p) => p.code === 'dependency-after').length, 1);
  assert.equal(errors(later, 'dependency-cycle').length, 0);
  assert.equal(errors(run([stepRow('1'), stepRow('2', { dep: '1, ' })]), 'dependency-unknown').length, 0);
});

test('required sections: missing and placeholder-only sections are reported, per plan kind', () => {
  const text = changePlan().replace(/## Owners[\s\S]*?(?=## Requirements)/, '').replace(/## Communication\n[^\n]*\n/, '## Communication\n<who>\n');
  const r = check(text);
  assert.equal(errors(r, 'section-missing').length, 1);
  assert.match(errors(r, 'section-missing')[0].message, /Owners/);
  assert.equal(errors(r, 'section-empty').length, 1);
  assert.ok(requiredSections('implementation').includes('Prerequisites'));
  assert.ok(!requiredSections('implementation').includes('Timing'));
  assert.ok(requiredSections('recovery').includes('Failback'));
  assert.ok(requiredSections('change').includes('Approval authority'));
});

test('a change plan without kind gets kind-missing; --kind supplies it', () => {
  const text = changePlan().replace('Plan kind: change', '');
  assert.equal(errors(check(text), 'kind-missing').length, 1);
  assert.deepEqual(errors(check(text, { kind: 'change' }), 'kind-missing'), []);
  assert.throws(() => check(text, { kind: 'bogus' }), /unknown kind/);
  assert.equal(check(changePlan()).planType, 'change');
  assert.equal(check(recoveryPlan()).planType, 'change');
  assert.equal(check(recoveryPlan()).kind, 'recovery');
});

test('an implementation plan that deploys to production gets a timing check or an incomplete timing report', () => {
  const rows = [[...stepRow('1', { step: 'deploy the build to production' }), 'src/a.js']];
  const r = check(implPlan({ rows }));
  assert.equal(r.timing.applicable, true);
  assert.equal(r.timing.status, 'incomplete');
  assert.ok(r.indicators.some((i) => i.id === 'deploy-production'));
});

test('free-text plan: nothing checked, no indicators, no error', () => {
  const r = check(`# Plan${nl}${nl}Delete the old pool and move all production data to the new array, then cut over.${nl}`);
  assert.equal(r.freeText, true);
  assert.equal(r.structured, false);
  assert.deepEqual(r.indicators, []);
  assert.deepEqual(errors(r), []);
  assert.deepEqual(r.steps, []);
  assert.match(formatText(r), /Free-text plan/);
  const noTable = check(`# Plan${nl}## Steps${nl}1. delete everything${nl}`);
  assert.equal(noTable.freeText, true);
});

test('tables inside code fences are ignored', () => {
  const r = check(`# Plan${nl}## Steps${nl}${'```'}${nl}${table(STEP_HEAD, [stepRow('1')])}${nl}${'```'}${nl}`);
  assert.equal(r.freeText, true);
});

test('indicator questions from step text and targets', () => {
  const rows = [
    stepRow('1', { step: 'delete the old snapshots', target: 'array-A volume' }),
    stepRow('2', { step: 'migrate the data and cut over hosts', target: 'array-B' }),
    stepRow('3', { step: 're-point writes to the new endpoint', target: 'array-B' }),
    stepRow('4', { step: 'change replication retention to 7 days', target: 'array-B' }),
    stepRow('5', { step: 'rotate the log file', target: 'host' }),
  ];
  const r = check(implPlan({ rows: rows.map((x) => [...x, 'none']) }));
  const ids = r.indicators.map((i) => `${i.id}:${i.step}`);
  for (const want of ['delete-or-overwrite:1', 'holds-data:1', 'move:2', 'cutover:2', 'repoint-writes:3', 'retention:4', 'replication:4', 'multi-system:null']) assert.ok(ids.includes(want), want);
  const only = (text) => check(implPlan({ rows: [[...stepRow('1', { step: text, target: 'x' }), 'none']] })).indicators.map((i) => i.id);
  assert.ok(only('shorten the snapshot retention').includes('retention') && !only('shorten the snapshot retention').includes('replication'));
  assert.ok(only('enable replication to site B').includes('replication') && !only('enable replication to site B').includes('retention'));
  assert.ok(!r.indicators.some((i) => i.step === '5'));
  assert.ok(r.indicators.every((i) => /\?/.test(i.question)));
  assert.match(formatText(r), /Indicator questions/);
});

test('deploy-production needs both a deploy word and a production word', () => {
  const rows = (text) => check(implPlan({ rows: [[...stepRow('1', { step: text, target: 'x' }), 'none']] })).indicators.map((i) => i.id);
  assert.ok(rows('deploy to production').includes('deploy-production'));
  assert.ok(!rows('deploy to staging').includes('deploy-production'));
});

test('the three templates read as their kind and fail until filled', () => {
  for (const name of ['implementation', 'change', 'recovery']) {
    const text = readFileSync(path.join(TEMPLATES, `${name}.md`), 'utf8');
    const r = check(text);
    assert.equal(r.kind, name, name);
    assert.equal(r.structured, true, name);
    assert.ok(errors(r).length > 0, name);
    assert.deepEqual(errors(r, 'section-missing'), [], name);
    assert.deepEqual(errors(r, 'steps-column-missing'), [], name);
    assert.equal(r.steps.length, 2, name);
  }
});

test('a template with its placeholders replaced passes with --repo-free checks', () => {
  const fill = (text) => text.replace(/<[^<>\n]*>/g, (m) => (/HH:MM/.test(m) ? '01:00' : /minutes/.test(m) ? '10' : /^<(?:test|step|reason|command|expected|target|service|existing path|write)/.test(m) ? 'x' : /^<path>$/.test(m) ? 'a.js' : 'filled text'));
  const impl = check(fill(readFileSync(path.join(TEMPLATES, 'implementation.md'), 'utf8')).replace('NEW:a.js', 'NEW:a.js'));
  assert.deepEqual(errors(impl), []);
});

test('formatText summarises errors and the timing rules and never a headline', () => {
  const text = formatText(check(changePlan()));
  assert.match(text, /step 3: T\+E\+R\+V\+C=02:33 A=01:22 FAILED 3 min late/);
  assert.match(text, /step 2: T\+E\+R\+V\+C=01:33 A=01:47 fits/);
  assert.doesNotMatch(text, /READY|NO GO|headline: /);
});

// ---- CLI ----
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

test('CLI: --help documents the exit codes; usage errors exit 2', () => {
  const h = cli('--help');
  assert.equal(h.status, 0);
  assert.match(h.stdout, /exit codes/);
  assert.match(h.stdout, /\b1 +checked, one or more errors/);
  assert.equal(cli().status, 2);
  assert.equal(cli('a', 'b').status, 2);
  assert.equal(cli('--bogus').status, 2);
  assert.equal(cli('--kind').status, 2);
  assert.equal(cli(path.join(os.tmpdir(), 'plan-check-does-not-exist.md')).status, 2);
});

test('CLI: exit 0 for a clean plan, 1 for errors, writes JSON and text evidence', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'plancheck-cli-'));
  try {
    const good = path.join(dir, 'good.md');
    const bad = path.join(dir, 'bad.md');
    const free = path.join(dir, 'free.md');
    writeFileSync(good, changePlan({ start: '23:00' }));
    writeFileSync(bad, changePlan());
    writeFileSync(free, 'just words\n');
    const j = path.join(dir, 'out.json');
    const t = path.join(dir, 'out.txt');
    const g = cli(good, '--json', j, '--text', t, '--quiet');
    assert.equal(g.status, 0, g.stdout + g.stderr);
    assert.equal(g.stdout, '');
    const parsed = JSON.parse(readFileSync(j, 'utf8'));
    assert.equal(parsed.tool, 'plan-check');
    assert.equal(parsed.timing.status, 'pass');
    assert.match(parsed.digest, /^[0-9a-f]{64}$/);
    assert.match(readFileSync(t, 'utf8'), /plan-check:/);
    const b = cli(bad);
    assert.equal(b.status, 1);
    assert.match(b.stdout, /FAILED 3 min late/);
    assert.equal(cli(free).status, 0);
    const stdoutJson = cli(bad, '--json', '-');
    assert.equal(JSON.parse(stdoutJson.stdout).timing.rules['1'].steps[2].A, '01:22');
    assert.equal(cli(good, '--repo', path.join(dir, 'nope')).status, 2);
    assert.equal(cli(good, '--kind', 'bogus').status, 2);
    assert.equal(cli(bad, '--json', path.join(dir, 'no', 'such', 'dir', 'x.json')).status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: a link at an output name is refused and its target is unchanged', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'plancheck-link-'));
  try {
    const good = path.join(dir, 'good.md');
    writeFileSync(good, changePlan({ start: '23:00' }));
    const victim = path.join(dir, 'victim.txt');
    writeFileSync(victim, 'keep me');
    for (const flag of ['--json', '--text']) {
      const link = path.join(dir, `link${flag}`);
      // 'junction' needs no privilege on Windows; other systems ignore it and make a symlink.
      try { symlinkSync(victim, link, 'junction'); } catch (e) {
        if (e.code === 'EPERM' || e.code === 'EACCES') return t.skip(`cannot create a symlink here (${e.code})`);
        throw e;
      }
      const r = cli(good, flag, link);
      assert.equal(r.status, 2, `${flag}: ${r.stderr}`);
      assert.match(r.stderr, /cannot write output: .* is a link; refusing to write through it/, flag);
      assert.equal(readFileSync(victim, 'utf8'), 'keep me', flag);
    }
    const out = path.join(dir, 'out.json');
    for (const pass of [1, 2]) assert.equal(cli(good, '--json', out).status, 0, `write ${pass}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- review round: false passes ----
const DATED = { windowStart: '2026-12-31 22:00', windowEnd: '2027-01-01 03:00', outageStart: '2027-01-01 01:00', start: '2026-12-31 23:30', obsDefault: '2027-01-01 01:00' };

test('a missing or placeholder abort trigger before the point of no return is incomplete, never a pass', () => {
  for (const obs of ['', '<HH:MM>', 'none', 'soon']) {
    const r = check(changePlan({ start: '23:00', steps: WORKED.steps.map((s) => (s.id === '2' ? { ...s, obs } : s)) }));
    assert.equal(r.timing.status, 'incomplete', obs);
    assert.equal(r.timing.rules['1'].status, 'incomplete', obs);
    assert.ok(errors(r, 'timing-incomplete').some((p) => /step 2: no usable "Trigger observable by"/.test(p.message)), obs);
  }
  const noColumn = changePlan({ start: '23:00' }).replace(' | Trigger observable by |', ' |').replace(/\| 01:00 \|\n/g, '|\n').replace('|---|---|---|---|', '|---|---|---|');
  assert.equal(check(noColumn).timing.status, 'incomplete');
  const afterP = check(withP('23:40', { obsDefault: '' }));
  assert.equal(afterP.timing.rules['1'].status, 'incomplete');
});

test('a rule that does not hold is FAILED even when other input is incomplete; both errors are kept', () => {
  const masked = check(changePlan({ steps: WORKED.steps.map((s) => (s.id === '2' ? { ...s, obs: 'x' } : s)) }));
  assert.equal(masked.timing.status, 'fail');
  assert.equal(masked.timing.criticalPathTiming, 'FAILED');
  assert.equal(errors(masked, 'rule-1').length, 1);
  assert.ok(errors(masked, 'timing-incomplete').length >= 1);
  const noGate = check(withP('none', { steps: [{ id: '1', d: 40, R: 5 }, { id: '2', d: 40, R: 10, rec: 'Irreversible' }, { id: '3', d: 20, }], Vf: 'soon' }));
  assert.equal(noGate.timing.rules['3'].status, 'fail');
  assert.equal(noGate.timing.criticalPathTiming, 'FAILED');
  const goneRow = check(withP('none').replace(/\| 3 \| 20 \| +\| +\|\n?/, ''));
  assert.equal(goneRow.timing.rules['3'].status, 'fail');
  assert.equal(goneRow.timing.criticalPathTiming, 'FAILED');
});

test('dates stay in D: the earliest dated or undated constraint wins on one time line', () => {
  const later = check(changePlan({ ...DATED, other: '2027-01-02 00:15' }));
  assert.equal(later.timing.D, '2027-01-01 02:30');
  assert.deepEqual(later.timing.rules['1'].steps.map((s) => s.fits), [true, true, false]);
  const earlier = check(changePlan({ ...DATED, start: '2026-12-31 22:30', other: '2026-12-31 23:55' }));
  assert.equal(earlier.timing.D, '2026-12-31 23:55');
  const bare = check(changePlan({ other: 'freeze 02:00 (+0d)' }));
  assert.equal(bare.timing.D, '02:00');
});

test('bare and dated times in one plan are rejected, not guessed', () => {
  const r = check(changePlan({ ...DATED, obsDefault: '01:00' }));
  assert.equal(r.timing.status, 'incomplete');
  assert.ok(errors(r, 'timing-incomplete').some((p) => /mixes dated times/.test(p.message)));
  assert.deepEqual(r.timing.rules, {});
  const mixedEnd = check(changePlan({ windowEnd: '2027-01-01 03:00' }));
  assert.equal(mixedEnd.timing.status, 'incomplete');
  assert.equal(mixedEnd.timing.D, null);
});

test('a start before the window start, or before the declaration time, is refused', () => {
  const early = check(changePlan({ ...DATED, start: '2026-12-31 20:00' }));
  assert.equal(early.timing.status, 'incomplete');
  assert.ok(errors(early, 'timing-incomplete').some((p) => /before the window start/.test(p.message)));
  const decl = recoveryPlan().replace('| Declaration time | 10:00 |', '| Declaration time | 2026-12-31 23:50 |').replace('| Vf (min) | 5 |', '| Planned start | 2026-12-31 22:00 |\n| Vf (min) | 5 |');
  const r = check(decl);
  assert.equal(r.timing.status, 'incomplete');
  assert.ok(errors(r, 'timing-incomplete').some((p) => /before the declaration time/.test(p.message)));
});

test('impossible calendar dates are errors; fractional minutes keep seconds and carry', () => {
  for (const bad of ['2027-02-30 03:00', '2027-13-01 03:00', '2026-04-31 03:00']) {
    const r = check(changePlan({ ...DATED, start: '2026-12-31 23:00', windowEnd: bad }));
    assert.equal(r.timing.status, 'incomplete', bad);
    assert.match(errors(r, 'timing-incomplete').map((p) => p.message).join(' '), /not a real time/, bad);
  }
  assert.equal(parseTime('2027-02-30 03:00'), null);
  assert.notEqual(parseTime('2028-02-29 03:00'), null);
  const r = check(changePlan({ start: '22:00', steps: [{ id: '1', d: 119.6, R: 5 }] }));
  assert.equal(r.timing.steps[0].T, '23:59:36');
  assert.doesNotMatch(JSON.stringify(r.timing), /23:60/);
});

test('a recovery plan has no global deadline; services show their own', () => {
  const r = check(recoveryPlan());
  assert.equal(r.timing.D, null);
  assert.equal(r.timing.Dmin, null);
  assert.equal(r.timing.deadlineSource, null);
  const text = formatText(r);
  assert.doesNotMatch(text, /deadline D=/);
  assert.match(text, /service dbA: finish 10:40 vs deadline 11:00 fits/);
});

test('a duplicate parameter, a duplicate step duration row, or an empty list is an error', () => {
  const dupC = check(changePlan({ start: '23:00' }).replace('| C (min) | 10 |', '| C (min) | 10 |\n| C (min) | 20 |'));
  assert.equal(dupC.timing.status, 'incomplete');
  assert.match(errors(dupC, 'timing-incomplete').map((p) => p.message).join(' '), /"C \(min\)" is given twice/);
  const dupRow = check(changePlan({ start: '23:00' }).replace('| 2 | 40 | 10 | 01:00 |', '| 2 | 40 | 10 | 01:00 |\n| 2 | 500 | 35 | 01:00 |'));
  assert.equal(dupRow.timing.status, 'incomplete');
  assert.match(errors(dupRow, 'timing-incomplete').map((p) => p.message).join(' '), /step 2 has two rows/);
  for (const list of [',', ' ; ']) {
    const r = check(changePlan({ start: '23:00', other: list }));
    assert.equal(r.timing.status, 'incomplete', list);
    assert.match(errors(r, 'timing-incomplete').map((p) => p.message).join(' '), /lists no time/);
  }
});

const implTable = (rows) => implPlan({ rows: rows.map((x) => [...x, 'none']) });

test('a second Steps table, rows after a gap, a row with no leading pipe and a short row are errors, never dropped', () => {
  const base = implPlan();
  const split = `${base}${nl}${table(STEP_HEAD, [stepRow('3', { step: 'Delete', dep: '3' })])}${nl}`;
  assert.equal(errors(check(split), 'steps-table-multiple').length, 1);
  const gap = base.replace(/(\| 2 \|[^\n]*\n)/, `$1${nl}| 3 | Delete | Verify | count | 10 | Reverse | 3 | none | hostA |${nl}`);
  assert.equal(errors(check(gap), 'table-line-unread').length, 1);
  const noPipe = base.replace(/(\| 2 \|[^\n]*\n)/, `$1${nl}3 | Inspect | Verify |${nl}`);
  assert.equal(errors(check(noPipe), 'table-line-unread').length, 1);
  const short = base.replace(/(\| 2 \|[^\n]*)\n/, (m, a) => `${a.split('|').slice(0, 6).join('|')}|\n`);
  assert.ok(errors(check(short), 'table-row-malformed').length >= 1);
  const timingGap = changePlan({ start: '23:00' }).replace('| 2 | 40 | 10 | 01:00 |', `| 1 | 40 | 5 | 01:00 |${nl}${nl}| 2 | 40 | 10 | 01:00 |`);
  assert.ok(errors(check(timingGap), 'table-line-unread').length >= 1);
});

test('a steps table with a renamed id column is malformed structure, not free text', () => {
  const r = check(implPlan().replace('| Id |', '| Ref |'));
  assert.equal(r.freeText, false);
  assert.equal(r.structured, true);
  assert.ok(errors(r, 'steps-column-missing').some((p) => /"id" column/.test(p.message)));
});

test('placeholder-only sections and template placeholders count as empty', () => {
  const owners = implPlan().replace(/## Owners\n[^\n]*\n/, `## Owners${nl}| Name |${nl}|---|${nl}| <name> |${nl}`);
  assert.equal(errors(check(owners), 'section-empty').length, 1);
  assert.deepEqual(errors(check(implPlan().replace(/## Owners\n[^\n]*\n/, `## Owners${nl}| Name |${nl}|---|${nl}| Ana |${nl}`)), 'section-empty'), []);
  assert.equal(errors(check(implPlan({ rows: [[...stepRow('1', { step: '<step>' }), 'none']] })), 'step-field-missing').length, 1);
  assert.equal(errors(check(implPlan({ rows: [[...stepRow('1'), 'NEW:<path>']] })), 'paths-missing').length, 1);
  assert.equal(errors(check(implPlan({ rows: [[...stepRow('1'), '<existing path>']] })), 'paths-missing').length, 1);
});

test('recovery services need an RPO column and value (presence only)', () => {
  const noCol = check(recoveryPlan().replace(' | RPO (min) |', ' |').replace(/\| 15 \|\n/g, '|\n'));
  assert.equal(noCol.timing.status, 'incomplete');
  assert.match(errors(noCol, 'timing-incomplete').map((p) => p.message).join(' '), /needs "Service", "RTO" and "RPO"/);
  const blank = check(recoveryPlan().replace('| dbA | 60 | 15 |', '| dbA | 60 |  |'));
  assert.equal(blank.timing.status, 'incomplete');
  assert.match(errors(blank, 'timing-incomplete').map((p) => p.message).join(' '), /RPO "" is not a number/);
  assert.equal(check(recoveryPlan()).timing.status, 'pass');
});

test('path containment compares components and follows links', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'plancheck-path-'));
  try {
    const repo = path.join(dir, 'repo');
    const outside = path.join(dir, 'outside');
    mkdirSync(repo);
    mkdirSync(outside);
    writeFileSync(path.join(repo, '..notes'), 'x');
    writeFileSync(path.join(outside, 'secret.txt'), 'x');
    const one = (p) => check(implPlan({ rows: [[...stepRow('1'), p]] }), { repo });
    assert.deepEqual(errors(one('..notes')), []);
    assert.equal(one('..notes').paths[0].status, 'exists');
    assert.equal(errors(one('../outside/secret.txt'), 'path-outside-repo').length, 1);
    assert.equal(errors(one('NEW:../outside/new.txt'), 'path-outside-repo').length, 1);
    assert.equal(errors(one(path.join(outside, 'secret.txt')), 'path-outside-repo').length, 1);
    let linked = false;
    try { symlinkSync(outside, path.join(repo, 'link'), 'junction'); linked = true; } catch { /* links not permitted here */ }
    if (linked) {
      assert.equal(errors(one('link/secret.txt'), 'path-outside-repo').length, 1);
      assert.equal(errors(one('NEW:link/new.txt'), 'path-outside-repo').length, 1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('indicators read the step text for holds-data and multi-system, not only the Target', () => {
  const ids = (rows) => check(implTable(rows)).indicators.map((i) => i.id);
  assert.ok(ids([stepRow('1', { step: 'Target holds data', target: 'hostA' })]).includes('holds-data'));
  assert.ok(ids([stepRow('1', { step: 'More than one system', target: 'hostA' })]).includes('multi-system'));
  assert.ok(ids([stepRow('1', { step: 'Test', reason: 'the database must stay readable', target: '' })]).includes('holds-data'));
  assert.ok(!ids([stepRow('1', { step: 'Test', target: 'hostA' })]).includes('holds-data'));
});

test('go/no-go time sits exactly at the worst-case finish of the step before P', () => {
  const on = check(withP('23:40'));
  assert.equal(on.timing.rules['3'].status, 'pass');
  const first = check(changePlan({ start: '23:00', go: '23:00', steps: [{ id: '1', d: 30, rec: 'Irreversible' }, { id: '2', d: 30 }] }));
  assert.equal(first.timing.rules['3'].status, 'pass');
  assert.equal(check(changePlan({ start: '23:00', go: '22:30', steps: [{ id: '1', d: 30, rec: 'Irreversible' }, { id: '2', d: 30 }] })).timing.rules['3'].status, 'fail');
  assert.match(errors(check(withP('22:00')), 'rule-3-early')[0].message, /before step 1 can finish/);
});

test('recovery plan: an empty or "none" planned start means the declaration time', () => {
  const base = recoveryPlan();
  const withPs = (v) => base.replace('| Vf (min) | 5 |', `| Planned start | ${v} |\n| Vf (min) | 5 |`);
  const want = check(base).timing.rules['4'].services.map((s) => s.finish);
  for (const v of ['', 'none', '<HH:MM, optional; defaults to the declaration time>']) {
    const r = check(withPs(v));
    assert.deepEqual(errors(r), [], v);
    assert.deepEqual(r.timing.rules['4'].services.map((s) => s.finish), want, v);
  }
});

test('plan-check imports only node built-ins, so it runs from any skill copy', async () => {
  for (const dir of [fileURLToPath(new URL('..', import.meta.url))]) {
    const src = readFileSync(path.join(dir, 'plan-check.mjs'), 'utf8');
    const imports = [...src.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]);
    assert.ok(imports.length > 0);
    for (const spec of imports) assert.match(spec, /^node:/, spec);
  }
});
