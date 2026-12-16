// blueprint.mjs: handoff, findings and check-dispositions. No model call; Blueprint never writes the packet, basis/ or a record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '../blueprint.mjs';
import { run as preflightRun } from '../preflight.mjs';
import { configPath, writeConfig } from '../review-config.mjs';
import { plansDir, readPlanRecord } from '../plan-record.mjs';
import { packetFields } from '../preflight-gate.mjs';
import { stageInputs } from '../preflight-stage.mjs';
import { listTree } from './preflight-harness.mjs';

const nl = '\n';
const REQ_HEAD = '| Id | Requirement | Source |\n|---|---|---|\n';
const STEP_HEAD = '| Id | Step | Reason | Check | Expected result | Recovery strategy | Depends on | Paths | Serves |\n|---|---|---|---|---|---|---|---|---|\n';
const DESIGN = Array.from({ length: 12 }, (_, i) => `design line ${i + 1}`).join(nl) + nl;
const CLAIM_MARK = 'blueprint-coverage-claim';

function planText({ paths1 = 'NEW:src/a.js', serves2 = 'R2' } = {}) {
  return [
    '# Implementation plan: sample', '', 'Plan kind: implementation', '',
    '## Scope', 'Build the sample.', '', '## Owners', 'Team A.', '',
    '## Requirements', REQ_HEAD + '| R1 | does a | design.md:2-3 |\n| R2 | does b | design.md:5 |', '',
    '## Revisions', 'design r1', '', '## Prerequisites', 'node --version', '', '## Assumptions', 'none made', '', '## Open risks', 'none known', '',
    '## Steps', STEP_HEAD + `| 1 | do a | why | cmd | ok | Reverse | none | ${paths1} | R1 |\n| 2 | do b | why | cmd | ok | Reverse | 1 | NEW:src/b.js | ${serves2} |`, '',
  ].join(nl);
}

