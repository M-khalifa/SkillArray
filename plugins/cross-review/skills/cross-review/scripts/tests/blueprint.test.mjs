// blueprint.mjs: handoff, findings and check-dispositions. No model call; Blueprint never writes the packet, basis/ or a record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
const PREFLIGHT = fileURLToPath(new URL('../preflight.mjs', import.meta.url));

// The printed command must run from any folder: quoted absolute script path, no skill-folder wording.
function assertStandalone(text, sub) {
  assert.ok(text.includes(`node "${PREFLIGHT}" ${sub}`), text);
  assert.doesNotMatch(text, /skill folder/);
  assert.match(text, /Phase 1 onward\) needs the cross-review or pair-review plugin/);
}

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

async function call(argv, env = process.env) {
  let out = '';
  let err = '';
  const code = await run(argv, { env, stdout: { write: (c) => { out += c; } }, stderr: { write: (c) => { err += c; } } });
  return { code, out, err };
}

const seatOf = (provider, model) => ({ provider, runtime: provider === 'anthropic' ? 'claude' : 'codex', model, effort: 'default' });
// A real Preflight prepare of the sample plan, and an earlier run folder with its packet and result, as a revision starts from.
async function earlierPreflight(w, writerArgs = ['--writer', 'ai', '--writer-model', 'haiku']) {
  await fs.copyFile(w.plan, path.join(w.inputs, 'plan', 'plan.md'));
  await fs.mkdir(path.join(w.inputs, 'basis'), { recursive: true });
  await fs.copyFile(w.design, path.join(w.inputs, 'basis', 'design.md'));
  const env = { ...process.env, REVIEW_SKILLS_CONFIG_DIR: path.join(w.root, 'cfg') };
  await writeConfig(configPath('cross-review', env), { version: 2, skill: 'cross-review', mode: 'adversarial', reviewers: { A: seatOf('anthropic', 'opus'), B: seatOf('openai', 'gpt-6.2-astra') } });
  const header = path.join(w.root, 'hdr', 'header.md');
  const code = await preflightRun(['prepare', 'implementation', '--inputs', w.inputs, '--header-out', header, ...writerArgs], { env, stdout: { write: () => {} }, stderr: { write: () => {} }, now: () => '2026-12-15T10:00:00.000Z' });
  assert.equal(code, 0);
  const headerText = await fs.readFile(header, 'utf8');
  const planId = packetFields(headerText).get('plan id')[0];
  const runDir = path.join(w.root, 'run-1');
  await fs.mkdir(path.join(runDir, 'preflight'), { recursive: true });
  await fs.writeFile(path.join(runDir, 'task-packet.md'), `${headerText}\n## Scope\nThe whole plan.\n\n## Checks performed\nnone\n`);
  await fs.writeFile(path.join(runDir, 'preflight', 'audit-result.json'), JSON.stringify({ findings: [{ id: 'F1', severity: 'HIGH', effect: 'defect', summary: 'Step 2 has no abort check.' }] }));
  await fs.writeFile(path.join(runDir, 'preflight', 'plan-check.json'), '{"keep":"me"}\n');
  return { env, runDir, planId };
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
  assertStandalone(text, 'prepare implementation');
  assert.match(text, /preflight\.mjs" prepare implementation --inputs ".*inputs" --header-out .* --writer ai --writer-model haiku/);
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
  const { env, runDir: run1 } = await earlierPreflight(w);
  const noReason = await call(handoffArgs(w, ['--previous', prev, '--recheck-from', run1]), env);
  assert.equal(noReason.code, 1);
  assert.match(noReason.out + noReason.err, /req-changed/);
  await fs.mkdir(w.out, { recursive: true });
  await fs.writeFile(path.join(w.out, 'questions.md'), '- R2: reworded after finding F-1\n- [ ] who owns step 2?\n');
  const ok = await call(handoffArgs(w, ['--previous', prev, '--recheck-from', run1]), env);
  assert.equal(ok.code, 0, ok.err + ok.out);
  const text = await fs.readFile(path.join(w.out, 'handoff.txt'), 'utf8');
  assertStandalone(text, 'recheck');
  assert.match(text, /preflight\.mjs" recheck --from-run ".*run-1" --inputs ".*inputs" --out ".*task-packet\.md" --writer ai --writer-model haiku/);
  assert.doesNotMatch(text, /preflight\.mjs"? prepare/);
  assert.match(text, /1 open question/);
});

// The writer flags a revision prints, then the real recheck with them, then the plan record.
async function recheckWithPrinted(w, env, runDir) {
  const text = await fs.readFile(path.join(w.out, 'handoff.txt'), 'utf8');
  const m = /--writer (\S+)((?: --writer-model \S+)+)/.exec(text);
  assert.ok(m, text);
  const flags = ['--writer', m[1], ...m[2].trim().split(/\s+/)];
  const out = path.join(w.root, 'run-2', 'task-packet.md');
  let err = '';
  const code = await preflightRun(['recheck', '--from-run', runDir, '--inputs', w.inputs, '--out', out, ...flags], { env, stdout: { write: () => {} }, stderr: { write: (c) => { err += c; } }, now: () => '2026-12-15T11:00:00.000Z' });
  assert.equal(code, 0, err);
  return { flags, text };
}

test('revision: the earlier writer model stays in the record after the reviser writes, and it cannot be a seat', async (t) => {
  const w = await world(t);
  const { env, runDir, planId } = await earlierPreflight(w);
  const prev = path.join(w.root, 'work', 'prev.md');
  await fs.copyFile(w.plan, prev);
  const r = await call(handoffArgs(w, ['--previous', prev, '--recheck-from', runDir]).map((a, i, all) => (all[i - 1] === '--writer-model' ? 'mistral-y' : a)), env);
  assert.equal(r.code, 0, r.err + r.out);
  const { flags } = await recheckWithPrinted(w, env, runDir);
  assert.deepEqual(flags.filter((f) => f !== '--writer-model' && f !== '--writer').slice(1).sort(), ['haiku', 'mistral-y']);
  const record = await readPlanRecord(planId, { dir: plansDir(env) });
  assert.deepEqual(record.writer.models.map((m) => m.model).sort(), ['haiku', 'mistral-y']);
  assert.equal(record.writer.kind, 'ai');
});

test('revision: a mixed earlier plan stays mixed, and a human-authored one becomes mixed', async (t) => {
  for (const [earlierArgs, expected] of [[['--writer', 'mixed', '--writer-model', 'haiku', '--attest-by', 'owner'], 'mixed'], [['--writer', 'human'], 'mixed']]) {
    const w = await world(t);
    const { env, runDir, planId } = await earlierPreflight(w, earlierArgs);
    const prev = path.join(w.root, 'work', 'prev.md');
    await fs.copyFile(w.plan, prev);
    const r = await call(handoffArgs(w, ['--previous', prev, '--recheck-from', runDir]), env);
    assert.equal(r.code, 0, r.err + r.out);
    await recheckWithPrinted(w, env, runDir);
    assert.equal((await readPlanRecord(planId, { dir: plansDir(env) })).writer.kind, expected);
  }
});

test('revision: a recheck-from folder without a readable plan record is refused', async (t) => {
  const w = await world(t);
  const { env, runDir } = await earlierPreflight(w);
  const prev = path.join(w.root, 'work', 'prev.md');
  await fs.copyFile(w.plan, prev);
  const bare = path.join(w.root, 'bare-run');
  await fs.mkdir(bare, { recursive: true });
  const r = await call(handoffArgs(w, ['--previous', prev, '--recheck-from', bare]), env);
  assert.equal(r.code, 2);
  assert.match(r.err, /plan id|task-packet/i);
  assert.equal(await exists(path.join(w.out, 'handoff.txt')), false);
  assert.ok(runDir);
});

test('handoff never writes into an earlier Preflight run folder or a folder that holds a run', async (t) => {
  const w = await world(t);
  const { env, runDir } = await earlierPreflight(w);
  const prev = path.join(w.root, 'work', 'prev.md');
  await fs.copyFile(w.plan, prev);
  const planCheck = path.join(runDir, 'preflight', 'plan-check.json');
  for (const bad of [path.join(runDir, 'preflight'), runDir, path.join(runDir, 'sub', 'deeper')]) {
    const r = await call(handoffArgs(w, ['--previous', prev, '--recheck-from', runDir]).map((a, i, all) => (all[i - 1] === '--out' ? bad : a)), env);
    assert.equal(r.code, 2, bad);
    assert.match(r.err, /run folder|earlier run/);
    assert.equal(await fs.readFile(planCheck, 'utf8'), '{"keep":"me"}\n');
  }
  // Without --recheck-from the same folders are refused because they hold a run.
  for (const bad of [runDir, path.join(runDir, 'sub')]) {
    const r = await call(handoffArgs(w).map((a, i, all) => (all[i - 1] === '--out' ? bad : a)), env);
    assert.equal(r.code, 2, bad);
    assert.match(r.err, /run folder|holds/);
  }
  assert.equal(await fs.readFile(planCheck, 'utf8'), '{"keep":"me"}\n');
  const withRunJson = path.join(w.root, 'other');
  await fs.mkdir(withRunJson, { recursive: true });
  await fs.writeFile(path.join(withRunJson, 'run.json'), '{}');
  assert.equal((await call(handoffArgs(w).map((a, i, all) => (all[i - 1] === '--out' ? path.join(withRunJson, 'bp') : a)), env)).code, 2);
  const withPreflight = path.join(w.root, 'other2');
  await fs.mkdir(path.join(withPreflight, 'preflight'), { recursive: true });
  assert.equal((await call(handoffArgs(w).map((a, i, all) => (all[i - 1] === '--out' ? withPreflight : a)), env)).code, 2);
});

test('handoff refuses a path with a character a shell or cmd would expand, and the printed placeholders are quoted', async (t) => {
  const w = await world(t);
  for (const flag of ['--plan', '--out', '--inputs']) {
    for (const bad of ['a"b', 'a`b', 'a$b', 'a%PATH%b', 'a!b']) {
      const argv = handoffArgs(w).map((a, i, all) => (all[i - 1] === flag ? path.join(w.root, bad) : a));
      const r = await call(argv);
      assert.equal(r.code, 2, `${flag} ${bad}`);
      assert.match(r.err, /cannot be printed safely/);
    }
  }
  assert.equal((await call(handoffArgs(w))).code, 0);
  const text = await fs.readFile(path.join(w.out, 'handoff.txt'), 'utf8');
  assert.match(text, /--header-out "<run folder>\/header\.md"/);
  assert.doesNotMatch(text, /(^|\s)<[a-z]/m);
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

test('each Blueprint claim file, copied into any input kind, stops staging', async (t) => {
  const w = await world(t);
  assert.equal((await call(handoffArgs(w))).code, 0);
  await fs.copyFile(w.plan, path.join(w.inputs, 'plan', 'plan.md'));
  await fs.mkdir(path.join(w.inputs, 'basis'), { recursive: true });
  await fs.copyFile(w.design, path.join(w.inputs, 'basis', 'design.md'));
  for (const name of ['coverage-claim.md', 'trace.json', 'requirements.json']) {
    for (const kind of ['plan', 'basis', 'ticket', 'requirements', 'evidence']) {
      const dir = path.join(w.inputs, kind);
      await fs.mkdir(dir, { recursive: true });
      await fs.copyFile(path.join(w.out, name), path.join(dir, `renamed-${name}.txt`));
      await assert.rejects(stageInputs({ inputsDir: w.inputs, runDir: path.join(w.root, `run-${name}-${kind}`) }), /Blueprint|coverage claim/, `${name} in ${kind}`);
      await fs.rm(path.join(dir, `renamed-${name}.txt`));
    }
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
async function checkDisp(w, doc, { fromRun = true } = {}) {
  const file = path.join(w.root, 'work', 'd.json');
  const body = fromRun && doc.fromRun === undefined ? { ...doc, fromRun: await earlierRun(w, FINDINGS) } : doc;
  await fs.writeFile(file, JSON.stringify(body));
  return call(['check-dispositions', '--file', file, '--plan', w.plan]);
}

test('check-dispositions: fixed, disputed and needs-owner with a reason pass', async (t) => {
  const w = await world(t);
  const r = await checkDisp(w, disp());
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /fixed 1, disputed 0, needs-owner 1/);
  const both = [{ id: 'F-1', disposition: 'disputed', reason: 'step 2 has one' }, { id: 'F-2', disposition: 'needs-owner', reason: 'owner' }];
  assert.equal((await checkDisp(w, disp({ findings: both }))).code, 0);
});

test('check-dispositions: a list from which an earlier finding was deleted, or that adds an unknown one, fails', async (t) => {
  const w = await world(t);
  const pruned = await checkDisp(w, disp({ findings: [{ id: 'F-1', disposition: 'disputed', reason: 'step 2 has one' }] }));
  assert.equal(pruned.code, 1);
  assert.match(pruned.out, /finding-missing.*F-2/);
  const extra = await checkDisp(w, disp({ findings: [...disp().findings, { id: 'F-9', disposition: 'disputed', reason: 'x' }] }));
  assert.equal(extra.code, 1);
  assert.match(extra.out, /finding-unknown.*F-9/);
  const noRun = await checkDisp(w, disp(), { fromRun: false });
  assert.equal(noRun.code, 1);
  assert.match(noRun.out, /from-run-missing/);
});

test('check-dispositions: --from-run names the earlier run when the file does not', async (t) => {
  const w = await world(t);
  const dir = await earlierRun(w, FINDINGS);
  const file = path.join(w.root, 'work', 'd2.json');
  await fs.writeFile(file, JSON.stringify(disp()));
  const r = await call(['check-dispositions', '--file', file, '--plan', w.plan, '--from-run', dir]);
  assert.equal(r.code, 0, r.out + r.err);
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

const writeQuestions = async (w, text) => { await fs.mkdir(w.out, { recursive: true }); await fs.writeFile(path.join(w.out, 'questions.md'), text); };

test('handoff: an open BLOCKING question withholds the command and writes no handoff.txt', async (t) => {
  const w = await world(t);
  await writeQuestions(w, '- [ ] BLOCKING: who owns step 2?\n- [ ] nice to have: rename step 1?\n');
  const r = await call(handoffArgs(w));
  assert.equal(r.code, 1, r.err + r.out);
  assert.match(r.err + r.out, /BLOCKING/);
  assert.doesNotMatch(r.err + r.out, /preflight\.mjs prepare/);
  assert.equal(await exists(path.join(w.out, 'handoff.txt')), false);
  assert.equal(await exists(path.join(w.out, 'trace.json')), true);
});

test('handoff: a resolved BLOCKING question and an open ordinary question still hand off', async (t) => {
  const w = await world(t);
  await writeQuestions(w, '- [x] BLOCKING: who owns step 2? Team A.\n- [ ] nice to have: rename step 1?\n');
  const r = await call(handoffArgs(w));
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(await fs.readFile(path.join(w.out, 'handoff.txt'), 'utf8'), /preflight\.mjs" prepare implementation/);
  assert.match(r.out, /1 open question/);
});

test('handoff: a questions.md that exists but cannot be read stops the handoff', async (t) => {
  const w = await world(t);
  await fs.mkdir(path.join(w.out, 'questions.md'), { recursive: true });
  const r = await call(handoffArgs(w));
  assert.notEqual(r.code, 0);
  assert.match(r.err + r.out, /questions\.md/);
  assert.doesNotMatch(r.err + r.out, /preflight\.mjs prepare/);
  assert.equal(await exists(path.join(w.out, 'handoff.txt')), false);
});

const NUMBERED = ['# Design', '## Proposed change', '1. does a', '', '2. does b', '', '## Open questions', 'none'].join(nl) + nl;

test('handoff: a clean plan over a numbered design hands off and says each obligation is cited', async (t) => {
  const w = await world(t);
  await fs.writeFile(w.design, NUMBERED);
  const r = await call(handoffArgs(w));
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.out, /2 numbered design obligations, each cited/);
});

test('handoff: a broad span over two numbered obligations stops with no handoff', async (t) => {
  const w = await world(t, { plan: planText().replace('design.md:2-3', 'design.md:2-5') });
  await fs.writeFile(w.design, NUMBERED);
  const r = await call(handoffArgs(w));
  assert.equal(r.code, 1, r.err + r.out);
  assert.match(r.out, /req-span-several-obligations/);
  assert.equal(await exists(path.join(w.out, 'handoff.txt')), false);
});

test('handoff: a design without a numbered list says completeness was not checked', async (t) => {
  const w = await world(t);
  const r = await call(handoffArgs(w));
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(await fs.readFile(path.join(w.out, 'handoff.txt'), 'utf8'), /completeness was not checked/);
});

test('handoff: an open BLOCKING question in the design itself also stops the handoff', async (t) => {
  const w = await world(t);
  await fs.writeFile(w.design, `${DESIGN}## Open questions${nl}- [ ] BLOCKING: who owns step 2?${nl}`);
  const r = await call(handoffArgs(w));
  assert.equal(r.code, 1, r.err + r.out);
  assert.match(r.err, /BLOCKING/);
  assert.equal(await exists(path.join(w.out, 'handoff.txt')), false);
});

test('handoff: a later failed run never leaves the earlier handoff looking current', async (t) => {
  const w = await world(t);
  assert.equal((await call(handoffArgs(w))).code, 0);
  const earlier = await fs.readFile(path.join(w.out, 'handoff.txt'), 'utf8');
  await fs.rm(w.design);
  const r = await call(handoffArgs(w));
  assert.notEqual(r.code, 0);
  assert.equal(await exists(path.join(w.out, 'handoff.txt')), false);
  assert.equal(await fs.readFile(path.join(w.out, 'handoff.previous.txt'), 'utf8'), earlier);
});

const BLOCK_LINE = '- [ ] BLOCKING: Is rollback required?';
const utf16le = (s, bom = true) => Buffer.concat([bom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0), Buffer.from(s, 'utf16le')]);
async function inputRefused(w, r, what) {
  assert.equal(r.code, 2, `${what}: ${r.err}${r.out}`);
  assert.match(r.err, /No handoff was written/, what);
  assert.doesNotMatch(r.err, /usage:/, what);
  assert.doesNotMatch(r.err + r.out, /preflight\.mjs"? (prepare|recheck)/, what);
  assert.equal(await exists(path.join(w.out, 'handoff.txt')), false, what);
}

test('input reading: a UTF-16 questions.md is refused, not read as an empty list', async (t) => {
  const w = await world(t);
  await fs.mkdir(w.out, { recursive: true });
  await fs.writeFile(path.join(w.out, 'questions.md'), utf16le(`${BLOCK_LINE}\r\n`));
  const r = await call(handoffArgs(w));
  await inputRefused(w, r, 'utf16 questions');
  assert.match(r.err, /UTF-16; resave it as UTF-8/);
});

test('input reading: a UTF-16 questions.md is refused on a revision too', async (t) => {
  const w = await world(t);
  const { env, runDir } = await earlierPreflight(w);
  const prev = path.join(w.root, 'work', 'prev.md');
  await fs.copyFile(w.plan, prev);
  await fs.mkdir(w.out, { recursive: true });
  await fs.writeFile(path.join(w.out, 'questions.md'), utf16le(`${BLOCK_LINE}\r\n`));
  const r = await call(handoffArgs(w, ['--previous', prev, '--recheck-from', runDir]), env);
  await inputRefused(w, r, 'utf16 questions, revision');
  assert.doesNotMatch(r.err + r.out, /recheck/);
});

test('input reading: UTF-8 text with UTF-16LE text appended (no BOM) is refused for its NUL bytes', async (t) => {
  const w = await world(t);
  await fs.mkdir(w.out, { recursive: true });
  await fs.writeFile(path.join(w.out, 'questions.md'), Buffer.concat([Buffer.from('- [x] ordinary\n'), utf16le(`${BLOCK_LINE}\r\n`, false)]));
  const r = await call(handoffArgs(w));
  await inputRefused(w, r, 'appended utf16');
  assert.match(r.err, /NUL bytes/);
  assert.match(r.err, /questions\.md/);
});

test('input reading: bytes that are not UTF-8 are refused', async (t) => {
  const w = await world(t);
  await fs.mkdir(w.out, { recursive: true });
  await fs.writeFile(path.join(w.out, 'questions.md'), Buffer.concat([Buffer.from([0xff]), Buffer.from(`${BLOCK_LINE}\n`)]));
  const r = await call(handoffArgs(w));
  await inputRefused(w, r, 'invalid utf8');
  assert.match(r.err, /not valid UTF-8/);
});

test('input reading: a UTF-16 design or plan is refused', async (t) => {
  for (const which of ['design', 'plan']) {
    const w = await world(t);
    await fs.writeFile(w[which], utf16le(which === 'design' ? DESIGN : planText()));
    const r = await call(handoffArgs(w));
    await inputRefused(w, r, `utf16 ${which}`);
    assert.match(r.err, /UTF-16/);
  }
});

test('input reading: a questions.md that is a link to a missing file is refused', async (t) => {
  const w = await world(t);
  await fs.mkdir(w.out, { recursive: true });
  try { await fs.symlink(path.join(w.root, 'nowhere.md'), path.join(w.out, 'questions.md')); } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') return t.skip(`cannot create a symlink here (${e.code})`);
    throw e;
  }
  const r = await call(handoffArgs(w));
  await inputRefused(w, r, 'broken link');
  assert.match(r.err, /link to a missing file/);
});

test('output writing: a link at an output name is refused and its target is unchanged', async (t) => {
  // handoff.txt gets a dangling link: a link to a file is renamed to handoff.previous.txt before the write.
  for (const [name, dangling] of [['trace.json', false], ['plan-check.json', false], ['plan-check.txt', false], ['requirements.json', false], ['handoff.txt', true]]) {
    const w = await world(t);
    await fs.mkdir(w.out, { recursive: true });
    const target = path.join(w.root, 'victim.txt');
    if (!dangling) await fs.writeFile(target, 'keep me');
    // 'junction' needs no privilege on Windows; other systems ignore it and make a symlink.
    try { await fs.symlink(target, path.join(w.out, name), 'junction'); } catch (e) {
      if (e.code === 'EPERM' || e.code === 'EACCES') return t.skip(`cannot create a symlink here (${e.code})`);
      throw e;
    }
    const r = await call(handoffArgs(w));
    assert.equal(r.code, 2, `${name}: ${r.err}`);
    assert.match(r.err, /is a link; refusing to write through it/, name);
    if (dangling) assert.equal(await exists(target), false, name);
    else assert.equal(await fs.readFile(target, 'utf8'), 'keep me', name);
  }
  const w = await world(t);
  assert.equal((await call(handoffArgs(w))).code, 0);
  assert.equal((await call(handoffArgs(w))).code, 0, 'normal overwrite still works');
});

test('input reading: no questions.md still hands off;a UTF-8 BOM questions.md with an open BLOCKING still stops', async (t) => {
  const w = await world(t);
  assert.equal((await call(handoffArgs(w))).code, 0);
  await fs.writeFile(path.join(w.out, 'questions.md'), `\uFEFF${BLOCK_LINE}\n`);
  const r = await call(handoffArgs(w));
  assert.equal(r.code, 1, r.err + r.out);
  assert.match(r.err, /BLOCKING/);
  assert.equal(await exists(path.join(w.out, 'handoff.txt')), false);
});

test('BLOCKING scan stays blind to code fences: a blocker inside a fenced block of the design still stops', async (t) => {
  const w = await world(t);
  await fs.writeFile(w.design, `${DESIGN}\`\`\`${nl}${BLOCK_LINE}${nl}\`\`\`${nl}`);
  const r = await call(handoffArgs(w));
  assert.equal(r.code, 1, r.err + r.out);
  assert.match(r.err, /BLOCKING/);
  assert.equal(await exists(path.join(w.out, 'handoff.txt')), false);
  assert.doesNotMatch(r.err + r.out, /preflight\.mjs prepare/);
});

test('handoff: a design whose obligation numbers repeat says why it was not checked', async (t) => {
  const w = await world(t);
  await fs.writeFile(w.design, ['# Design', '## Proposed change', '1. does a', '2. does b', '1. does c', '', '## Risks', 'none'].join(nl) + nl);
  const r = await call(handoffArgs(w));
  assert.equal(r.code, 0, r.err + r.out);
  const text = await fs.readFile(path.join(w.out, 'handoff.txt'), 'utf8');
  assert.match(text, /numbers .* repeat/);
  assert.doesNotMatch(text, /has no checkable numbered/);
});