async function world(t, { plan = planText() } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(process.env.TEMP ?? os.tmpdir(), 'bp-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const w = { root, plan: path.join(root, 'work', 'plan.md'), design: path.join(root, 'work', 'design.md'), repo: path.join(root, 'repo'), inputs: path.join(root, 'inputs'), out: path.join(root, 'blueprint-run') };
  await fs.mkdir(path.dirname(w.plan), { recursive: true });
  await fs.mkdir(w.repo, { recursive: true });
  await fs.mkdir(path.join(w.inputs, 'plan'), { recursive: true });
  await fs.writeFile(w.plan, plan);
  await fs.writeFile(w.design, DESIGN);
  return w;
}

async function call(argv) {
  let out = '';
  let err = '';
  const code = await run(argv, { stdout: { write: (c) => { out += c; } }, stderr: { write: (c) => { err += c; } } });
  return { code, out, err };
}
const handoffArgs = (w, extra = []) => ['handoff', '--plan', w.plan, '--design', w.design, '--out', w.out, '--inputs', w.inputs, '--repo', w.repo, '--writer-model', 'haiku', ...extra];
const exists = (p) => fs.stat(p).then(() => true, () => false);

test('handoff: writes the run files, prints the writer flags, never touches inputs, basis, packet or record', async (t) => {
  const w = await world(t);
  const before = await listTree(w.inputs);
  const r = await call(handoffArgs(w));
  assert.equal(r.code, 0, r.err + r.out);
  assert.deepEqual((await fs.readdir(w.out)).sort(), ['coverage-claim.md', 'handoff.txt', 'plan-check.json', 'plan-check.txt', 'requirements.json', 'trace.json']);
  const text = await fs.readFile(path.join(w.out, 'handoff.txt'), 'utf8');
  assert.match(text, /preflight\.mjs prepare implementation --inputs ".*inputs" --header-out .* --writer ai --writer-model haiku/);
  assert.match(text, /self-reported/);
  assert.match(text, /did not review, approve or accept/);
  assert.doesNotMatch(text, /--writer human/);
  assert.deepEqual(await listTree(w.inputs), before);
  assert.equal(await exists(path.join(w.inputs, 'basis')), false);
  assert.equal(await exists(path.join(w.out, 'task-packet.md')), false);
  assert.equal(await exists(path.join(w.out, 'basis')), false);
  assert.equal(r.out.includes('--writer ai --writer-model haiku'), true);
});

test('handoff: the coverage claim and requirement list sit in the run folder, with the design digest', async (t) => {
  const w = await world(t);
  assert.equal((await call(handoffArgs(w))).code, 0);
  const claim = await fs.readFile(path.join(w.out, 'coverage-claim.md'), 'utf8');
  assert.match(claim, new RegExp(CLAIM_MARK));
  assert.match(claim, /\| R1 \| 1 \|/);
  const reqs = JSON.parse(await fs.readFile(path.join(w.out, 'requirements.json'), 'utf8'));
  assert.deepEqual(reqs.requirements.map((q) => q.id), ['R1', 'R2']);
  const trace = JSON.parse(await fs.readFile(path.join(w.out, 'trace.json'), 'utf8'));
  assert.equal(trace.design.lines, 12);
});

test('handoff refuses an output folder inside the inputs folder, or equal to it, and writes nothing', async (t) => {
  const w = await world(t);
  for (const bad of [path.join(w.inputs, 'blueprint-run'), w.inputs, path.join(w.inputs, 'plan', 'x')]) {
    const r = await call(handoffArgs(w).map((a, i, all) => (all[i - 1] === '--out' ? bad : a)));
    assert.notEqual(r.code, 0, bad);
    assert.match(r.err, /inside the inputs folder|is the inputs folder/);
    assert.equal(await exists(path.join(bad, 'handoff.txt')), false);
  }
  assert.deepEqual(await listTree(w.inputs), []);
});

test('handoff with a failing trace writes the evidence files but no claim and no handoff, and removes a stale handoff', async (t) => {
  const w = await world(t, { plan: planText({ serves2: 'R1' }) });
  await fs.mkdir(w.out, { recursive: true });
  await fs.writeFile(path.join(w.out, 'handoff.txt'), 'stale');
  const r = await call(handoffArgs(w));
  assert.equal(r.code, 1);
  assert.match(r.out + r.err, /req-uncovered/);
  assert.equal(await exists(path.join(w.out, 'trace.json')), true);
  assert.equal(await exists(path.join(w.out, 'handoff.txt')), false);
  assert.equal(await exists(path.join(w.out, 'coverage-claim.md')), false);
});

test('handoff with a plan-check error (path not in the repo) is refused', async (t) => {
  const w = await world(t, { plan: planText({ paths1: 'src/missing.js' }) });
  const r = await call(handoffArgs(w));
  assert.equal(r.code, 1);
  assert.match(r.out + r.err, /plan-check/);
  assert.equal(await exists(path.join(w.out, 'handoff.txt')), false);
  assert.equal(await exists(path.join(w.out, 'plan-check.json')), true);
});

test('handoff needs the writer model and --repo for an implementation plan, and never offers human', async (t) => {
  const w = await world(t);
  const noModel = await call(handoffArgs(w).filter((a, i, all) => a !== '--writer-model' && all[i - 1] !== '--writer-model'));
  assert.equal(noModel.code, 2);
  assert.match(noModel.err, /--writer-model/);
  const noRepo = await call(handoffArgs(w).filter((a, i, all) => a !== '--repo' && all[i - 1] !== '--repo'));
  assert.equal(noRepo.code, 2);
  assert.match(noRepo.err, /--repo/);
  const human = await call(handoffArgs(w, ['--writer', 'human']));
  assert.equal(human.code, 2);
});

test('handoff refuses a model id or path that could change the printed command', async (t) => {
  const w = await world(t);
  for (const id of ['haiku; rm -rf', 'a"b', 'x$(y)', 'a b']) {
    const r = await call(handoffArgs(w).map((a, i, all) => (all[i - 1] === '--writer-model' ? id : a)));
    assert.equal(r.code, 2, id);
  }
});

test('handoff --human-edited prints mixed authorship and the attestation rule', async (t) => {
  const w = await world(t);
  const r = await call(handoffArgs(w, ['--human-edited']));
  assert.equal(r.code, 0, r.err);
  const text = await fs.readFile(path.join(w.out, 'handoff.txt'), 'utf8');
  assert.match(text, /--writer mixed --writer-model haiku/);
  assert.match(text, /--attest-by/);
  assert.doesNotMatch(text, /--writer ai /);
});

test('handoff for a revision prints the recheck command and keeps ids stable against the earlier plan', async (t) => {
  const w = await world(t);
  const prev = path.join(w.root, 'work', 'prev.md');
  await fs.writeFile(prev, planText().replace('| R2 | does b |', '| R2 | does other |'));
  const run1 = path.join(w.root, 'run-1');
  const noReason = await call(handoffArgs(w, ['--previous', prev, '--recheck-from', run1]));
  assert.equal(noReason.code, 1);
  assert.match(noReason.out + noReason.err, /req-changed/);
  await fs.mkdir(w.out, { recursive: true });
  await fs.writeFile(path.join(w.out, 'questions.md'), '- R2: reworded after finding F-1\n- [ ] who owns step 2?\n');
  const ok = await call(handoffArgs(w, ['--previous', prev, '--recheck-from', run1]));
  assert.equal(ok.code, 0, ok.err + ok.out);
  const text = await fs.readFile(path.join(w.out, 'handoff.txt'), 'utf8');
  assert.match(text, /preflight\.mjs recheck --from-run ".*run-1" --inputs ".*inputs" --out .*task-packet\.md --writer ai --writer-model haiku/);
  assert.doesNotMatch(text, /preflight\.mjs prepare/);
  assert.match(text, /1 open question/);
});

test('the coverage claim never reaches a staged seat folder', async (t) => {
  const w = await world(t);
  assert.equal((await call(handoffArgs(w))).code, 0);
  await fs.copyFile(w.plan, path.join(w.inputs, 'plan', 'plan.md'));
  await fs.mkdir(path.join(w.inputs, 'basis'), { recursive: true });
  await fs.copyFile(w.design, path.join(w.inputs, 'basis', 'design.md'));
  const runDir = path.join(w.root, 'run');
  await fs.mkdir(runDir, { recursive: true });
  const staged = await stageInputs({ inputsDir: w.inputs, runDir, roles: ['A', 'B'] });
  assert.ok(staged);
  const stage = `${runDir}-stage`;
  for (const f of await listTree(stage)) {
    assert.doesNotMatch(f, /blueprint-run|coverage-claim|requirements\.json|trace\.json|handoff/);
    assert.equal((await fs.readFile(path.join(stage, f), 'utf8')).includes(CLAIM_MARK), false, f);
  }
});

test('even a blueprint-run folder placed by hand inside the inputs folder is not staged', async (t) => {
  const w = await world(t);
  assert.equal((await call(handoffArgs(w))).code, 0);
  await fs.copyFile(w.plan, path.join(w.inputs, 'plan', 'plan.md'));
  await fs.mkdir(path.join(w.inputs, 'basis'), { recursive: true });
  await fs.copyFile(w.design, path.join(w.inputs, 'basis', 'design.md'));
  await fs.cp(w.out, path.join(w.inputs, 'blueprint-run'), { recursive: true });
  const runDir = path.join(w.root, 'run2');
  await fs.mkdir(runDir, { recursive: true });
  await stageInputs({ inputsDir: w.inputs, runDir, roles: ['A'] });
  const files = await listTree(`${runDir}-stage`);
  assert.equal(files.some((f) => /blueprint-run|coverage-claim/.test(f)), false, files.join(','));
});

test('the sample plan goes through preflight prepare with the printed writer flags, with no model call', async (t) => {
  const w = await world(t);
  assert.equal((await call(handoffArgs(w))).code, 0);
  const text = await fs.readFile(path.join(w.out, 'handoff.txt'), 'utf8');
  const flags = /--writer (ai) --writer-model (\S+)/.exec(text);
  assert.ok(flags);
  await fs.copyFile(w.plan, path.join(w.inputs, 'plan', 'plan.md'));
  await fs.mkdir(path.join(w.inputs, 'basis'), { recursive: true });
  await fs.copyFile(w.design, path.join(w.inputs, 'basis', 'design.md'));
  const seat = (provider, model) => ({ provider, runtime: provider === 'anthropic' ? 'claude' : 'codex', model, effort: 'default' });
  const env = { ...process.env, REVIEW_SKILLS_CONFIG_DIR: path.join(w.root, 'cfg') };
  await writeConfig(configPath('cross-review', env), { version: 2, skill: 'cross-review', mode: 'adversarial', reviewers: { A: seat('anthropic', 'opus'), B: seat('openai', 'gpt-6.2-astra') } });
  const header = path.join(w.root, 'hdr', 'header.md');
  let out = '';
  let err = '';
  const code = await preflightRun(['prepare', 'implementation', '--inputs', w.inputs, '--header-out', header, '--writer', flags[1], '--writer-model', flags[2]], { env, stdout: { write: (c) => { out += c; } }, stderr: { write: (c) => { err += c; } }, now: () => '2026-12-15T10:00:00.000Z' });
  assert.equal(code, 0, err);
  const planId = packetFields(await fs.readFile(header, 'utf8')).get('plan id')[0];
  const record = await readPlanRecord(planId, { dir: plansDir(env) });
  assert.equal(record.writer.kind, 'ai');
  assert.deepEqual(record.writer.models.map((m) => m.model), ['haiku']);
});

test('the writer model from the handoff cannot also review: preflight refuses the route', async (t) => {
  const w = await world(t);
  assert.equal((await call(handoffArgs(w).map((a, i, all) => (all[i - 1] === '--writer-model' ? 'opus' : a)))).code, 0);
  await fs.copyFile(w.plan, path.join(w.inputs, 'plan', 'plan.md'));
  await fs.mkdir(path.join(w.inputs, 'basis'), { recursive: true });
  await fs.copyFile(w.design, path.join(w.inputs, 'basis', 'design.md'));
  const seat = (provider, model) => ({ provider, runtime: provider === 'anthropic' ? 'claude' : 'codex', model, effort: 'default' });
  const env = { ...process.env, REVIEW_SKILLS_CONFIG_DIR: path.join(w.root, 'cfg') };
  await writeConfig(configPath('cross-review', env), { version: 2, skill: 'cross-review', mode: 'adversarial', reviewers: { A: seat('anthropic', 'opus'), B: seat('openai', 'gpt-6.2-astra') } });
  let err = '';
  const code = await preflightRun(['prepare', 'implementation', '--inputs', w.inputs, '--header-out', path.join(w.root, 'h.md'), '--writer', 'ai', '--writer-model', 'opus'], { env, stdout: { write: () => {} }, stderr: { write: (c) => { err += c; } } });
  assert.equal(code, 1);
  assert.match(err, /writer|distinct|same/i);
});

// ---- revise: findings and dispositions ----
async function earlierRun(w, findings) {
  const dir = path.join(w.root, 'earlier-run');
  await fs.mkdir(path.join(dir, 'preflight'), { recursive: true });
  await fs.writeFile(path.join(dir, 'preflight', 'audit-result.json'), JSON.stringify({ audit: { findings } }));
  return dir;
}
const FINDINGS = [{ id: 'F-1', effect: 'defect', severity: 'high', summary: 'no rollback for step 2' }, { id: 'F-2', effect: 'evidence-gap', summary: 'no check output' }];

test('findings: writes a disposition list with every disposition still open; refuses an out file inside the run', async (t) => {
  const w = await world(t);
  const dir = await earlierRun(w, FINDINGS);
  const file = path.join(w.root, 'work', 'dispositions.json');
  const r = await call(['findings', '--from-run', dir, '--out', file]);
  assert.equal(r.code, 0, r.err);
  const doc = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(doc.findings.map((f) => [f.id, f.disposition]), [['F-1', null], ['F-2', null]]);
  assert.equal(doc.verified, false);
  const inside = await call(['findings', '--from-run', dir, '--out', path.join(dir, 'preflight', 'd.json')]);
  assert.equal(inside.code, 2);
  assert.equal(await exists(path.join(dir, 'preflight', 'd.json')), false);
  const none = await call(['findings', '--from-run', path.join(w.root, 'nowhere'), '--out', file]);
  assert.equal(none.code, 1);
});

const disp = (over) => ({ version: 1, findings: [{ id: 'F-1', effect: 'defect', disposition: 'fixed', reason: 'added rollback', step: '2' }, { id: 'F-2', effect: 'evidence-gap', disposition: 'needs-owner', reason: 'owner must supply output', step: null }], ...over });
async function checkDisp(w, doc) {
  const file = path.join(w.root, 'work', 'd.json');
  await fs.writeFile(file, JSON.stringify(doc));
  return call(['check-dispositions', '--file', file, '--plan', w.plan]);
}

test('check-dispositions: fixed, disputed and needs-owner with a reason pass', async (t) => {
  const w = await world(t);
  const r = await checkDisp(w, disp());
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /fixed 1, disputed 0, needs-owner 1/);
  assert.equal((await checkDisp(w, disp({ findings: [{ id: 'F-1', disposition: 'disputed', reason: 'step 2 has one' }] }))).code, 0);
});

test('check-dispositions: Blueprint never accepts a risk, approves or waives', async (t) => {
  const w = await world(t);
  for (const d of ['accepted', 'accept-risk', 'approved', 'ready', 'waived']) {
    const r = await checkDisp(w, disp({ findings: [{ id: 'F-1', disposition: d, reason: 'ok' }] }));
    assert.equal(r.code, 1, d);
    assert.match(r.out + r.err, /disposition-forbidden/);
    assert.match(r.out + r.err, /never accepts a risk/);
  }
});

test('check-dispositions: open, empty reason, unknown step, duplicate id and empty list all fail', async (t) => {
  const w = await world(t);
  const code = async (findings) => (await checkDisp(w, { version: 1, findings })).out;
  assert.match(await code([{ id: 'F-1', disposition: null, reason: '' }]), /disposition-missing/);
  assert.match(await code([{ id: 'F-1', disposition: 'fixed', reason: '', step: '2' }]), /reason-missing/);
  assert.match(await code([{ id: 'F-1', disposition: 'fixed', reason: 'x', step: '9' }]), /fixed-step-unknown/);
  assert.match(await code([{ id: 'F-1', disposition: 'disputed', reason: 'x' }, { id: 'F-1', disposition: 'disputed', reason: 'y' }]), /finding-id-duplicate/);
  assert.match(await code([]), /no-findings/);
});

test('usage: unknown subcommand and missing options exit 2', async () => {
  assert.equal((await call(['nonsense'])).code, 2);
  assert.equal((await call(['handoff'])).code, 2);
  assert.equal((await call([])).code, 2);
});
